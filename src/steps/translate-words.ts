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

/**
 * 翻人名時多一個判斷：這個詞是不是真的人名。收進人名表的詞可能其實是物品、設定用語或一般詞
 * （提取時一次只看一章，看不出來）；翻譯時的參考段落帶著第一次出現的位置，比較看得出來。
 * is_name 是 false 的詞，退回術語那邊用意思翻。舊的回答沒有這個欄位時視為人名。
 */
export const translateNamesSchema = z
  .object({
    translations: z.array(z.object({ source: z.string(), is_name: z.boolean().optional(), translation: z.string() }).strict()),
  })
  .strict();

const schemaFor = (kind: WordKind) => (kind === "person" ? translateNamesSchema : translateSchema);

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
  return g === "male" ? "男（推测）" : g === "female" ? "女（推测）" : "不明";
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
  /** 多章模式：同一角色、這一批一起翻的其他叫法（還沒有譯名） */
  batchSiblings?: string[];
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
    const parts = [`${i + 1}. ${w.source}（${w.kind === "person" ? "人名" : "术语"}）`];
    if (w.genderLabel) parts.push(`性别：${w.genderLabel}`);
    if (w.siblings.length > 0) {
      parts.push(`同一角色的其他叫法：${w.siblings.map((f) => `${f.source}→${f.translation}`).join("、")}`);
    }
    if (w.batchSiblings && w.batchSiblings.length > 0) {
      parts.push(`同一角色、这次一起翻的叫法：${w.batchSiblings.join("、")}`);
    }
    if (w.related.length > 0) {
      parts.push(`看起来相关、已翻译的词（不一定是同一个人或同一个东西）：${w.related.map((r) => `${r.source}→${r.translation}`).join("、")}`);
    }
    return parts.join("｜");
  });
  const known =
    chunkTerms.length > 0
      ? `【这段文字里已有译名的术语】\n${chunkTerms.map((t) => `${t.source}→${t.translation}`).join("、")}\n\n`
      : "";
  const names =
    chunkNames.length > 0
      ? `【这段文字里已有译名的人名】\n${chunkNames.map((t) => `${t.source}→${t.translation}`).join("、")}\n\n`
      : "";
  return `【要翻译的词】\n${lines.join("\n")}\n\n${known}${names}【文本】\n${body}`;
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
    return "title" in item ? `[标题] ${line.text}` : line.text;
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
  answer: { translations: { source: string; translation: string; is_name?: boolean | undefined }[] },
  requested: ReadonlySet<string>,
  kind: WordKind = "term",
): { translations: { source: string; translation: string }[]; rejected: RejectedTranslation[]; notNames: string[] } {
  const translations: { source: string; translation: string }[] = [];
  const rejected: RejectedTranslation[] = [];
  const notNames: string[] = [];
  const seen = new Set<string>();
  for (const entry of answer.translations) {
    const source = entry.source.trim();
    const translation = entry.translation.trim();
    if (!requested.has(source)) rejected.push({ source, reason: "not-requested" });
    else if (seen.has(source)) rejected.push({ source, reason: "duplicate" });
    else if (kind === "person" && entry.is_name === false) {
      // 不是人名：不收譯名，退回術語（那邊用意思翻）
      seen.add(source);
      notNames.push(source);
    } else if (translation === "") rejected.push({ source, reason: "empty" });
    else {
      seen.add(source);
      translations.push({ source, translation });
    }
  }
  return { translations, rejected, notNames };
}

export interface TranslateResult {
  translations: { source: string; translation: string }[];
  rejected: RejectedTranslation[];
  /** 翻人名時被判斷為「不是人名」的詞（之後改走術語階段）；舊的暫存結果沒有這個欄位 */
  notNames?: string[];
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
    output: { type: "json", schema: schemaFor(args.kind) },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta(args.kind === "person" ? "translate-names" : "translate-terms", args),
  });
  const answer = schemaFor(args.kind).parse(result.object);
  const verified = verifyTranslations(answer, new Set(words.map((w) => w.source)), args.kind);
  return { ...verified, usage: result.usage };
}

// ---------- 多章模式：一批詞一次翻（文檔 03 §8.6） ----------

/** 給模型的說明：文本不是連續的一段，而是這批詞在作品各處出現的段落；同一批有相同部分的詞要一致。 */
const BATCH_NOTE =
  "（以下是这些词在作品各处出现的段落，依章节顺序排列，段落之间不一定相连。" +
  "清单里的词如果有相同的部分（同样的字），那一部分要用一样的译法。）";

/**
 * 組多章模式一批的 user 訊息：格式與逐章的相同（同一份 system prompt），文本換成這批詞的參考段落。
 * 參考資訊只用已經定案的譯名。
 */
export function buildBatchTranslateMessage(
  glossary: Glossary,
  words: readonly Word[],
  passagesText: string,
  strategy: ReferenceStrategy = DEFAULT_REFERENCES,
): string {
  const translated = allWords(glossary).filter((w): w is Word & { translation: string } => w.translation !== undefined);
  const inBatch = new Set(words.map((w) => w.source));
  const entries: WordEntry[] = words.map((w) => {
    const character = w.kind === "person" && w.characterId ? findCharacter(glossary, w.characterId) : undefined;
    const others = character ? character.forms.filter((f) => f.source !== w.source) : [];
    return {
      source: w.source,
      kind: w.kind,
      ...(character && { genderLabel: genderLabel(character.gender) }),
      siblings: others.filter((f) => f.translation).map((f) => ({ source: f.source, translation: f.translation as string })),
      batchSiblings: others.filter((f) => !f.translation && inBatch.has(f.source)).map((f) => f.source),
      related: relatedFor(w, translated, strategy),
    };
  });
  const forTerms = words.some((w) => w.kind === "term");
  return renderTranslateMessage(
    entries,
    `${BATCH_NOTE}\n\n${passagesText}`,
    forTerms ? chunkTermsFor(passagesText, translated, strategy) : [],
    forTerms ? translated.filter((w) => w.kind === "person" && passagesText.includes(w.source)) : [],
  );
}

/** 多章模式：翻一批詞（words 不能是空的）。 */
export async function translateBatch(
  deps: StepDeps,
  args: { glossary: Glossary; words: readonly Word[]; passagesText: string; references?: ReferenceStrategy } & CallOptions,
): Promise<TranslateResult> {
  const kind = args.words[0]?.kind ?? "person";
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildBatchTranslateMessage(args.glossary, args.words, args.passagesText, args.references) }],
    output: { type: "json", schema: schemaFor(kind) },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta(kind === "person" ? "translate-names" : "translate-terms", args),
  });
  const answer = schemaFor(kind).parse(result.object);
  const verified = verifyTranslations(answer, new Set(args.words.map((w) => w.source)), kind);
  return { ...verified, usage: result.usage };
}
