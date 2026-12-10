import { z } from "zod";
import { type PovSegment, type TranslatedLine, povFor } from "../core/analysis";
import type { IndexedItem } from "../core/chunk";
import { type Glossary, findCharacterBySource, findHits } from "../core/glossary";
import { itemsText } from "../core/text";
import { LlmError, type Usage } from "../ports/llm";
import type { Selection, Verifier } from "../ports/verifier";
import { describePov, numberedBody } from "./pov";
import { type CallOptions, type StepDeps, callMeta } from "./step";
import { describeGender } from "./translate-words";

// 翻譯流程（文檔 05 §4）。依序翻一個小塊，以段落為單位輸出。
// 小塊很小（預設 500 字），所以另外附上比較長的前文（原文與譯文）和後文（只有原文）。
// 用詞是否跟前文一致不在這裡處理：翻完之後由檢查流程比對，有問題才修改。

export const translateTextSchema = z
  .object({
    lines: z.array(z.object({ index: z.number().int(), text: z.string() }).strict()),
  })
  .strict();

export type TranslateTextAnswer = z.infer<typeof translateTextSchema>;

/** 翻譯用的小塊上限（字）。詞表流程的小塊另外算（文檔 02）。 */
export const TRANSLATE_CHUNK_CHARS = 500;

/** 前文：往前最多取幾個字的原文（連同譯文一起附上）。 */
export const CONTEXT_BEFORE_CHARS = 1000;

/** 後文：往後最多取幾個字的原文。 */
export const CONTEXT_AFTER_CHARS = 500;

/** 譯文段落數不對時，最多問幾次（含第一次）。翻多份時是最多幾輪：整輪都不合格才再來一輪。 */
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

export class UntranslatedOutputError extends Error {
  constructor(
    message: string,
    readonly untranslated: number[],
  ) {
    super(message);
    this.name = "UntranslatedOutputError";
  }
}

export interface Inconsistency {
  source: string;
  expected: string;
  kind: "glossary";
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

/**
 * 從最靠近的那一頭開始取，累計字數不超過上限就繼續取。
 * 最靠近的那一段一定會取（就算它自己就超過上限），這樣前後文不會因為一段很長而整個不見。
 * items 要依「由近到遠」的順序傳入，回傳的也是由近到遠。
 */
export function takeWithin<T>(items: readonly T[], length: (item: T) => number, maxChars: number): T[] {
  const taken: T[] = [];
  let total = 0;
  for (const item of items) {
    const size = length(item);
    if (taken.length > 0 && total + size > maxChars) break;
    taken.push(item);
    total += size;
  }
  return taken;
}

const charCount = (text: string): number => Array.from(text).length;

/** 前文：緊接在這個小塊之前、已經翻好的段落（原文與譯文），依原本的順序。 */
export function contextBefore(
  translated: readonly { source: string; translation: string }[],
  maxChars: number = CONTEXT_BEFORE_CHARS,
): { source: string; translation: string }[] {
  return takeWithin([...translated].reverse(), (p) => charCount(p.source), maxChars).reverse();
}

/** 後文：緊接在這個小塊之後的原文段落，依原本的順序。 */
export function contextAfter(following: readonly string[], maxChars: number = CONTEXT_AFTER_CHARS): string[] {
  return takeWithin(following, charCount, maxChars);
}

/** 把叫法描述成「叫法（譯名，性別）」；用目前的詞表反查角色，所以合併後拿到的是最新資料。 */
export function describeForm(glossary: Glossary, form: string): string {
  const character = findCharacterBySource(glossary, form);
  if (!character) return form;
  const translation = character.forms.find((f) => f.source === form)?.translation;
  const parts = [translation ? `译名：${translation}` : "尚无译名", `性别：${describeGender(character)}`];
  return `${form}（${parts.join("，")}）`;
}

export interface TranslateTextInput {
  glossary: Glossary;
  entries: readonly IndexedItem[];
  pov: readonly PovSegment[];
  /** 前文：這個小塊之前已經翻好的段落（原文與譯文），已經挑好要附的範圍 */
  previous: readonly { source: string; translation: string }[];
  /** 後文：這個小塊之後的原文段落，已經挑好要附的範圍 */
  following?: readonly string[];
}

/** 【詞表】：文字裡命中的人名（附譯名與性別）與術語（附譯名）。沒有命中回傳 undefined。 */
export function glossarySection(glossary: Glossary, text: string): string | undefined {
  const hits = findHits(glossary, text);
  const lines = [
    ...hits.characters.map(({ character, presentForms }) => {
      const forms = presentForms
        .map((source) => {
          const translation = character.forms.find((f) => f.source === source)?.translation;
          return `${source}→${translation ?? "（尚无译名）"}`;
        })
        .join("、");
      return `人名：${forms}（性别：${describeGender(character)}）`;
    }),
    ...hits.terms.map((t) => `术语：${t.source}→${t.translation ?? "（尚无译名）"}`),
  ];
  return lines.length > 0 ? `【词表】\n${lines.join("\n")}` : undefined;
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
    sections.push(`【叙述视角】\n${describePov(pov[0].segment, describe)}`);
  } else if (pov.length > 1) {
    sections.push(
      `【叙述视角】\n${pov.map((p) => `[${p.from}]～[${p.to}]：${describePov(p.segment, describe)}`).join("\n")}`,
    );
  }

