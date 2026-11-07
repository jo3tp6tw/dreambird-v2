import { z } from "zod";
import { type PovSegment, TEMP_TERM_KINDS, type TempTermKind, countOccurrences } from "../core/analysis";
import type { ChapterItem } from "../core/chapter";
import type { IndexedItem } from "../core/chunk";
import { type Character, type Glossary, findHits, hasSource } from "../core/glossary";
import { itemsText, quoteIn } from "../core/text";
import type { Usage } from "../ports/llm";
import { genderLabel } from "./translate-words";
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
}

export interface PovNote {
  start: number;
  /** 角色編號不在輸入的清單裡，已改成 null */
  unknownCharacter?: string;
  /** 第一段不是從大塊開頭開始，已延伸到開頭 */
  extendedFrom?: number;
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
          .map(({ character, presentForms }) => `[${character.id}] ${presentForms.join("、")}（性別：${genderLabel(character.gender)}）`)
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
 * 視角：start 必須是這個大塊的文字段落；依據要在那一段裡；角色編號換成那個角色最早的叫法。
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
  const formOf = new Map(present.map(({ character }) => [character.id, character.forms[0]?.source ?? null]));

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

// ---------- 呼叫 ----------

export interface PretranslateResult {
  segments: PovSegment[];
  povRejected: RejectedPov[];
  povNotes: PovNote[];
  tempTerms: AcceptedTempTerm[];
  tempTermsRejected: RejectedTempTerm[];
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

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: message }],
    output: { type: "json", schema: pretranslateSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("pretranslate", args),
  });
  const answer = pretranslateSchema.parse(result.object);

  const pov = verifyPov(answer.pov, args.entries, hits.characters);
  const terms = verifyTempTerms(
    answer.tempTerms,
    itemsText(args.chapterItems),
    args.glossary,
    new Set(args.previousTempTerms ?? []),
  );
  return {
    segments: pov.segments,
    povRejected: pov.rejected,
    povNotes: pov.notes,
    tempTerms: terms.accepted,
    tempTermsRejected: terms.rejected,
    usage: result.usage,
  };
}
