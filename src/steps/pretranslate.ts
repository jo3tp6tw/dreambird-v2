import { z } from "zod";
import { type PovSegment, TEMP_TERM_KINDS, type TempTermKind, countOccurrences } from "../core/analysis";
import type { ChapterItem } from "../core/chapter";
import type { IndexedItem } from "../core/chunk";
import { type Character, type Glossary, findHits, hasSource } from "../core/glossary";
import { itemsText, quoteIn } from "../core/text";
import type { Message, Usage } from "../ports/llm";
import { describeGender } from "./translate-words";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 流程五：翻譯前分析（文檔 05 §3）。讀一個大塊（通常就是整章），
// 標出敘述視角，並提取「這章內需要統一譯法」的暫時術語（只提取不翻譯）。

export const pretranslateSchema = z
  .object({
    pov: z.array(
      z.discriminatedUnion("person", [
        z
          .object({
            start: z.number().int(),
            person: z.literal("first"),
            narrator: z.string().nullable(),
            evidence: z.string(),
          })
          .strict(),
        z
          .object({
            start: z.number().int(),
            person: z.literal("third"),
            viewpoint: z.string().nullable(),
            evidence: z.string(),
          })
          .strict(),
      ]),
    ),
    tempTerms: z.array(z.object({ source: z.string(), kind: z.enum(TEMP_TERM_KINDS), note: z.string() }).strict()),
  })
  .strict();

export type PretranslateAnswer = z.infer<typeof pretranslateSchema>;

/** 暫時術語最多幾個；超過的保留整章出現次數最多的。 */
export const MAX_TEMP_TERMS = 15;

export interface RejectedPov {
  start: number;
  reason: "not-a-text-line" | "duplicate-start" | "evidence-not-found";
  /** 第幾次回答被剔除的（analyzeChunk 才會填） */
  attempt?: number;
}

export interface PovNote {
  start: number;
  /** 角色編號不在輸入的清單裡，已改成 null */
  unknownCharacter?: string;
  /** 第一段不是從大塊開頭開始，已延伸到開頭 */
  extendedFrom?: number;
  /** 重問後仍沒有有效的視角，沿用前一個大塊的視角 */
  carriedOver?: true;
}

export interface RejectedTempTerm {
  source: string;
  reason: "empty" | "not-in-text" | "too-few" | "in-glossary" | "duplicate" | "over-limit";
  count?: number;
}

export interface AcceptedTempTerm {
  source: string;
  kind: TempTermKind;
  note: string;
  count: number;
}

// ---------- 輸入 ----------

export interface PresentCharacter {
  character: Character;
  presentForms: string[];
}

/** 原文，每段前面加上整章的段落編號；標題另外標明。skip 不送。 */
export function numberedBody(entries: readonly IndexedItem[]): string {
  return entries
    .flatMap(({ index, item }) => {
      if ("title" in item) return [`[${index}][標題] ${item.title}`];
      if ("paragraph" in item) return [`[${index}] ${item.paragraph}`];
      return [];
    })
    .join("\n\n");
}

export function describePov(segment: PovSegment, describe: (form: string) => string): string {
  if (segment.person === "first") {
    return segment.narrator ? `第一人稱，「我」是 ${describe(segment.narrator)}` : "第一人稱，「我」是誰不明";
  }
  return segment.viewpoint ? `第三人稱，視角跟著 ${describe(segment.viewpoint)}` : "第三人稱，沒有固定跟著某個角色";
}

