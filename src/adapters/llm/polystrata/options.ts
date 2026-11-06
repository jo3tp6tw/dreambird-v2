import { z } from "zod";

/**
 * profile 的 options（本機 PolyStrata 伺服器，OpenAI 相容的 /v1/chat/completions）。
 * 基礎版：刻意沒有任何快取參數（strata_prefix 等），先觀察引擎預設的前綴快取行為。
 */
export const polyStrataOptionsSchema = z
  .object({
    /** 單次回應的 token 上限（含 reasoning） */
    maxTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).optional(),
    /** 伺服器支援 none / low / medium / high / xhigh；不填則沿用伺服器設定 */
    reasoningEffort: z.enum(["none", "low", "medium", "high", "xhigh"]).optional(),
  })
  .strict();

export type PolyStrataOptions = z.infer<typeof polyStrataOptionsSchema>;
