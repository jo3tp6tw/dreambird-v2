import { z } from "zod";
import type { ChunkLimits } from "./chunk";

// ---------- 分析檔格式（文檔 05 §5） ----------
//
// 一章一個檔：流程五（翻譯前分析）的結果，與流程六（翻譯）的進度、譯文、章節術語。
// 只在這一章有效，不寫進詞表。

export const TEMP_TERM_KINDS = ["address", "object", "phrase", "sense"] as const;
export type TempTermKind = (typeof TEMP_TERM_KINDS)[number];

/** 一段視角。角色存的是「叫法」（不是編號），角色合併後仍然找得到。 */
const povSegmentSchema = z.discriminatedUnion("person", [
  z
    .object({ start: z.number().int().min(0), person: z.literal("first"), narrator: z.string().min(1).nullable() })
    .strict(),
  z
    .object({ start: z.number().int().min(0), person: z.literal("third"), viewpoint: z.string().min(1).nullable() })
    .strict(),
]);

const tempTermSchema = z
  .object({
    source: z.string().min(1),
    kind: z.enum(TEMP_TERM_KINDS),
    note: z.string(),
    /** 整章原文裡出現的次數（字串計數） */
    count: z.number().int().min(0),
  })
  .strict();

const chapterTermSchema = z
  .object({
    source: z.string().min(1),
    translation: z.string().min(1),
    /** 在第幾個小塊定下來的 */
    chunk: z.number().int().min(0),
  })
  .strict();

const lineSchema = z.object({ index: z.number().int().min(0), text: z.string() }).strict();

export const analysisSchema = z
  .object({
    version: z.literal(1),
    chapterId: z.string().min(1),
    pretranslate: z
      .object({
        completedAt: z.string(),
        pov: z.array(povSegmentSchema),
        tempTerms: z.array(tempTermSchema),
      })
      .strict()
      .optional(),
    translate: z
      .object({
        limits: z.object({ bigMaxChars: z.number().int().positive(), smallMaxChars: z.number().int().positive() }).strict(),
        chunksDone: z.number().int().min(0),
        lines: z.array(lineSchema),
        chapterTerms: z.array(chapterTermSchema),
        completedAt: z.string().optional(),
      })
      .strict()
      .optional(),
    /** 流程七：標題翻譯 */
    title: z
      .object({
        completedAt: z.string(),
        lines: z.array(lineSchema),
      })
      .strict()
      .optional(),
  })
  .strict();

export type ChapterAnalysis = z.infer<typeof analysisSchema>;
export type PovSegment = z.infer<typeof povSegmentSchema>;
export type TempTerm = z.infer<typeof tempTermSchema>;
export type ChapterTerm = z.infer<typeof chapterTermSchema>;
export type TranslatedLine = z.infer<typeof lineSchema>;
export type TranslateProgress = NonNullable<ChapterAnalysis["translate"]>;

export function emptyAnalysis(chapterId: string): ChapterAnalysis {
  return { version: 1, chapterId };
}

export function parseAnalysis(json: unknown): ChapterAnalysis {
  return analysisSchema.parse(json);
}

export function startTranslate(limits: ChunkLimits): TranslateProgress {
  return { limits: { ...limits }, chunksDone: 0, lines: [], chapterTerms: [] };
}

// ---------- 查詢 ----------

/** 字串在文字裡出現幾次（不重疊）。 */
export function countOccurrences(text: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let at = text.indexOf(needle);
  while (at >= 0) {
    count++;
    at = text.indexOf(needle, at + needle.length);
  }
  return count;
}

/** 與 [from, to]（段落編號，含兩端）重疊的視角段落，連同每段在這個範圍內的實際範圍。 */
export function povFor(
  pov: readonly PovSegment[],
  from: number,
  to: number,
): { segment: PovSegment; from: number; to: number }[] {
  const result: { segment: PovSegment; from: number; to: number }[] = [];
  pov.forEach((segment, i) => {
    const next = pov[i + 1];
    const end = next ? next.start - 1 : Number.POSITIVE_INFINITY;
    const lo = Math.max(segment.start, from);
    const hi = Math.min(end, to);
    if (lo <= hi) result.push({ segment, from: lo, to: hi });
  });
  return result;
}

/** 視角裡的角色（叫法）。 */
export function povCharacter(segment: PovSegment): string | null {
  return segment.person === "first" ? segment.narrator : segment.viewpoint;
}
