import { z } from "zod";
import { type ChapterTerm, type PovSegment, type TempTerm, type TranslatedLine, povFor } from "../core/analysis";
import type { IndexedItem } from "../core/chunk";
import { type Glossary, findCharacterBySource, findHits } from "../core/glossary";
import { itemsText } from "../core/text";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";
import { describePov, numberedBody } from "./pretranslate";
import { genderLabel } from "./translate-words";

// 流程六：翻譯（文檔 05 §4）。依序翻一個小塊，以段落為單位輸出。
// 暫時術語第一次被翻出來的譯法成為章節術語，後面的小塊沿用（先翻的先算）。

export const translateTextSchema = z
  .object({
    lines: z.array(z.object({ index: z.number().int(), text: z.string() }).strict()),
    terms: z.array(z.object({ source: z.string(), translation: z.string() }).strict()),
  })
  .strict();

export type TranslateTextAnswer = z.infer<typeof translateTextSchema>;

/** 前文：前一個小塊最後幾段。 */
export const CONTEXT_LINES = 3;

/** 譯文段落數不對時，最多問幾次（含第一次）。 */
export const MAX_ALIGN_ATTEMPTS = 2;

export class MisalignedOutputError extends Error {
  constructor(
    message: string,
    readonly missing: number[],
    readonly extra: number[],
    readonly empty: number[],
  ) {
    super(message);
    this.name = "MisalignedOutputError";
  }
}

export interface RejectedChapterTerm {
  source: string;
  reason: "not-requested" | "empty" | "not-in-translation" | "duplicate";
}

export interface Inconsistency {
  source: string;
  expected: string;
  kind: "glossary" | "chapter-term";
}

// ---------- 輸入 ----------

/** 小塊裡要翻譯的段落：只有 paragraph。標題另外由別的流程翻譯，skip 不翻。 */
export function paragraphEntries(entries: readonly IndexedItem[]): IndexedItem[] {
  return entries.filter(({ item }) => "paragraph" in item);
}

/** 小塊裡要翻譯的段落文字。 */
export function textEntries(entries: readonly IndexedItem[]): { index: number; text: string }[] {
  return entries.flatMap(({ index, item }) => {
    if ("paragraph" in item) return [{ index, text: item.paragraph }];
    return [];
  });
}

/** 把叫法描述成「叫法（譯名，性別）」；用目前的詞表反查角色，所以合併後拿到的是最新資料。 */
export function describeForm(glossary: Glossary, form: string): string {
  const character = findCharacterBySource(glossary, form);
  if (!character) return form;
  const translation = character.forms.find((f) => f.source === form)?.translation;
  const parts = [translation ? `譯名：${translation}` : "尚無譯名", `性別：${genderLabel(character.gender)}`];
  return `${form}（${parts.join("，")}）`;
}

export interface TranslateTextInput {
  glossary: Glossary;
  entries: readonly IndexedItem[];
  pov: readonly PovSegment[];
  tempTerms: readonly TempTerm[];
  chapterTerms: readonly ChapterTerm[];
  /** 前一個小塊的最後幾段：原文與譯文 */
  previous: readonly { source: string; translation: string }[];
}

/** 這個小塊裡出現的暫時術語，分成已有章節譯法的、還沒有的。 */
export function tempTermsInChunk(
  text: string,
  tempTerms: readonly TempTerm[],
  chapterTerms: readonly ChapterTerm[],
): { fixed: { term: TempTerm; translation: string }[]; open: TempTerm[] } {
  const fixed: { term: TempTerm; translation: string }[] = [];
  const open: TempTerm[] = [];
  for (const term of tempTerms) {
    if (!text.includes(term.source)) continue;
    const decided = chapterTerms.find((c) => c.source === term.source);
    if (decided) fixed.push({ term, translation: decided.translation });
    else open.push(term);
  }
  return { fixed, open };
}

const KIND_LABEL: Record<TempTerm["kind"], string> = {
  address: "稱呼",
  object: "事物",
  phrase: "說法",
  sense: "詞義",
};

function describeTerm(term: TempTerm): string {
  return `${KIND_LABEL[term.kind]}${term.note ? `：${term.note}` : ""}`;
}