export function buildPretranslateMessage(args: {
  present: readonly PresentCharacter[];
  terms: readonly string[];
  entries: readonly IndexedItem[];
  /** 前面的大塊已經收的暫時術語 */
  previousTempTerms?: readonly string[];
  /** 上一個大塊最後一段的視角（已換成叫法） */
  previousPov?: PovSegment;
}): string {
  const sections: string[] = [];

  const characters =
    args.present.length > 0
      ? args.present
          .map(({ character, presentForms }) => `[${character.id}] ${presentForms.join("、")}（性別：${describeGender(character)}）`)
          .join("\n")
      : "（沒有）";
  sections.push(`【這段出現的已知角色】\n${characters}`);
  sections.push(`【這段出現的已知術語】\n${args.terms.length > 0 ? args.terms.join("、") : "（沒有）"}`);

  if (args.previousPov) {
    sections.push(`【前一段的視角】\n${describePov(args.previousPov, (form) => form)}`);
  }
  if (args.previousTempTerms && args.previousTempTerms.length > 0) {
    sections.push(`【前面已經收的暫時術語（不要重複輸出）】\n${args.previousTempTerms.join("、")}`);
  }

  sections.push(`【文本】\n${numberedBody(args.entries)}`);
  return sections.join("\n\n");
}

// ---------- 檢查 ----------

/**
 * 視角：start 必須是這個大塊的文字段落；依據要在那一段裡；角色編號換成那個角色在這個大塊裡最常出現的叫法。
 * 回傳的段落依 start 排序，第一段從大塊的第一個文字段落開始。
 */
export function verifyPov(
  answer: PretranslateAnswer["pov"],
  entries: readonly IndexedItem[],
  present: readonly PresentCharacter[],
): { segments: PovSegment[]; rejected: RejectedPov[]; notes: PovNote[] } {
  const lines = entries.flatMap(({ index, item }) => {
    if ("title" in item) return [{ index, text: item.title }];
    if ("paragraph" in item) return [{ index, text: item.paragraph }];
    return [];
  });
  const lineIndexes = new Set(lines.map((l) => l.index));
  const text = lines.map((l) => l.text).join("\n");
  const formOf = new Map(present.map(({ character }) => [character.id, usedForm(character.forms.map((f) => f.source), text)]));

  const rejected: RejectedPov[] = [];
  const notes: PovNote[] = [];

  const candidates = [...answer].sort((a, b) => a.start - b.start);
  const valid: PretranslateAnswer["pov"] = [];
  for (const segment of candidates) {
    if (!lineIndexes.has(segment.start)) rejected.push({ start: segment.start, reason: "not-a-text-line" });
    else if (valid.some((v) => v.start === segment.start)) rejected.push({ start: segment.start, reason: "duplicate-start" });
    else valid.push(segment);
  }

  // 依據要在那一段的範圍內（到下一個有效段落開始之前）
  const withEvidence = valid.filter((segment, i) => {
    const next = valid[i + 1];
    const text = lines
      .filter((l) => l.index >= segment.start && (next === undefined || l.index < next.start))
      .map((l) => l.text)
      .join("\n");
    if (quoteIn(text, segment.evidence)) return true;
    rejected.push({ start: segment.start, reason: "evidence-not-found" });
    return false;
  });

  const segments: PovSegment[] = withEvidence.map((segment) => {
    const id = segment.person === "first" ? segment.narrator : segment.viewpoint;
    let form: string | null = null;
    if (id !== null) {
      const found = formOf.get(id.trim());
      if (found) form = found;
      else notes.push({ start: segment.start, unknownCharacter: id });
    }
    return segment.person === "first"
      ? { start: segment.start, person: "first", narrator: form }
      : { start: segment.start, person: "third", viewpoint: form };
  });

  const firstLine = lines[0]?.index;
  const first = segments[0];
  if (first && firstLine !== undefined && first.start !== firstLine) {
    notes.push({ start: firstLine, extendedFrom: first.start });
    first.start = firstLine;
  }
  return { segments, rejected, notes };
}

/**
 * 視角要標成這個大塊裡實際最常出現的叫法，譯者才不會拿一個原文沒有的叫法（例如全名）去稱呼旁白跟著的人。
 * 長的叫法包含短的（김세린 包含 세린），次數一樣時取長的；大塊裡都沒出現就用最早的叫法。
 */
