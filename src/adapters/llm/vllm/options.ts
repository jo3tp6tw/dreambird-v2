import { z } from "zod";

/**
 * profile 的 options（vLLM 的 OpenAI 相容 /v1/chat/completions）。
 * 思考的開關是模型的 chat template 參數，不是 reasoning_effort：Qwen3 用 enable_thinking，
 * 換模型時欄位名稱可能不同（見 VllmConnection.thinkingKwarg）。
 */
export const vllmOptionsSchema = z
  .object({
    /** 單次回應的 token 上限（含 reasoning） */
    maxTokens: z.number().int().positive(),
    temperature: z.number().min(0).max(2).optional(),
    /**
     * 取樣參數依模型而定：
     * - Ornith-1.5 / Qwen3.5 系列：temperature 0.6、topP 0.95、topK 20、presencePenalty 1.5；不要用 temperature 0
     * - DeepSeek-V4.1-Flash：temperature 1.0、topP 0.95，不設 topK、presencePenalty（模型 README）
     */
    topP: z.number().gt(0).max(1).optional(),
    topK: z.number().int().positive().optional(),
    /** 抑制重複（-2 到 2）；Qwen3.5 系列思考模式一般任務建議 1.5，精確任務（如寫程式）建議 0 */
    presencePenalty: z.number().min(-2).max(2).optional(),
    /**
     * 思考強度；不填就不送。
     * - 字串：送上層的 reasoning_effort。vLLM 會把它傳進 chat template（DeepSeek-V4.1 的模板：low 50、medium 62、high 75、max 100），
     *   並用它開關思考（none＝關）。Qwen3 的模板不認得強度，只會開關思考。
     * - 1～100 的整數：以 chat_template_kwargs.reasoning_effort 送出（vLLM 上層的欄位只收字串）。
     *   只有模板認得這個參數的模型（DeepSeek-V4.1）有效，其他模型的模板會忽略。
     */
    reasoningEffort: z
      .union([z.enum(["none", "low", "medium", "high", "max"]), z.number().int().min(1).max(100)])
      .optional(),
    /** true / false 會以 chat_template_kwargs 送出；不填就沿用模型預設 */
    thinking: z.boolean().optional(),
    /**
     * 思考 token 的硬上限，到了就強制結束思考並輸出答案；不填就不限制。
     * 需要伺服器開 --reasoning-parser（Qwen3 於 vLLM 0.30.1 實測有效）。要小於 maxTokens
     */
    thinkingTokenBudget: z.number().int().positive().optional(),
  })
  .strict();

export type VllmOptions = z.infer<typeof vllmOptionsSchema>;