/** 【詞表】：文字裡命中的人名（附譯名與性別）與術語（附譯名）。沒有命中回傳 undefined。 */
export function glossarySection(glossary: Glossary, text: string): string | undefined {
  const hits = findHits(glossary, text);
  const lines = [
    ...hits.characters.map(({ character, presentForms }) => {
      const forms = presentForms
        .map((source) => {
          const translation = character.forms.find((f) => f.source === source)?.translation;
          return `${source}→${translation ?? "（尚無譯名）"}`;
        })
        .join("、");
      return `人名：${forms}（性別：${genderLabel(character.gender)}）`;
    }),
    ...hits.terms.map((t) => `術語：${t.source}→${t.translation ?? "（尚無譯名）"}`),
  ];
  return lines.length > 0 ? `【詞表】\n${lines.join("\n")}` : undefined;
}

/** 【本章已定的譯法】：命中、已有章節譯法的暫時術語。沒有回傳 undefined。 */
export function chapterTermsSection(fixed: readonly { term: TempTerm; translation: string }[]): string | undefined {
  if (fixed.length === 0) return undefined;
  return `【本章已定的譯法】\n${fixed.map(({ term, translation }) => `${term.source}→${translation}（${describeTerm(term)}）`).join("\n")}`;
}

export function buildTranslateTextMessage(input: TranslateTextInput): string {
  const lines = textEntries(input.entries);
  const text = lines.map((l) => l.text).join("\n");
  const sections: string[] = [];

  // 視角
  const from = lines[0]?.index ?? 0;
  const to = lines[lines.length - 1]?.index ?? from;
  const pov = povFor(input.pov, from, to);
  const describe = (form: string) => describeForm(input.glossary, form);
  if (pov.length === 1 && pov[0]) {
    sections.push(`【敘述視角】\n${describePov(pov[0].segment, describe)}`);
  } else if (pov.length > 1) {
    sections.push(
      `【敘述視角】\n${pov.map((p) => `[${p.from}]～[${p.to}]：${describePov(p.segment, describe)}`).join("\n")}`,
    );
  }

  // 詞表
  const glossary = glossarySection(input.glossary, text);
  if (glossary) sections.push(glossary);

  // 暫時術語
  const { fixed, open } = tempTermsInChunk(text, input.tempTerms, input.chapterTerms);
  const decided = chapterTermsSection(fixed);
  if (decided) sections.push(decided);
  if (open.length > 0) {
    sections.push(`【本章需要統一、還沒有譯法的詞】\n${open.map((term) => `${term.source}（${describeTerm(term)}）`).join("\n")}`);
  }

  // 前文
  if (input.previous.length > 0) {
    sections.push(
      `【前文（已翻譯，只供參考，不要輸出）】\n${input.previous.map((p) => `原文：${p.source}\n譯文：${p.translation}`).join("\n\n")}`,
    );
  }

  sections.push(`【要翻譯的文本】\n${numberedBody(paragraphEntries(input.entries))}`);
  return sections.join("\n\n");
}

// ---------- 檢查 ----------

/** 譯文必須剛好涵蓋這個小塊的每個文字段落，每段一次、不能是空字串。 */
export function verifyLines(answer: TranslateTextAnswer["lines"], expected: readonly number[]): TranslatedLine[] {
  const want = new Set(expected);
  const seen = new Map<number, string>();
  const extra: number[] = [];
  const empty: number[] = [];
  for (const line of answer) {
    if (!want.has(line.index) || seen.has(line.index)) {
      extra.push(line.index);
      continue;
    }
    const text = line.text.trim();
    if (text === "") empty.push(line.index);
    seen.set(line.index, text);
  }
  const missing = expected.filter((i) => !seen.has(i));
  if (missing.length > 0 || extra.length > 0 || empty.length > 0) {
    throw new MisalignedOutputError(
      `譯文段落不對齊：缺 [${missing.join(", ")}]、多出 [${extra.join(", ")}]、空白 [${empty.join(", ")}]`,
      missing,
      extra,
      empty,
    );
  }
  return expected.map((index) => ({ index, text: seen.get(index) as string }));
}

/** 暫時術語的譯法：要是這次要求的、譯法不是空的、而且出現在這個小塊的譯文裡。 */
export function verifyChapterTerms(
  answer: TranslateTextAnswer["terms"],
  requested: ReadonlySet<string>,
  translation: string,
): { accepted: { source: string; translation: string }[]; rejected: RejectedChapterTerm[] } {
  const accepted: { source: string; translation: string }[] = [];
  const rejected: RejectedChapterTerm[] = [];
  for (const entry of answer) {
    const source = entry.source.trim();
    const value = entry.translation.trim();
    if (!requested.has(source)) rejected.push({ source, reason: "not-requested" });
    else if (value === "") rejected.push({ source, reason: "empty" });
    else if (accepted.some((a) => a.source === source)) rejected.push({ source, reason: "duplicate" });
    else if (!translation.includes(value)) rejected.push({ source, reason: "not-in-translation" });
    else accepted.push({ source, translation: value });
  }
  return { accepted, rejected };
}

