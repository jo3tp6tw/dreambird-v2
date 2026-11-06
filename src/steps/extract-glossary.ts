import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import { type Extraction, type Glossary, findHits } from "../core/glossary";
import { itemsText, textLines } from "../core/text";
import type { LlmModel, Usage } from "../ports/llm";

// 流程一：從大塊文本提取人名與術語的原文（文檔 03）。不處理別稱，不給譯名。

export const extractionSchema = z
  .object({
    terms: z.array(z.string()),
    characters: z.array(z.string()),
  })
  .strict();

export interface Dropped {
  kind: "term" | "character";
  value: string;
  reason: "empty" | "not-in-text";
}

export interface StepDeps {
  model: LlmModel;
  /** prompt 檔的內容（system） */
  systemPrompt: string;
}

export interface CallOptions {
  signal?: AbortSignal;
  traceId?: string;
  /** 呼叫的情境（哪本小說、哪一章、哪個階段…），給呼叫紀錄用 */
  context?: Record<string, string | number>;
}

/** 組出 LlmInput.meta：步驟名稱、追蹤代碼、情境。 */
export function callMeta(step: string, call: CallOptions) {
  return {
    step,
    ...(call.traceId && { traceId: call.traceId }),
    ...(call.context && { context: call.context }),
  };
}

/** 已收錄且出現在這段文字裡的詞（不要重複輸出）+ 文本，組成 user 訊息。 */
export function buildExtractMessage(glossary: Glossary, items: readonly ChapterItem[]): string {
  const text = itemsText(items);
  const hits = findHits(glossary, text);
  const sections: string[] = [];

  const known = [
    ...(hits.terms.length > 0 ? [`術語：${hits.terms.map((t) => t.source).join("、")}`] : []),
    ...(hits.characters.length > 0
      ? [`人名：${hits.characters.flatMap((h) => h.presentForms).join("、")}`]
      : []),
  ];
  if (known.length > 0) sections.push(["【已收錄的詞（不要重複輸出）】", ...known].join("\n"));

  const body = textLines(items).map((line) => {
    const item = items[line.index] as ChapterItem;
    return "title" in item ? `[標題] ${line.text}` : line.text;
  });
  sections.push(`【文本】\n${body.join("\n\n")}`);
  return sections.join("\n\n");
}

/** 出處檢查：每個詞都必須在這個大塊的文字裡真的出現；去頭尾空白、去重。 */
export function verifyExtraction(
  extraction: Extraction,
  text: string,
): { kept: Extraction; dropped: Dropped[] } {
  const dropped: Dropped[] = [];
  const pick = (kind: Dropped["kind"], list: readonly string[]): string[] => {
    const kept: string[] = [];
    for (const raw of list) {
      const value = raw.trim();
      if (value === "") dropped.push({ kind, value: raw, reason: "empty" });
      else if (!text.includes(value)) dropped.push({ kind, value, reason: "not-in-text" });
      else if (!kept.includes(value)) kept.push(value);
    }
    return kept;
  };
  return {
    kept: { characters: pick("character", extraction.characters), terms: pick("term", extraction.terms) },
    dropped,
  };
}

export interface ExtractResult {
  extraction: Extraction;
  dropped: Dropped[];
  usage: Usage;
}

/** 沒有任何 title / paragraph 文字時不呼叫 AI，回傳 undefined。 */
export async function extractWords(
  deps: StepDeps,
  args: { glossary: Glossary; items: readonly ChapterItem[] } & CallOptions,
): Promise<ExtractResult | undefined> {
  const text = itemsText(args.items);
  if (text.trim() === "") return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildExtractMessage(args.glossary, args.items) }],
    output: { type: "json", schema: extractionSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("extract-glossary", args),
  });

  const parsed = extractionSchema.parse(result.object);
  const { kept, dropped } = verifyExtraction(parsed, text);
  return { extraction: kept, dropped, usage: result.usage };
}
