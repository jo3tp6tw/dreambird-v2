import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import { type Glossary, findHits } from "../core/glossary";
import { itemsText, textLines } from "../core/text";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 流程一：從大塊文本提取人名的原文（文檔 03）。只收人名，不處理別稱，不給譯名。

export const extractNamesSchema = z.object({ characters: z.array(z.string()) }).strict();

export interface Dropped {
  kind: "term" | "character";
  value: string;
  /** is-name：術語提取收到了已知的人名 */
  reason: "empty" | "not-in-text" | "is-name";
}

/** 文本：標題行前面標明 [標題]。 */
export function extractBody(items: readonly ChapterItem[]): string {
  return textLines(items)
    .map((line) => {
      const item = items[line.index] as ChapterItem;
      return "title" in item ? `[標題] ${line.text}` : line.text;
    })
    .join("\n\n");
}

/** 已收錄且出現在這段文字裡的人名（不要重複輸出）+ 文本，組成 user 訊息。 */
export function buildExtractNamesMessage(glossary: Glossary, items: readonly ChapterItem[]): string {
  const hits = findHits(glossary, itemsText(items));
  const sections: string[] = [];
  const known = hits.characters.flatMap((h) => h.presentForms);
  if (known.length > 0) sections.push(`【已收錄的人名（不要重複輸出）】\n${known.join("、")}`);
  sections.push(`【文本】\n${extractBody(items)}`);
  return sections.join("\n\n");
}

/** 出處檢查：每個詞都必須在這個大塊的文字裡真的出現；去頭尾空白、去重。 */
export function verifyWords(
  kind: Dropped["kind"],
  list: readonly string[],
  text: string,
): { kept: string[]; dropped: Dropped[] } {
  const kept: string[] = [];
  const dropped: Dropped[] = [];
  for (const raw of list) {
    const value = raw.trim();
    if (value === "") dropped.push({ kind, value: raw, reason: "empty" });
    else if (!text.includes(value)) dropped.push({ kind, value, reason: "not-in-text" });
    else if (!kept.includes(value)) kept.push(value);
  }
  return { kept, dropped };
}

export interface ExtractNamesResult {
  characters: string[];
  dropped: Dropped[];
  usage: Usage;
}

/** 沒有任何 title / paragraph 文字時不呼叫 AI，回傳 undefined。 */
export async function extractNames(
  deps: StepDeps,
  args: { glossary: Glossary; items: readonly ChapterItem[] } & CallOptions,
): Promise<ExtractNamesResult | undefined> {
  const text = itemsText(args.items);
  if (text.trim() === "") return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildExtractNamesMessage(args.glossary, args.items) }],
    output: { type: "json", schema: extractNamesSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("extract-names", args),
  });

  const parsed = extractNamesSchema.parse(result.object);
  const { kept, dropped } = verifyWords("character", parsed.characters, text);
  return { characters: kept, dropped, usage: result.usage };
}
