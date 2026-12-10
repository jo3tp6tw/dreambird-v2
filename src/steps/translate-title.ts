import { z } from "zod";
import type { TranslatedLine } from "../core/analysis";
import { type RelatedParagraph, relatedParagraphs } from "../core/bm25";
import type { Glossary } from "../core/glossary";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./step";
import { MAX_ALIGN_ATTEMPTS, MisalignedOutputError, glossarySection, verifyLines } from "./translate-text";

// 標題翻譯（文檔 05 §5）。一章一次，翻這章所有的標題。
// 附前一章標題的原文與譯文、和標題相關的內文段落（原文與譯文）、命中的詞表詞。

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
}

export interface SelectedParagraph extends RelatedParagraph {
  index: number;
}

/** 和標題相關的內文：包含整句標題的段落優先，其次 BM25；都沒有就是空的。 */
export function selectParagraphs(
  input: Pick<TranslateTitleInput, "titles" | "paragraphs">,
  limit: number = MAX_RELATED,
): SelectedParagraph[] {
  const query = input.titles.map((t) => t.text).join(" ");
  return relatedParagraphs(
    query,
    input.paragraphs.map((p) => p.source),
    limit,
  ).map((r) => ({ ...r, index: (input.paragraphs[r.position] as BilingualLine).index }));
}

export function buildTranslateTitleMessage(input: TranslateTitleInput, selected: readonly SelectedParagraph[]): string {
  const sections: string[] = [];

  if (input.previousTitles.length > 0) {
    sections.push(
      `【前一章的标题】\n${input.previousTitles.map((t) => `原文：${t.source}\n译文：${t.translation}`).join("\n\n")}`,
    );
  }

  const related = selected.map((s) => input.paragraphs[s.position] as BilingualLine);
  const text = [...input.titles.map((t) => t.text), ...related.map((p) => p.source)].join("\n");
  const glossary = glossarySection(input.glossary, text);
  if (glossary) sections.push(glossary);

  if (selected.length > 0) {
    const body = selected.map((s) => {
      const p = input.paragraphs[s.position] as BilingualLine;
      const mark = s.containsQuery ? "（这段内文出现和标题相同的句子，标题的译法要和这里一致）\n" : "";
      return `${mark}原文：${p.source}\n译文：${p.translation}`;
    });
    sections.push(`【相关内文（已翻译）】\n${body.join("\n\n")}`);
  }

  sections.push(`【要翻译的标题】\n${input.titles.map((t) => `[${t.index}] ${t.text}`).join("\n")}`);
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

// ---------- 多章模式：連續幾章的標題一次翻（文檔 05 §8） ----------

/** 多章模式每章最多附幾段相關內文。 */
export const MAX_BATCH_RELATED = 3;

export interface TitleBatchChapter {
  chapterId: string;
  /** 這章的標題（原文，index 是段落編號） */
  titles: readonly { index: number; text: string }[];
  /** 這章已翻譯的正文段落 */
  paragraphs: readonly BilingualLine[];
}

export interface TitleBatchResult {
  /** 每章的標題譯文（index 是段落編號） */
  chapters: { chapterId: string; lines: TranslatedLine[]; selected: SelectedParagraph[] }[];
  retries: number;
  usage: Usage;
}

/** 給每個標題一個這批裡的編號（從 1 起），模型用這個編號回答。 */
function numberTitles(chapters: readonly TitleBatchChapter[]) {
  let n = 0;
  return chapters.map((c) => ({ chapter: c, numbered: c.titles.map((t) => ({ n: ++n, ...t })) }));
}

export function buildTitleBatchMessage(
  glossary: Glossary,
  previousTitles: readonly BilingualLine[],
  chapters: readonly TitleBatchChapter[],
  selected: readonly SelectedParagraph[][],
): string {
  const numbered = numberTitles(chapters);
  const sections: string[] = [
    "【说明】\n这次一起翻连续几章的标题。标题前面的方括号是这批的编号，回答时 index 用这个编号。同一系列的标题（例如只差编号 (1)、(2)）格式和用字要一致。",
  ];
  if (previousTitles.length > 0) {
    sections.push(`【前一章的标题】\n${previousTitles.map((t) => `原文：${t.source}\n译文：${t.translation}`).join("\n\n")}`);
  }
  const text = chapters
    .flatMap((c, i) => [...c.titles.map((t) => t.text), ...(selected[i] ?? []).map((s) => (c.paragraphs[s.position] as BilingualLine).source)])
    .join("\n");
  const glossaryText = glossarySection(glossary, text);
  if (glossaryText) sections.push(glossaryText);

  for (const [i, { chapter, numbered: titles }] of numbered.entries()) {
    const parts = [`【第 ${chapter.chapterId} 章】`];
    const related = (selected[i] ?? []).map((s) => {
      const p = chapter.paragraphs[s.position] as BilingualLine;
      const mark = s.containsQuery ? "（这段内文出现和标题相同的句子，标题的译法要和这里一致）\n" : "";
      return `${mark}原文：${p.source}\n译文：${p.translation}`;
    });
    if (related.length > 0) parts.push(`相关内文（已翻译）：\n${related.join("\n\n")}`);
    parts.push(`要翻译的标题：\n${titles.map((t) => `[${t.n}] ${t.text}`).join("\n")}`);
    sections.push(parts.join("\n"));
  }
  return sections.join("\n\n");
}

/** 連續幾章的標題一次翻；這批沒有任何標題時不呼叫 AI，回傳 undefined。 */
export async function translateTitleBatch(
  deps: StepDeps,
  args: { glossary: Glossary; previousTitles: readonly BilingualLine[]; chapters: readonly TitleBatchChapter[] } & CallOptions,
): Promise<TitleBatchResult | undefined> {
  const numbered = numberTitles(args.chapters);
  const all = numbered.flatMap((c) => c.numbered);
  if (all.length === 0) return undefined;
  const selected = args.chapters.map((c) => selectParagraphs(c, MAX_BATCH_RELATED));
  const message = buildTitleBatchMessage(args.glossary, args.previousTitles, args.chapters, selected);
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
      const lines = verifyLines(answer.titles, all.map((t) => t.n));
      const byN = new Map(lines.map((l) => [l.index, l.text]));
      return {
        chapters: numbered.map(({ chapter, numbered: titles }, i) => ({
          chapterId: chapter.chapterId,
          lines: titles.map((t) => ({ index: t.index, text: byN.get(t.n) as string })),
          selected: selected[i] ?? [],
        })),
        retries,
        usage,
      };
    } catch (error) {
      if (!(error instanceof MisalignedOutputError) || attempt >= MAX_ALIGN_ATTEMPTS) throw error;
      retries++;
    }
  }
}
