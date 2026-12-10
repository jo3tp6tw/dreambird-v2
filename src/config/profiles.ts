import { z } from "zod";
import type { OpenRouterOptions } from "../adapters/llm/openrouter";
import type { PolyStrataOptions } from "../adapters/llm/polystrata";
import type { VllmOptions } from "../adapters/llm/vllm";
import type { RetryPolicy } from "../core/llm/middleware";

interface ProfileBase {
  id: string;
  model: string;
  /** 對應 prompts/<step>/<variant>.txt */
  promptVariant: string;
  timeoutMs: number;
  retry: RetryPolicy;
}

/** 以 provider 區分，options 型別安全（文檔 01 §7）。 */
export type ModelProfile =
  | (ProfileBase & { provider: "openrouter"; options: OpenRouterOptions })
  | (ProfileBase & { provider: "polystrata"; options: PolyStrataOptions })
  | (ProfileBase & { provider: "vllm"; options: VllmOptions; connection?: VllmProfileConnection });

/** 只適用於 vllm：這個步驟自己的連線，沒填的欄位沿用環境變數（VLLM_BASE_URL 等）。 */
export interface VllmProfileConnection {
  baseUrl?: string;
  apiKey?: string;
  thinkingKwarg?: string;
  /** 以串流請求（預設沿用 VLLM_STREAM） */
  stream?: boolean;
}

export type ProviderName = ModelProfile["provider"];

/** flow 設定：每個步驟對應到哪個 profile 與哪個 prompt 資料夾。步驟本身不寫死 profile。 */
export const FLOW_PROFILES = {
  "extract-names": "extract-names",
  "extract-terms": "extract-terms",
  classify: "classify-characters",
  merge: "merge-characters",
  gender: "judge-gender",
  "translate-names": "translate-names",
  "translate-terms": "translate-terms",
  pov: "pov",
  "translate-text": "translate-text",
  check: "check-consistency",
  revise: "revise-text",
  // 複查：挑出可能翻錯的段落、逐段對照原文修改
  pick: "pick-doubtful",
  fix: "fix-translation",
  "translate-title": "translate-title",
  // 多章模式的用詞檢查（文檔 05 §9.5）
  record: "record-renderings",
  decide: "decide-renderings",
  judge: "judge-rendering",
} as const;

export type FlowStep = keyof typeof FLOW_PROFILES;

export function buildProfiles(settings: {
  provider?: ProviderName;
  model: string;
  maxTokens: number;
}): ModelProfile[] {
  const provider = settings.provider ?? "openrouter";
  const base = {
    model: settings.model,
    promptVariant: "default",
    // reasoning 高檔位 + 大額度，單次呼叫可能跑好幾分鐘
    timeoutMs: 600_000,
    retry: { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 20_000 },
  };
  const make = (id: string): ModelProfile =>
    provider === "vllm"
      ? {
          ...base,
          id,
          provider,
          // 預設是給 Ornith-1.5／Qwen3.5 系列的建議值（模型頁：temperature 0.6、top_p 0.95、top_k 20），
          // 不用 temperature 0（貪婪解碼，Qwen3.5 系列會增加重複與迴圈）。
          // 不指定 thinking / reasoningEffort：沿用模型預設（Qwen3 預設開思考）。
          // 其他模型用步驟設定檔覆寫，例如 DeepSeek-V4.1-Flash：temperature 1.0、topK／presencePenalty 設 null
          options: { maxTokens: settings.maxTokens, temperature: 0.6, topP: 0.95, topK: 20, presencePenalty: 1.5 },
        }
      : provider === "polystrata"
      ? {
          ...base,
          id,
          provider,
          // 本機一次只跑一個請求，速度也慢，逾時給長一點（排隊的時間也算在內）
          timeoutMs: 1_800_000,
          // 基礎版：不帶任何快取參數
          options: { maxTokens: settings.maxTokens, temperature: 0, reasoningEffort: "high" },
        }
      : {
          ...base,
          id,
          provider,
          options: {
            maxTokens: settings.maxTokens,
            temperature: 0,
            reasoning: { effort: "high" },
            // 每次呼叫的 system prompt 都一樣，讓支援的模型走快取
            cacheControl: {},
          },
        };
  return Object.values(FLOW_PROFILES).map(make);
}

export function findProfile(profiles: readonly ModelProfile[], id: string): ModelProfile {
  const profile = profiles.find((p) => p.id === id);
  if (!profile) throw new Error(`找不到 profile: ${id}`);
  return profile;
}