export function usedForm(forms: readonly string[], text: string): string | null {
  let best: { form: string; count: number } | null = null;
  for (const form of forms) {
    const count = form ? text.split(form).length - 1 : 0;
    if (count === 0) continue;
    if (!best || count > best.count || (count === best.count && form.length > best.form.length)) best = { form, count };
  }
  return best?.form ?? forms[0] ?? null;
}

/** 相鄰兩段的視角與角色都相同時合併。 */
export function mergeAdjacent(segments: readonly PovSegment[]): PovSegment[] {
  const result: PovSegment[] = [];
  for (const segment of segments) {
    const last = result[result.length - 1];
    const same =
      last !== undefined &&
      last.person === segment.person &&
      (last.person === "first"
        ? last.narrator === (segment as Extract<PovSegment, { person: "first" }>).narrator
        : last.viewpoint === (segment as Extract<PovSegment, { person: "third" }>).viewpoint);
    if (!same) result.push({ ...segment });
  }
  return result;
}

/**
 * 暫時術語：要出現在整章原文裡、至少 2 次、不是詞表裡的詞、不重複。
 * 數量上限在整章收完後另外套用（見 limitTempTerms）。
 */
export function verifyTempTerms(
  answer: PretranslateAnswer["tempTerms"],
  chapterText: string,
  glossary: Glossary,
  already: ReadonlySet<string>,
): { accepted: AcceptedTempTerm[]; rejected: RejectedTempTerm[] } {
  const accepted: AcceptedTempTerm[] = [];
  const rejected: RejectedTempTerm[] = [];
  for (const entry of answer) {
    const source = entry.source.trim();
    if (source === "") {
      rejected.push({ source: entry.source, reason: "empty" });
      continue;
    }
    const count = countOccurrences(chapterText, source);
    if (count === 0) rejected.push({ source, reason: "not-in-text" });
    else if (hasSource(glossary, source)) rejected.push({ source, reason: "in-glossary", count });
    else if (count < 2) rejected.push({ source, reason: "too-few", count });
    else if (already.has(source) || accepted.some((a) => a.source === source)) rejected.push({ source, reason: "duplicate", count });
    else accepted.push({ source, kind: entry.kind, note: entry.note.trim(), count });
  }
  return { accepted, rejected };
}

/** 超過上限時，保留整章出現次數最多的（同次數依原本順序），其餘回報為 over-limit。順序維持原本的。 */
export function limitTempTerms(
  terms: readonly AcceptedTempTerm[],
  max: number = MAX_TEMP_TERMS,
): { kept: AcceptedTempTerm[]; dropped: RejectedTempTerm[] } {
  if (terms.length <= max) return { kept: [...terms], dropped: [] };
  const keep = new Set(
    terms
      .map((term, i) => ({ term, i }))
      .sort((a, b) => b.term.count - a.term.count || a.i - b.i)
      .slice(0, max)
      .map((x) => x.term),
  );
  return {
    kept: terms.filter((t) => keep.has(t)),
    dropped: terms.filter((t) => !keep.has(t)).map((t) => ({ source: t.source, reason: "over-limit" as const, count: t.count })),
  };
}

// ---------- 重問 ----------

/** 視角驗證後是空的時，最多問幾次（含第一次）。 */
export const MAX_POV_ATTEMPTS = 2;

const REJECT_REASON_TEXT: Record<RejectedPov["reason"], string> = {
  "not-a-text-line": "start 不是文本裡的段落編號",
  "duplicate-start": "start 和另一段重複",
  "evidence-not-found": "evidence 在那一段的範圍裡找不到（必須從單一段落逐字照抄一句旁白）",
};

/** 上一次的回答沒有任何有效的視角時，告訴模型原因並要求重新輸出。 */
export function buildPovFeedback(rejected: readonly RejectedPov[], answerWasEmpty: boolean): string {
  const lines: string[] = [];
  if (answerWasEmpty) {
    lines.push("你的 pov 是空陣列。每段文本都有敘述視角，pov 至少要有一段，不可以是空陣列。");
  } else {
    lines.push("你的 pov 裡每一段都沒有通過檢查：");
    for (const r of rejected) lines.push(`- start ${r.start}：${REJECT_REASON_TEXT[r.reason]}`);
  }
  lines.push(
    "請重新輸出完整的 JSON（pov 與 tempTerms）。pov 至少一段，第一段從文本的第一個段落開始；" +
      "evidence 只能從那一段範圍內的某一個段落裡逐字照抄一句旁白，不跨段、不改寫、不取自對話。",
  );
  return lines.join("\n");
}

