import { z } from "zod";

const providerPreferencesSchema = z
  .object({
    order: z.array(z.string().min(1)).optional(),
    only: z.array(z.string().min(1)).optional(),
    ignore: z.array(z.string().min(1)).optional(),
    allowFallbacks: z.boolean().optional(),
    dataCollection: z.enum(["allow", "deny"]).optional(),
    zdr: z.boolean().optional(),
    sort: z.enum(["price", "throughput", "latency"]).optional(),
  })
  .strict();

const reasoningSchema = z
  .object({
    effort: z.enum(["minimal", "low", "medium", "high", "xhigh"]).optional(),
    maxTokens: z.number().int().positive().optional(),
  })
  .strict()
  .refine((r) => (r.effort === undefined) !== (r.maxTokens === undefined), {
    message: "reasoning 的 effort 與 maxTokens 必須擇一",
  });

/**
 * profile 的 options（文檔 01 §13.2）。
 * 刻意沒有 `models`：模型間的 fallback 走 withFallback middleware。
 */
export const openRouterOptionsSchema = z
  .object({
    /** reasoning 也計入這個額度 */
    maxTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).optional(),
    reasoning: reasoningSchema.optional(),
    cacheControl: z.object({ ttl: z.enum(["5m", "1h"]).optional() }).strict().optional(),
    /** 讓路由黏住同一供應商以維持快取 */
    sessionId: z.string().min(1).max(256).optional(),
    provider: providerPreferencesSchema.optional(),
    /** 預設：輸出為 JSON 時 true */
    requireParameters: z.boolean().optional(),
  })
  .strict();

export type OpenRouterOptions = z.infer<typeof openRouterOptionsSchema>;
