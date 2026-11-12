import { z } from "zod";
import type { OpenRouterOptions } from "../adapters/llm/openrouter";
import type { PolyStrataOptions } from "../adapters/llm/polystrata";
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
  | (ProfileBase & { provider: "polystrata"; options: PolyStrataOptions });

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
  "translate-title": "translate-title",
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
    provider === "polystrata"
      ? {
          ...base,
          id,
          provider,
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
    /** 設成 null 代表不送 reasoning 參數 */
    reasoning: z
      .union([z.null(), z.object({ effort: z.enum(["minimal", "low", "medium", "high", "xhigh"]) }).strict()])
      .optional(),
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
    "translate-title": stepOverrideSchema.optional(),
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

    if (profile.provider === "polystrata") {
      if (o.provider !== undefined) throw new Error("provider（供應商路由偏好）只適用於 openrouter");
      const options: PolyStrataOptions = { ...profile.options };
      if (o.maxTokens !== undefined) options.maxTokens = o.maxTokens;
      if (o.temperature !== undefined) options.temperature = o.temperature;
      if (o.reasoning === null) delete options.reasoningEffort;
      else if (o.reasoning !== undefined) {
        // PolyStrata 沒有 minimal 檔位，用最接近的 low
        options.reasoningEffort = o.reasoning.effort === "minimal" ? "low" : o.reasoning.effort;
      }
      return { ...profile, ...common, options };
    }

    const options: OpenRouterOptions = { ...profile.options };
    if (o.maxTokens !== undefined) options.maxTokens = o.maxTokens;
    if (o.temperature !== undefined) options.temperature = o.temperature;
    if (o.reasoning === null) delete options.reasoning;
    else if (o.reasoning !== undefined) options.reasoning = o.reasoning;
    if (o.provider !== undefined) options.provider = o.provider as OpenRouterOptions["provider"];

    return { ...profile, ...common, options };
  });
}
