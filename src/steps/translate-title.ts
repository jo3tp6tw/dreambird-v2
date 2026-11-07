import { z } from "zod";
import type { ChapterTerm, TempTerm, TranslatedLine } from "../core/analysis";
import { type RelatedParagraph, relatedParagraphs } from "../core/bm25";
import type { Glossary } from "../core/glossary";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";
import {
  MAX_ALIGN_ATTEMPTS,
  MisalignedOutputError,
  chapterTermsSection,
  glossarySection,
  tempTermsInChunk,
  verifyLines,
} from "./translate-text";

// 流程七：標題翻譯（文檔 05 §5）。一章一次，翻這章所有的標題。
// 附前一章標題的原文與譯文、和標題相關的內文段落（原文與譯文）、命中的詞表詞與章節術語。

export const translateTitleSchema = z
  .object({ titles: z.array(z.object({ index: z.number().int(), text: z.string() }).strict()) })
  .strict();

/** 最多附幾段相關內文。 */
export const MAX_RELATED = 5;

export interface BilingualLine {
  index: number;
  source: string;
  translation: string;
}

export interface TranslateTitleInput {
  glossary: Glossary;
  /** 這章的標題（原文） */
  titles: readonly { index: number; text: string }[];
  /** 前一章的標題（原文與譯文）；第一章或前一章沒有標題時是空的 */
  previousTitles: readonly BilingualLine[];
  /** 這章已翻譯的正文段落 */
  paragraphs: readonly BilingualLine[];
  tempTerms: readonly TempTerm[];
  chapterTerms: readonly ChapterTerm[];
}

export interface SelectedParagraph extends RelatedParagraph {
  index: number;
}

/** 和標題相關的內文：包含整句標題的段落優先，其次 BM25；都沒有就是空的。 */
export function selectParagraphs(input: Pick<TranslateTitleInput, "titles" | "paragraphs">): SelectedParagraph[] {
  const query = input.titles.map((t) => t.text).join(" ");
  return relatedParagraphs(
    query,
    input.paragraphs.map((p) => p.source),
    MAX_RELATED,
  ).map((r) => ({ ...r, index: (input.paragraphs[r.position] as BilingualLine).index }));
}

export function buildTranslateTitleMessage(input: TranslateTitleInput, selected: readonly SelectedParagraph[]): string {
  const sections: string[] = [];

  if (input.previousTitles.length > 0) {
    sections.push(
      `【前一章的標題】\n${input.previousTitles.map((t) => `原文：${t.source}\n譯文：${t.translation}`).join("\n\n")}`,
    );
  }

  const related = selected.map((s) => input.paragraphs[s.position] as BilingualLine);
  const text = [...input.titles.map((t) => t.text), ...related.map((p) => p.source)].join("\n");
  const glossary = glossarySection(input.glossary, text);
  if (glossary) sections.push(glossary);
  const decided = chapterTermsSection(tempTermsInChunk(text, input.tempTerms, input.chapterTerms).fixed);
  if (decided) sections.push(decided);

  if (selected.length > 0) {
    const body = selected.map((s) => {
      const p = input.paragraphs[s.position] as BilingualLine;
      const mark = s.containsQuery ? "（這段內文出現和標題相同的句子，標題的譯法要和這裡一致）\n" : "";
      return `${mark}原文：${p.source}\n譯文：${p.translation}`;
    });
    sections.push(`【相關內文（已翻譯）】\n${body.join("\n\n")}`);
  }

  sections.push(`【要翻譯的標題】\n${input.titles.map((t) => `[${t.index}] ${t.text}`).join("\n")}`);
  return sections.join("\n\n");
}

export interface TranslateTitleResult {
  lines: TranslatedLine[];
  selected: SelectedParagraph[];
  retries: number;
  usage: Usage;
}

/** 這章沒有標題時不呼叫 AI，回傳 undefined。 */
export async function translateTitles(
  deps: StepDeps,
  args: TranslateTitleInput & CallOptions,
): Promise<TranslateTitleResult | undefined> {
  if (args.titles.length === 0) return undefined;
  const selected = selectParagraphs(args);
  const message = buildTranslateTitleMessage(args, selected);
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let retries = 0;

  for (let attempt = 1; ; attempt++) {
    const result = await deps.model.generate({
      system: deps.systemPrompt,
      messages: [{ role: "user", content: message }],
      output: { type: "json", schema: translateTitleSchema },
      ...(args.signal && { signal: args.signal }),
      meta: callMeta("translate-title", args),
    });
    usage.inputTokens += result.usage.inputTokens;
    usage.outputTokens += result.usage.outputTokens;
    if (result.usage.cachedInputTokens !== undefined) {
      usage.cachedInputTokens = (usage.cachedInputTokens ?? 0) + result.usage.cachedInputTokens;
    }
    const answer = translateTitleSchema.parse(result.object);
    try {
      const lines = verifyLines(answer.titles, args.titles.map((t) => t.index));
      return { lines, selected, retries, usage };
    } catch (error) {
      if (!(error instanceof MisalignedOutputError) || attempt >= MAX_ALIGN_ATTEMPTS) throw error;
      retries++;
    }
  }
}
