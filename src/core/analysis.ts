import { z } from "zod";
import type { ChunkLimits } from "./chunk";

// ---------- 分析檔格式（文檔 05 §5） ----------
//
// 一章一個檔：視角流程的結果，與翻譯流程的進度、譯文。
// 只在這一章有效，不寫進詞表。

/** 一段視角。角色存的是「叫法」（不是編號），角色合併後仍然找得到。 */
const povSegmentSchema = z.discriminatedUnion("person", [
  z
    .object({ start: z.number().int().min(0), person: z.literal("first"), narrator: z.string().min(1).nullable() })
    .strict(),
  z
    .object({ start: z.number().int().min(0), person: z.literal("third"), viewpoint: z.string().min(1).nullable() })
    .strict(),
]);

const lineSchema = z.object({ index: z.number().int().min(0), text: z.string() }).strict();

export const analysisSchema = z
  .object({
    version: z.literal(2),
    chapterId: z.string().min(1),
    /** 視角流程 */
    pov: z
      .object({
        completedAt: z.string(),
        segments: z.array(povSegmentSchema),
      })
      .strict()
      .optional(),
    translate: z
      .object({
        limits: z.object({ bigMaxChars: z.number().int().positive(), smallMaxChars: z.number().int().positive() }).strict(),
        chunksDone: z.number().int().min(0),
        lines: z.array(lineSchema),
        completedAt: z.string().optional(),
      })
      .strict()
      .optional(),
    /** 複查：挑出來的段落與改過的結果；全部改完才套用到 translate.lines */
    review: z
      .object({
        /** 已經挑完幾個大塊 */
        chunksPicked: z.number().int().min(0),
        picks: z.array(z.object({ index: z.number().int().min(0), reasons: z.array(z.string()) }).strict()),
        fixes: z.array(
          z
            .object({
              index: z.number().int().min(0),
              before: z.string(),
              after: z.string(),
              changed: z.boolean(),
              meaning: z.string(),
              rejected: z.enum(["empty", "untranslated"]).optional(),
            })
            .strict(),
        ),
        completedAt: z.string().optional(),
      })
      .strict()
      .optional(),
    /** 標題翻譯 */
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
export type TranslatedLine = z.infer<typeof lineSchema>;
export type ReviewProgress = NonNullable<ChapterAnalysis["review"]>;
export type TranslateProgress = NonNullable<ChapterAnalysis["translate"]>;

export function emptyAnalysis(chapterId: string): ChapterAnalysis {
  return { version: 2, chapterId };
}

export function parseAnalysis(json: unknown): ChapterAnalysis {
  return analysisSchema.parse(json);
}

export function startTranslate(limits: ChunkLimits): TranslateProgress {
  return { limits: { ...limits }, chunksDone: 0, lines: [] };
}

// ---------- 查詢 ----------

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