/** 大塊裡第一個文字段落（標題或段落）的編號。 */
function firstTextLine(entries: readonly IndexedItem[]): number | undefined {
  return entries.find(({ item }) => "title" in item || "paragraph" in item)?.index;
}

// ---------- 呼叫 ----------

export interface PretranslateResult {
  segments: PovSegment[];
  povRejected: RejectedPov[];
  povNotes: PovNote[];
  tempTerms: AcceptedTempTerm[];
  tempTermsRejected: RejectedTempTerm[];
  /** 視角是空的而重問的次數 */
  retries: number;
  usage: Usage;
}

/** 這個大塊沒有任何文字（只有 skip）時不呼叫 AI，回傳 undefined。 */
export async function analyzeChunk(
  deps: StepDeps,
  args: {
    glossary: Glossary;
    /** 這個大塊 */
    entries: readonly IndexedItem[];
    /** 整章原文（暫時術語的出現次數以整章計） */
    chapterItems: readonly ChapterItem[];
    previousTempTerms?: readonly string[];
    previousPov?: PovSegment;
  } & CallOptions,
): Promise<PretranslateResult | undefined> {
  const items = args.entries.map((e) => e.item);
  const text = itemsText(items);
  if (text.trim() === "") return undefined;

  const hits = findHits(args.glossary, text);
  const message = buildPretranslateMessage({
    present: hits.characters,
    terms: hits.terms.map((t) => t.source),
    entries: args.entries,
    ...(args.previousTempTerms && { previousTempTerms: args.previousTempTerms }),
    ...(args.previousPov && { previousPov: args.previousPov }),
  });

  const messages: Message[] = [{ role: "user", content: message }];
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const povRejected: RejectedPov[] = [];
  let retries = 0;
  let answer: PretranslateAnswer;
  let pov: ReturnType<typeof verifyPov>;

  for (let attempt = 1; ; attempt++) {
    const result = await deps.model.generate({
      system: deps.systemPrompt,
      messages: [...messages],
      output: { type: "json", schema: pretranslateSchema },
      ...(args.signal && { signal: args.signal }),
      meta: callMeta("pretranslate", args),
    });
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    if (result.usage.cachedInputTokens !== undefined) {
      usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + result.usage.cachedInputTokens;
    }
    answer = pretranslateSchema.parse(result.object);
    pov = verifyPov(answer.pov, args.entries, hits.characters);
    povRejected.push(...pov.rejected.map((r) => ({ ...r, attempt })));
    if (pov.segments.length > 0 || attempt >= MAX_POV_ATTEMPTS) break;

    retries++;
    messages.push(
      { role: "assistant", content: result.text || JSON.stringify(answer) },
      { role: "user", content: buildPovFeedback(pov.rejected, answer.pov.length === 0) },
    );
  }

  // 重問後仍是空的：有前一個大塊的視角就沿用，否則保持空的（不憑空猜人稱）
  const segments = pov.segments;
  const povNotes = pov.notes;
  const firstLine = firstTextLine(args.entries);
  if (segments.length === 0 && args.previousPov && firstLine !== undefined) {
    segments.push({ ...args.previousPov, start: firstLine });
    povNotes.push({ start: firstLine, carriedOver: true });
  }

  const terms = verifyTempTerms(
    answer.tempTerms,
    itemsText(args.chapterItems),
    args.glossary,
    new Set(args.previousTempTerms ?? []),
  );
  return {
    segments,
    povRejected,
    povNotes,
    tempTerms: terms.accepted,
    tempTermsRejected: terms.rejected,
    retries,
    usage,
  };
}