/** 原文出現已有譯名的詞表詞或章節術語，譯文卻沒有包含那個譯名（只報告）。 */
export function findInconsistencies(
  glossary: Glossary,
  sourceText: string,
  translation: string,
  chapterTerms: readonly ChapterTerm[],
  /** 這章的暫時術語：詞表詞只出現在它們裡面時不算 */
  tempTerms: readonly Pick<TempTerm, "source">[] = [],
): Inconsistency[] {
  const hits = findHits(glossary, sourceText);
  const expected: Inconsistency[] = [
    ...hits.terms.flatMap((t) => (t.translation ? [{ source: t.source, expected: t.translation, kind: "glossary" as const }] : [])),
    ...hits.characters.flatMap(({ character, presentForms }) =>
      presentForms.flatMap((source) => {
        const value = character.forms.find((f) => f.source === source)?.translation;
        return value ? [{ source, expected: value, kind: "glossary" as const }] : [];
      }),
    ),
    ...chapterTerms
      .filter((c) => sourceText.includes(c.source))
      .map((c) => ({ source: c.source, expected: c.translation, kind: "chapter-term" as const })),
  ];

  // 詞表詞只出現在更長的詞（詞表詞或暫時術語）裡面時，譯文本來就不會有它自己的譯名，不算不一致
  const words = [
    ...hits.terms.map((t) => t.source),
    ...hits.characters.flatMap((c) => c.presentForms),
    ...tempTerms.map((t) => t.source),
  ].filter((w) => sourceText.includes(w));
  const standsAlone = (source: string): boolean => {
    let masked = sourceText;
    for (const w of words) {
      if (w.length > source.length && w.includes(source)) masked = masked.split(w).join("\u0000");
    }
    return masked.includes(source);
  };
  return expected.filter((e) => standsAlone(e.source) && !translation.includes(e.expected));
}

// ---------- 呼叫 ----------

export interface TranslateTextResult {
  lines: TranslatedLine[];
  chapterTerms: { source: string; translation: string }[];
  termsRejected: RejectedChapterTerm[];
  inconsistencies: Inconsistency[];
  /** 譯文段落不對齊而重問的次數 */
  retries: number;
  usage: Usage;
}

/** 這個小塊沒有任何文字（只有 skip）時不呼叫 AI，回傳 undefined。 */
export async function translateTextChunk(
  deps: StepDeps,
  args: TranslateTextInput & CallOptions,
): Promise<TranslateTextResult | undefined> {
  const lines = textEntries(args.entries);
  if (lines.length === 0) return undefined;

  const message = buildTranslateTextMessage(args);
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let retries = 0;
  let verified: TranslatedLine[] | undefined;
  let answer: TranslateTextAnswer | undefined;

  for (let attempt = 1; verified === undefined; attempt++) {
    const result = await deps.model.generate({
      system: deps.systemPrompt,
      messages: [{ role: "user", content: message }],
      output: { type: "json", schema: translateTextSchema },
      ...(args.signal && { signal: args.signal }),
      meta: callMeta("translate-text", args),
    });
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    if (result.usage.cachedInputTokens !== undefined) {
      usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + result.usage.cachedInputTokens;
    }
    answer = translateTextSchema.parse(result.object);
    try {
      verified = verifyLines(answer.lines, lines.map((l) => l.index));
    } catch (error) {
      if (!(error instanceof MisalignedOutputError) || attempt >= MAX_ALIGN_ATTEMPTS) throw error;
      retries++;
    }
  }

  const sourceText = itemsText(paragraphEntries(args.entries).map((e) => e.item));
  const translation = verified.map((l) => l.text).join("\n");
  const { open } = tempTermsInChunk(sourceText, args.tempTerms, args.chapterTerms);
  const terms = verifyChapterTerms(answer?.terms ?? [], new Set(open.map((t) => t.source)), translation);
  return {
    lines: verified,
    chapterTerms: terms.accepted,
    termsRejected: terms.rejected,
    // 這次才定下的譯法已經確認在譯文裡，只需要檢查之前定下的
    inconsistencies: findInconsistencies(args.glossary, sourceText, translation, args.chapterTerms, args.tempTerms),
    retries,
    usage,
  };
}
