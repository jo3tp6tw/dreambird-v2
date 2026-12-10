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
    /** 取樣參數；不填就用伺服器（或模型卡）的預設 */
    topP: z.number().gt(0).max(1).optional(),
    topK: z.number().int().positive().optional(),
    presencePenalty: z.number().min(-2).max(2).optional(),
    /**
     * 思考 token 的硬上限，到了就收尾並輸出答案（以 reasoning_budget_tokens 送出）；不填就不限制。
     * 沒有它，思考可能用完 maxTokens 而沒有答案。要小於 maxTokens
     */
    thinkingTokenBudget: z.number().int().positive().optional(),
  })
  .strict();

export type PolyStrataOptions = z.infer<typeof polyStrataOptionsSchema>;