// ---------- 每個步驟單獨設定 ----------

const stepOverrideSchema = z
  .object({
    model: z.string().min(1).optional(),
    promptVariant: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().optional(),
    retry: z
      .object({
        maxAttempts: z.number().int().min(1),
        baseDelayMs: z.number().int().min(0),
        maxDelayMs: z.number().int().min(0),
      })
      .strict()
      .optional(),
    maxTokens: z.number().int().positive().optional(),
    temperature: z.number().min(0).max(2).optional(),
    /** 設成 null 代表不送 reasoning 參數。"max" 與 1～100 的整數只適用於 vllm（DeepSeek-V4.1 的思考強度） */
    reasoning: z
      .union([
        z.null(),
        z
          .object({
            effort: z.union([
              z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]),
              z.number().int().min(1).max(100),
            ]),
          })
          .strict(),
      ])
      .optional(),
    /** 只適用於 vllm：true / false 以 chat_template_kwargs 開關思考 */
    thinking: z.boolean().optional(),
    /** 只適用於 vllm：取樣的 top_p / top_k / presence_penalty */
    topP: z.number().gt(0).max(1).optional(),
    /** 設成 null 代表不送（沿用伺服器預設，例如 DeepSeek-V4.1 不建議設 top_k） */
    topK: z.union([z.null(), z.number().int().positive()]).optional(),
    presencePenalty: z.union([z.null(), z.number().min(-2).max(2)]).optional(),
    /** 只適用於 vllm：這個步驟自己的伺服器連線（沒填就用環境變數的預設連線） */
    baseUrl: z.string().url().optional(),
    apiKey: z.string().min(1).optional(),
    thinkingKwarg: z.string().min(1).optional(),
    stream: z.boolean().optional(),
    /** 只適用於 vllm：思考 token 的硬上限 */
    thinkingTokenBudget: z.number().int().positive().optional(),
    /** 供應商路由偏好（OpenRouter 的 provider 選項） */
    provider: z.record(z.unknown()).optional(),
  })
  .strict();

/** 設定檔：只列出要覆寫的步驟與欄位，沒列的沿用預設。未知的步驟或欄位會被拒絕。 */
export const profileOverridesSchema = z
  .object({
    "extract-names": stepOverrideSchema.optional(),
    "extract-terms": stepOverrideSchema.optional(),
    classify: stepOverrideSchema.optional(),
    merge: stepOverrideSchema.optional(),
    gender: stepOverrideSchema.optional(),
    "translate-names": stepOverrideSchema.optional(),
    "translate-terms": stepOverrideSchema.optional(),
    pov: stepOverrideSchema.optional(),
    "translate-text": stepOverrideSchema.optional(),
    check: stepOverrideSchema.optional(),
    revise: stepOverrideSchema.optional(),
    pick: stepOverrideSchema.optional(),
    fix: stepOverrideSchema.optional(),
    "translate-title": stepOverrideSchema.optional(),
    record: stepOverrideSchema.optional(),
    decide: stepOverrideSchema.optional(),
    judge: stepOverrideSchema.optional(),
  })
  .strict();

export type ProfileOverrides = z.infer<typeof profileOverridesSchema>;

