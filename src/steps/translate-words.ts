import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import {
  type Glossary,
  type Word,
  allWords,
  findCharacter,
  relatedTranslated,
} from "../core/glossary";
import { itemsText, textLines } from "../core/text";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 流程四：給譯名。讀一個小塊，把這個小塊裡出現、還沒有譯名的詞翻出來。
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

/** 這個小塊裡出現、還沒有譯名的詞。 */
export function wordsToTranslate(glossary: Glossary, items: readonly ChapterItem[]): Word[] {
  const text = itemsText(items);
  return allWords(glossary).filter((w) => w.translation === undefined && text.includes(w.source));
}

function genderLabel(g: "male" | "female" | "unknown"): string {
  return g === "male" ? "男（推測）" : g === "female" ? "女（推測）" : "不明";
}

export function buildTranslateMessage(
  glossary: Glossary,
  words: readonly Word[],
  items: readonly ChapterItem[],
): string {
  const lines = words.map((w, i) => {
    const parts = [`${i + 1}. ${w.source}（${w.kind === "person" ? "人名" : "術語"}）`];
    if (w.kind === "person" && w.characterId) {
      const character = findCharacter(glossary, w.characterId);
      if (character) {
        parts.push(`性別：${genderLabel(character.gender)}`);
        const siblings = character.forms.filter((f) => f.source !== w.source && f.translation);
        if (siblings.length > 0) {
          parts.push(`同一角色的其他叫法：${siblings.map((f) => `${f.source}→${f.translation}`).join("、")}`);
        }
      }
    }
    const related = relatedTranslated(glossary, w.source).filter(
      (r) => !(w.characterId && r.characterId === w.characterId),
    );
    if (related.length > 0) {
      parts.push(`看起來相關、已翻譯的詞（不一定是同一個人或同一個東西）：${related.map((r) => `${r.source}→${r.translation}`).join("、")}`);
    }
    return parts.join("｜");
  });

  const body = textLines(items).map((line) => {
    const item = items[line.index] as ChapterItem;
    return "title" in item ? `[標題] ${line.text}` : line.text;
  });
  return `【要翻譯的詞】\n${lines.join("\n")}\n\n【文本】\n${body.join("\n\n")}`;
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
  args: { glossary: Glossary; items: readonly ChapterItem[] } & CallOptions,
): Promise<TranslateResult | undefined> {
  const words = wordsToTranslate(args.glossary, args.items);
  if (words.length === 0) return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildTranslateMessage(args.glossary, words, args.items) }],
    output: { type: "json", schema: translateSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("translate-words", args),
  });
  const answer = translateSchema.parse(result.object);
  const verified = verifyTranslations(answer, new Set(words.map((w) => w.source)));
  return { ...verified, usage: result.usage };
}
