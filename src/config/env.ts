import { z } from "zod";

const envSchema = z
  .object({
  /** 使用哪個供應商：openrouter（預設）、本機的 polystrata，或本機的 vllm */
  LLM_PROVIDER: z.enum(["openrouter", "polystrata", "vllm"]).default("openrouter"),
  /** OpenRouter 的 key。只從環境變數讀取，不寫進任何檔案或設定。LLM_PROVIDER=openrouter 時必填 */
  OPENROUTER_API_KEY: z.string().min(1).optional(),
  /** 所有流程使用的固定模型 slug（不可用 ~latest 別名）。LLM_PROVIDER=openrouter 時必填 */
  OPENROUTER_MODEL: z.string().min(1).optional(),
  OPENROUTER_BASE_URL: z.string().url().optional(),
  OPENROUTER_REFERER: z.string().optional(),
  OPENROUTER_TITLE: z.string().optional(),
  /** 本機 PolyStrata 的位址，預設 http://127.0.0.1:8080/v1 */
  POLYSTRATA_BASE_URL: z.string().url().optional(),
  /** 只有伺服器 config 設了 api_key 才需要 */
  POLYSTRATA_API_KEY: z.string().min(1).optional(),
  /** 伺服器上的模型名稱（config 的 model_name）。LLM_PROVIDER=polystrata 時必填 */
  POLYSTRATA_MODEL: z.string().min(1).optional(),
  /** vLLM 的位址，預設 http://127.0.0.1:8000/v1 */
  VLLM_BASE_URL: z.string().url().optional(),
  /** 只有 vllm serve 設了 --api-key（或 VLLM_API_KEY）才需要 */
  VLLM_API_KEY: z.string().min(1).optional(),
  /** vllm serve 的 --served-model-name。LLM_PROVIDER=vllm 時必填 */
  VLLM_MODEL: z.string().min(1).optional(),
  /** 開關思考的 chat_template_kwargs 欄位名稱；Qwen3 是 enable_thinking（預設），其他模型可能是 thinking */
  /** 設成 true 以串流請求 vLLM（前面有 Cloudflare 通道會切掉太久沒回應的請求時用） */
  VLLM_STREAM: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  VLLM_THINKING_KWARG: z.string().min(1).default("enable_thinking"),
  /** 每次呼叫的單次回應 token 上限（含 reasoning）。reasoning 為高檔位，額度要給足 */
  EXTRACT_MAX_TOKENS: z.coerce.number().int().positive().default(32768),
  /** 選填：每個步驟單獨設定的 JSON 檔（模型、參數、prompt 版本、逾時、重試），沒列的沿用預設 */
  PROFILES_FILE: z.string().min(1).optional(),
  /**
   * 選填：前文記憶服務（sidecar/server.py）的位址，例如 http://127.0.0.1:3320。
   * 有設定時，翻譯完每個小塊會檢查用詞是否跟前文一致；沒設定就不檢查。
   */
  WORD_MEMORY_URL: z.string().url().optional(),
  /**
   * 選填：verifier 服務（poly-strata/verifier/serve_verify.py）的位址，例如 http://127.0.0.1:3330。
   * 有設定時，詞表各步驟、視角、正文、標題每次都做 3 份再由它挑一份；用詞檢查與修改不用。沒設定就只做一份。
   */
  VERIFIER_URL: z.string().url().optional(),
  NOVELS_DIR: z.string().min(1).default("./data/novels"),
  PROMPTS_DIR: z.string().min(1).default("./prompts"),
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  /** 沒有認證機制，預設只綁本機 */
  HOST: z.string().min(1).default("127.0.0.1"),
  })
  .superRefine((env, ctx) => {
    const required =
      env.LLM_PROVIDER === "openrouter"
        ? (["OPENROUTER_API_KEY", "OPENROUTER_MODEL"] as const)
        : env.LLM_PROVIDER === "vllm"
          ? (["VLLM_MODEL"] as const)
          : (["POLYSTRATA_MODEL"] as const);
    for (const key of required) {
      if (!env[key]) ctx.addIssue({ code: "custom", path: [key], message: `LLM_PROVIDER=${env.LLM_PROVIDER} 時必填` });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** 解析環境變數；缺少或不合法時丟出列出所有問題的錯誤，讓啟動當下就失敗。 */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n  ");
    throw new Error(`環境變數設定有誤：\n  ${detail}`);
  }
  return result.data;
}
