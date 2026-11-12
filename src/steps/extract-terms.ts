import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import { type Glossary, findCharacterBySource, findHits } from "../core/glossary";
import { itemsText } from "../core/text";
import type { Usage } from "../ports/llm";
import { type Dropped, extractBody, verifyWords } from "./extract-names";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 流程二：從大塊文本提取作品自創的專有名詞（術語）的原文（文檔 03）。
// 在人名提取之後執行：已知的人名會附給模型（不要收），模型還是收到的話由程式去掉。

export const extractTermsSchema = z.object({ terms: z.array(z.string()) }).strict();

/** 這段文字裡已知的人名（不要收）、已收錄的術語（不要重複輸出）+ 文本，組成 user 訊息。 */
export function buildExtractTermsMessage(glossary: Glossary, items: readonly ChapterItem[]): string {
  const hits = findHits(glossary, itemsText(items));
  const sections: string[] = [];
  const names = hits.characters.flatMap((h) => h.presentForms);
  if (names.length > 0) sections.push(`【這段文字裡的人名（不是術語，不要收）】\n${names.join("、")}`);
  if (hits.terms.length > 0) {
    sections.push(`【已收錄的術語（不要重複輸出）】\n${hits.terms.map((t) => t.source).join("、")}`);
  }
  sections.push(`【文本】\n${extractBody(items)}`);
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
  dropped: Dropped[];
  usage: Usage;
}

/** 沒有任何 title / paragraph 文字時不呼叫 AI，回傳 undefined。 */
export async function extractTerms(
  deps: StepDeps,
  args: { glossary: Glossary; items: readonly ChapterItem[] } & CallOptions,
): Promise<ExtractTermsResult | undefined> {
  const text = itemsText(args.items);
  if (text.trim() === "") return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildExtractTermsMessage(args.glossary, args.items) }],
    output: { type: "json", schema: extractTermsSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("extract-terms", args),
  });

  const parsed = extractTermsSchema.parse(result.object);
  const verified = verifyWords("term", parsed.terms, text);
  const named = dropNames(args.glossary, verified.kept);
  return { terms: named.kept, dropped: [...verified.dropped, ...named.dropped], usage: result.usage };
}