  // 詞表：只看要翻譯的文本裡出現的詞
  const glossary = glossarySection(input.glossary, text);
  if (glossary) sections.push(glossary);

  // 前文
  if (input.previous.length > 0) {
    sections.push(
      `【前文（已翻译，只供参考，不要输出）】\n${input.previous.map((p) => `原文：${p.source}\n译文：${p.translation}`).join("\n\n")}`,
    );
  }

  // 後文
  const following = input.following ?? [];
  if (following.length > 0) {
    sections.push(`【后文（还没翻译，只供参考，不要翻译、不要输出）】\n${following.join("\n\n")}`);
  }

  sections.push(`【要翻译的文本】\n${numberedBody(paragraphEntries(input.entries))}`);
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

const HANGUL_CHAR_RE = /[\uAC00-\uD7AF]/;
const HANGUL_ALL_RE = /[\uAC00-\uD7AF]/g;
const TRANSLATED_LETTER_RE = /[\u4E00-\u9FFFA-Za-z]/g;

/** 判斷單行譯文是否漏翻（原文含韓文，但譯文仍殘留大量韓文或與原文相同）。 */
export function isUntranslatedKorean(source: string, translation: string): boolean {
  const sourceTrimmed = source.trim();
  const translationTrimmed = translation.trim();
  if (!HANGUL_CHAR_RE.test(sourceTrimmed)) return false;

  if (translationTrimmed === sourceTrimmed) return true;

  const hangulCount = translationTrimmed.match(HANGUL_ALL_RE)?.length ?? 0;
  if (hangulCount < 2) return false;

  const translatedCount = translationTrimmed.match(TRANSLATED_LETTER_RE)?.length ?? 0;
  const totalLetters = hangulCount + translatedCount;
  return hangulCount >= 6 || (totalLetters > 0 && hangulCount / totalLetters > 0.3);
}

/** 找出所有漏翻（仍為韓文）的段落編號。 */
export function findUntranslatedLines(
  lines: readonly TranslatedLine[],
  sourceByIndex: ReadonlyMap<number, string>,
): number[] {
  return lines
    .filter(({ index, text }) => {
      const source = sourceByIndex.get(index);
      return source !== undefined && isUntranslatedKorean(source, text);
    })
    .map(({ index }) => index);
}

/** 原文出現已有譯名的詞表詞，譯文卻沒有包含那個譯名（只報告）。 */
export function findInconsistencies(glossary: Glossary, sourceText: string, translation: string): Inconsistency[] {
  const hits = findHits(glossary, sourceText);
  const expected: Inconsistency[] = [
    ...hits.terms.flatMap((t) => (t.translation ? [{ source: t.source, expected: t.translation, kind: "glossary" as const }] : [])),
    ...hits.characters.flatMap(({ character, presentForms }) =>
      presentForms.flatMap((source) => {
        const value = character.forms.find((f) => f.source === source)?.translation;
        return value ? [{ source, expected: value, kind: "glossary" as const }] : [];
      }),
    ),
  ];

  // 詞表詞只出現在更長的詞表詞裡面時，譯文本來就不會有它自己的譯名，不算不一致
  const words = [...hits.terms.map((t) => t.source), ...hits.characters.flatMap((c) => c.presentForms)];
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

/** 翻多份再挑：有 verifier 時每個小塊翻幾份。 */
export const TRANSLATE_CANDIDATES = 3;

export interface TranslateTextDeps extends StepDeps {
  /** 有的話，每個小塊翻 TRANSLATE_CANDIDATES 份，由 verifier 挑一份；沒有就只翻一份 */
  bestOf?: {
    verifier: Verifier;
    /** 評分標準（prompts/verify-translation） */
    criterion: string;
  };
}

/** 翻多份再挑的紀錄。 */
export interface CandidateSelection {
  /** 合格、內容不同的候選有幾份 */
  candidates: number;
  /** 被淘汰的候選：原因 */
  rejected: string[];
  /** verifier 的結果；只剩一份、沒有呼叫 verifier 時沒有這個欄位 */
  verdict?: Selection;
}

export interface TranslateTextResult {
  lines: TranslatedLine[];
  inconsistencies: Inconsistency[];
  /** 譯文段落不對齊而重問的次數 */
  retries: number;
  /** 只有翻多份時才有 */
  selection?: CandidateSelection;
  /** 不含 verifier 的用量 */
  usage: Usage;
}

const VERIFY_NOTE =
  "This is a literary translation task, not a coding task. Each \"trajectory\" is one candidate translation of the same " +
  "source text, given as numbered paragraphs. The output format is already checked: judge only the translation.";

const VERIFY_TASK = "把【要翻译的文本】从韩文翻成中文小说，一段对应一段。其他部分是翻译时的参考资料。";

const candidateText = (lines: readonly TranslatedLine[]): string => lines.map((l) => `[${l.index}] ${l.text}`).join("\n");

const isBadOutput = (error: unknown): error is MisalignedOutputError | UntranslatedOutputError =>
  error instanceof MisalignedOutputError || error instanceof UntranslatedOutputError;

/** 這個小塊沒有任何文字（只有 skip）時不呼叫 AI，回傳 undefined。 */
export async function translateTextChunk(
  deps: TranslateTextDeps,
  args: TranslateTextInput & CallOptions,
): Promise<TranslateTextResult | undefined> {
  const lines = textEntries(args.entries);
  if (lines.length === 0) return undefined;

  const message = buildTranslateTextMessage(args);
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const sourceByIndex = new Map(
    paragraphEntries(args.entries).map((e) => [e.index, "paragraph" in e.item ? e.item.paragraph : ""]),
  );

  /** 翻一份並檢查；不合格時丟 MisalignedOutputError 或 UntranslatedOutputError */
  const translateOnce = async (): Promise<TranslatedLine[]> => {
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
    const answer = translateTextSchema.parse(result.object);
    const candidate = verifyLines(answer.lines, lines.map((l) => l.index));
    const untranslated = findUntranslatedLines(candidate, sourceByIndex);
    if (untranslated.length > 0) {
      throw new UntranslatedOutputError(`譯文疑似漏翻韓文：段落 [${untranslated.join(", ")}]`, untranslated);
    }
    return candidate;
  };

  const rejected: string[] = [];
  /** 翻好幾份，回傳合格而且內容不同的；一份都沒有就丟最後一個不合格的原因 */
  const translateMany = async (): Promise<TranslatedLine[][]> => {
    const candidates = new Map<string, TranslatedLine[]>();
    let failure: unknown;
    for (let i = 0; i < TRANSLATE_CANDIDATES; i++) {
      try {
        const candidate = await translateOnce();
        const text = candidateText(candidate);
        if (!candidates.has(text)) candidates.set(text, candidate);
      } catch (error) {
        // 格式不對也只淘汰這一份；連不上、逾時、取消等不是譯文的問題，直接失敗
        if (!isBadOutput(error) && !(error instanceof LlmError && error.kind === "schema_validation")) throw error;
        rejected.push(error.message);
        failure = error;
      }
    }
    if (candidates.size === 0) throw failure;
    return [...candidates.values()];
  };

  let retries = 0;
  let candidates: TranslatedLine[][] | undefined;
  for (let attempt = 1; candidates === undefined; attempt++) {
    try {
      candidates = deps.bestOf ? await translateMany() : [await translateOnce()];
    } catch (error) {
      if (!isBadOutput(error) || attempt >= MAX_ALIGN_ATTEMPTS) throw error;
      retries++;
    }
  }

  let verdict: Selection | undefined;
  if (deps.bestOf && candidates.length > 1) {
    verdict = await deps.bestOf.verifier.select({
      problem: `${VERIFY_TASK}\n\n${message}`,
      note: VERIFY_NOTE,
      criteria: { "Translation quality": deps.bestOf.criterion },
      candidates: candidates.map(candidateText),
      ...(args.signal && { signal: args.signal }),
    });
  }
  const verified = candidates[verdict?.index ?? 0] as TranslatedLine[];

  const sourceText = itemsText(paragraphEntries(args.entries).map((e) => e.item));
  const translation = verified.map((l) => l.text).join("\n");
  return {
    lines: verified,
    inconsistencies: findInconsistencies(args.glossary, sourceText, translation),
    retries,
    ...(deps.bestOf && { selection: { candidates: candidates.length, rejected, ...(verdict && { verdict }) } }),
    usage,
  };
}