export function parseProfileOverrides(json: unknown): ProfileOverrides {
  const result = profileOverridesSchema.safeParse(json);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`).join("; ");
    throw new Error(`步驟設定檔格式有誤：${detail}`);
  }
  return result.data;
}

/** 把覆寫套到預設的 profile 上，回傳新的 profile 清單（不改動傳入的）。 */
export function applyOverrides(profiles: readonly ModelProfile[], overrides: ProfileOverrides): ModelProfile[] {
  return profiles.map((profile) => {
    const step = (Object.keys(FLOW_PROFILES) as FlowStep[]).find((s) => FLOW_PROFILES[s] === profile.id);
    const o = step ? overrides[step] : undefined;
    if (!o) return profile;

    const common = {
      ...(o.model !== undefined && { model: o.model }),
      ...(o.promptVariant !== undefined && { promptVariant: o.promptVariant }),
      ...(o.timeoutMs !== undefined && { timeoutMs: o.timeoutMs }),
      ...(o.retry !== undefined && { retry: o.retry }),
    };

    if (profile.provider === "vllm") {
      if (o.provider !== undefined) throw new Error("provider（供應商路由偏好）只適用於 openrouter");
      const options: VllmOptions = { ...profile.options };
      if (o.maxTokens !== undefined) options.maxTokens = o.maxTokens;
      if (o.temperature !== undefined) options.temperature = o.temperature;
      if (o.thinking !== undefined) options.thinking = o.thinking;
      if (o.topP !== undefined) options.topP = o.topP;
      if (o.topK === null) delete options.topK;
      else if (o.topK !== undefined) options.topK = o.topK;
      if (o.presencePenalty === null) delete options.presencePenalty;
      else if (o.presencePenalty !== undefined) options.presencePenalty = o.presencePenalty;
      if (o.thinkingTokenBudget !== undefined) options.thinkingTokenBudget = o.thinkingTokenBudget;
      if (o.reasoning === null) delete options.reasoningEffort;
      else if (o.reasoning !== undefined) {
        // vLLM 沒有 minimal / xhigh 檔位：minimal 用 low，xhigh 用 high；整數與 max 原樣送出
        const effort = o.reasoning.effort;
        options.reasoningEffort = effort === "minimal" ? "low" : effort === "xhigh" ? "high" : effort;
      }
      const connection: VllmProfileConnection = {
        ...profile.connection,
        ...(o.baseUrl !== undefined && { baseUrl: o.baseUrl }),
        ...(o.apiKey !== undefined && { apiKey: o.apiKey }),
        ...(o.thinkingKwarg !== undefined && { thinkingKwarg: o.thinkingKwarg }),
        ...(o.stream !== undefined && { stream: o.stream }),
      };
      return { ...profile, ...common, options, ...(Object.keys(connection).length > 0 && { connection }) };
    }

    if (o.baseUrl !== undefined || o.apiKey !== undefined || o.thinkingKwarg !== undefined || o.stream !== undefined) {
      throw new Error("baseUrl / apiKey / thinkingKwarg / stream 只適用於 vllm");
    }
    if (o.thinking !== undefined) throw new Error("thinking 只適用於 vllm");
    if (profile.provider !== "polystrata") {
      if (o.topP !== undefined || o.topK !== undefined || o.presencePenalty !== undefined) {
        throw new Error("topP / topK / presencePenalty 只適用於 vllm 與 polystrata");
      }
      if (o.thinkingTokenBudget !== undefined) throw new Error("thinkingTokenBudget 只適用於 vllm 與 polystrata");
    }
    if (o.reasoning && (typeof o.reasoning.effort === "number" || o.reasoning.effort === "max")) {
      throw new Error("reasoning.effort 的整數與 max 只適用於 vllm");
    }
    // 上面已經擋掉整數與 max，以下兩個供應商只會拿到共通的檔位
    const reasoning = o.reasoning as { effort: "minimal" | "low" | "medium" | "high" | "xhigh" } | null | undefined;

    if (profile.provider === "polystrata") {
      if (o.provider !== undefined) throw new Error("provider（供應商路由偏好）只適用於 openrouter");
      const options: PolyStrataOptions = { ...profile.options };
      if (o.maxTokens !== undefined) options.maxTokens = o.maxTokens;
      if (o.temperature !== undefined) options.temperature = o.temperature;
      if (o.topP !== undefined) options.topP = o.topP;
      if (o.topK === null) delete options.topK;
      else if (o.topK !== undefined) options.topK = o.topK;
      if (o.presencePenalty === null) delete options.presencePenalty;
      else if (o.presencePenalty !== undefined) options.presencePenalty = o.presencePenalty;
      if (o.thinkingTokenBudget !== undefined) options.thinkingTokenBudget = o.thinkingTokenBudget;
      if (reasoning === null) delete options.reasoningEffort;
      else if (reasoning !== undefined) {
        // PolyStrata 沒有 minimal 檔位，用最接近的 low
        options.reasoningEffort = reasoning.effort === "minimal" ? "low" : reasoning.effort;
      }
      return { ...profile, ...common, options };
    }

    const options: OpenRouterOptions = { ...profile.options };
    if (o.maxTokens !== undefined) options.maxTokens = o.maxTokens;
    if (o.temperature !== undefined) options.temperature = o.temperature;
    if (reasoning === null) delete options.reasoning;
    else if (reasoning !== undefined) options.reasoning = reasoning;
    if (o.provider !== undefined) options.provider = o.provider as OpenRouterOptions["provider"];

    return { ...profile, ...common, options };
  });
}
