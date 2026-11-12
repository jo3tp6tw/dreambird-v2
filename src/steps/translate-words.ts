import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import { type Character, type Glossary, type Word, allWords, findCharacter } from "../core/glossary";
import { DEFAULT_REFERENCES, type ReferenceStrategy, chunkTermsFor, relatedFor } from "../core/references";
import { itemsText, textLines } from "../core/text";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 流程五、六：給譯名。讀一個小塊，把這個小塊裡出現、還沒有譯名的詞翻出來。
// 人名和術語分成兩個階段（先人名、後術語），每次呼叫只翻其中一種。
// 已有譯名的詞不會再翻（給了就固定）；同角色的其他叫法、看起來像的已翻譯詞，當作參考給模型。

export const translateSchema = z
  .object({
    translations: z.array(z.object({ source: z.string(), translation: z.string() }).strict()),
  })
  .strict();

export interface RejectedTranslation {
  source: string;
  reason: "not-requested" | "empty" | "duplicate";
}

export type WordKind = Word["kind"];

/** 這個小塊裡出現、還沒有譯名的詞（只看指定的那一種）。 */
export function wordsToTranslate(glossary: Glossary, items: readonly ChapterItem[], kind: WordKind): Word[] {
  const text = itemsText(items);
  return allWords(glossary).filter((w) => w.kind === kind && w.translation === undefined && text.includes(w.source));
}

export function genderLabel(g: "male" | "female" | "unknown"): string {
  return g === "male" ? "男（推測）" : g === "female" ? "女（推測）" : "不明";
}

/** 性別加上衝突判斷的說明（例如「第 3 章起是女性」），沒有判斷過就只有性別 */
export function describeGender(character: Pick<Character, "gender" | "genderJudgment">): string {
  const note = character.genderJudgment?.note;
  return note ? `${genderLabel(character.gender)}；${note}` : genderLabel(character.gender);
}

export interface WordEntry {
  source: string;
  kind: "term" | "person";
  /** 已轉成顯示用的文字，例如「男（推測）」；只有人名有 */
  genderLabel?: string;
  /** 同一角色、已有譯名的其他叫法 */
  siblings: { source: string; translation: string }[];
  related: { source: string; translation: string }[];
}

/** 組 user 訊息。pipeline 與實驗重播共用，確保格式一致。 */
export function renderTranslateMessage(
  entries: readonly WordEntry[],
  body: string,
  chunkTerms: readonly { source: string; translation: string }[] = [],
  /** 這段文字裡已有譯名的人名（只有翻術語時附上） */
  chunkNames: readonly { source: string; translation: string }[] = [],
): string {
  const lines = entries.map((w, i) => {
    const parts = [`${i + 1}. ${w.source}（${w.kind === "person" ? "人名" : "術語"}）`];
    if (w.genderLabel) parts.push(`性別：${w.genderLabel}`);
    if (w.siblings.length > 0) {
      parts.push(`同一角色的其他叫法：${w.siblings.map((f) => `${f.source}→${f.translation}`).join("、")}`);
    }
    if (w.related.length > 0) {
      parts.push(`看起來相關、已翻譯的詞（不一定是同一個人或同一個東西）：${w.related.map((r) => `${r.source}→${r.translation}`).join("、")}`);
    }
    return parts.join("｜");
  });
  const known =
    chunkTerms.length > 0
      ? `【這段文字裡已有譯名的術語】\n${chunkTerms.map((t) => `${t.source}→${t.translation}`).join("、")}\n\n`
      : "";
  const names =
    chunkNames.length > 0
      ? `【這段文字裡已有譯名的人名】\n${chunkNames.map((t) => `${t.source}→${t.translation}`).join("、")}\n\n`
      : "";
  return `【要翻譯的詞】\n${lines.join("\n")}\n\n${known}${names}【文本】\n${body}`;
}

export function buildTranslateMessage(
  glossary: Glossary,
  words: readonly Word[],
  items: readonly ChapterItem[],
  strategy: ReferenceStrategy = DEFAULT_REFERENCES,
): string {
  const translated = allWords(glossary).filter((w): w is Word & { translation: string } => w.translation !== undefined);
  const entries: WordEntry[] = words.map((w) => {
    const character = w.kind === "person" && w.characterId ? findCharacter(glossary, w.characterId) : undefined;
    return {
      source: w.source,
      kind: w.kind,
      ...(character && { genderLabel: genderLabel(character.gender) }),
      siblings: character
        ? character.forms
            .filter((f) => f.source !== w.source && f.translation)
            .map((f) => ({ source: f.source, translation: f.translation as string }))
        : [],
      related: relatedFor(w, translated, strategy),
    };
  });

  const body = textLines(items).map((line) => {
    const item = items[line.index] as ChapterItem;
    return "title" in item ? `[標題] ${line.text}` : line.text;
  });
  // 翻術語時才附上這段文字裡已有譯名的術語和人名（術語裡包含它們時，譯名要接得起來）
  const forTerms = words.some((w) => w.kind === "term");
  const text = itemsText(items);
  return renderTranslateMessage(
    entries,
    body.join("\n\n"),
    forTerms ? chunkTermsFor(text, translated, strategy) : [],
    forTerms ? translated.filter((w) => w.kind === "person" && text.includes(w.source)) : [],
  );
}

export function verifyTranslations(
  answer: z.infer<typeof translateSchema>,
  requested: ReadonlySet<string>,
): { translations: { source: string; translation: string }[]; rejected: RejectedTranslation[] } {
  const translations: { source: string; translation: string }[] = [];
  const rejected: RejectedTranslation[] = [];
  const seen = new Set<string>();
  for (const entry of answer.translations) {
    const source = entry.source.trim();
    const translation = entry.translation.trim();
    if (!requested.has(source)) rejected.push({ source, reason: "not-requested" });
    else if (translation === "") rejected.push({ source, reason: "empty" });
    else if (seen.has(source)) rejected.push({ source, reason: "duplicate" });
    else {
      seen.add(source);
      translations.push({ source, translation });
    }
  }
  return { translations, rejected };
}

export interface TranslateResult {
  translations: { source: string; translation: string }[];
  rejected: RejectedTranslation[];
  usage: Usage;
}

/** 這個小塊沒有需要翻譯的詞時不呼叫 AI，回傳 undefined。 */
export async function translateChunk(
  deps: StepDeps,
  args: { glossary: Glossary; items: readonly ChapterItem[]; kind: WordKind; references?: ReferenceStrategy } & CallOptions,
): Promise<TranslateResult | undefined> {
  const words = wordsToTranslate(args.glossary, args.items, args.kind);
  if (words.length === 0) return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildTranslateMessage(args.glossary, words, args.items, args.references) }],
    output: { type: "json", schema: translateSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta(args.kind === "person" ? "translate-names" : "translate-terms", args),
  });
  const answer = translateSchema.parse(result.object);
  const verified = verifyTranslations(answer, new Set(words.map((w) => w.source)));
  return { ...verified, usage: result.usage };
}
