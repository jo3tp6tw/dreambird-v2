import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import { type Glossary, findCharacterBySource, findHits } from "../core/glossary";
import { itemsText, textLines } from "../core/text";
import type { Usage } from "../ports/llm";
import { type Dropped, verifyWords } from "./extract-names";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 流程二：從大塊文本提取作品自創的專有名詞（術語）的原文（文檔 03）。
// 在人名提取之後執行：已知的人名會附給模型（不要收），模型還是收到的話由程式去掉。

// 每個術語附上它出現的行號（文本每一行前面標著 [行號]），之後批量翻譯拿這些行當參考段落。
// 模型只回詞（沒附行號）也接受：只是這個詞沒有出處可用。
const citedTerm = z.union([z.string().transform((term) => ({ term, line: undefined as number | undefined })), z.object({ term: z.string(), line: z.number().int().optional() }).strict()]);
export const extractTermsSchema = z.object({ terms: z.array(citedTerm) }).strict();

/** 文本：每一行前面標上行號（這個大塊在這一章裡的 item 索引）；標題行再標 [標題]。 */
export function numberedBody(items: readonly ChapterItem[], indexes?: readonly number[]): string {
  return textLines(items)
    .map((line) => {
      const item = items[line.index] as ChapterItem;
      const no = indexes?.[line.index] ?? line.index;
      return `[${no}] ${"title" in item ? "[標題] " : ""}${line.text}`;
    })
    .join("\n\n");
}

/** 這段文字裡已知的人名（不要收）、已收錄的術語（不要重複輸出）+ 文本，組成 user 訊息。 */
export function buildExtractTermsMessage(
  glossary: Glossary,
  items: readonly ChapterItem[],
  indexes?: readonly number[],
): string {
  const hits = findHits(glossary, itemsText(items));
  const sections: string[] = [];
  const names = hits.characters.flatMap((h) => h.presentForms);
  if (names.length > 0) sections.push(`【這段文字裡的人名（不是術語，不要收）】\n${names.join("、")}`);
  if (hits.terms.length > 0) {
    sections.push(`【已收錄的術語（不要重複輸出）】\n${hits.terms.map((t) => t.source).join("、")}`);
  }
  sections.push(`【文本】\n${numberedBody(items, indexes)}`);
  return sections.join("\n\n");
}

/** 跟詞表裡任何一個人名叫法完全相同的詞不收。 */
export function dropNames(glossary: Glossary, terms: readonly string[]): { kept: string[]; dropped: Dropped[] } {
  const kept: string[] = [];
  const dropped: Dropped[] = [];
  for (const value of terms) {
    if (findCharacterBySource(glossary, value)) dropped.push({ kind: "term", value, reason: "is-name" });
    else kept.push(value);
  }
  return { kept, dropped };
}

export interface ExtractTermsResult {
  terms: string[];
  /** 術語 → 模型引用的行號（已檢查：那一行真的含有這個詞）。檢查沒過的只是不記出處，詞照收。 */
  lines: Record<string, number>;
  dropped: Dropped[];
  usage: Usage;
}

/** 引用檢查：行號必須是這個大塊的某一行、而且那一行真的含有這個詞。 */
export function verifyLines(
  cited: readonly { term: string; line?: number | undefined }[],
  items: readonly ChapterItem[],
  indexes?: readonly number[],
): Record<string, number> {
  const textOf = new Map(textLines(items).map((l) => [indexes?.[l.index] ?? l.index, l.text]));
  const lines: Record<string, number> = {};
  for (const { term, line } of cited) {
    const key = term.trim();
    if (key !== "" && !(key in lines) && line !== undefined && textOf.get(line)?.includes(key)) lines[key] = line;
  }
  return lines;
}

/** 沒有任何 title / paragraph 文字時不呼叫 AI，回傳 undefined。 */
export async function extractTerms(
  deps: StepDeps,
  /** indexes：items 各自在這一章裡的 item 索引（行號用）；沒給就用 items 的順序。 */
  args: { glossary: Glossary; items: readonly ChapterItem[]; indexes?: readonly number[] } & CallOptions,
): Promise<ExtractTermsResult | undefined> {
  const text = itemsText(args.items);
  if (text.trim() === "") return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildExtractTermsMessage(args.glossary, args.items, args.indexes) }],
    output: { type: "json", schema: extractTermsSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("extract-terms", args),
  });

  const parsed = extractTermsSchema.parse(result.object);
  const verified = verifyWords("term", parsed.terms.map((t) => t.term), text);
  const named = dropNames(args.glossary, verified.kept);
  const lines = verifyLines(parsed.terms, args.items, args.indexes);
  return {
    terms: named.kept,
    lines: Object.fromEntries(Object.entries(lines).filter(([term]) => named.kept.includes(term))),
    dropped: [...verified.dropped, ...named.dropped],
    usage: result.usage,
  };
}
