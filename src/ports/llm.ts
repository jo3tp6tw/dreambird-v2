import type { ZodType } from "zod";

// ---------- 共用型別 ----------

export type Role = "user" | "assistant";

export interface Message {
  role: Role;
  content: string;
}

export type OutputSpec = { type: "text" } | { type: "json"; schema: ZodType<unknown> };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** 供應商不支援則省略，不要填 0 */
  cachedInputTokens?: number;
}

export type FinishReason = "stop" | "length" | "content_filter" | "other";

export interface GenerateResult {
  text: string;
  /** output.type === "json" 時，已通過 schema 驗證 */
  object?: unknown;
  usage: Usage;
  /** 模型的思考過程；供應商有回傳才有，僅供紀錄，不參與流程 */
  reasoning?: string;
  finishReason: FinishReason;
  /** 實際使用的模型名稱 */
  model: string;
  latencyMs: number;
}

// ---------- 步驟看到的：LlmModel ----------

/** 步驟只傳「語意內容」。模型與所有調校參數已由 profile 綁定。 */
export interface LlmInput {
  system?: string;
  messages: Message[];
  /** 預設 text */
  output?: OutputSpec;
  signal?: AbortSignal;
  /** 僅供日誌與追蹤，不影響請求內容 */
  meta?: {
    traceId?: string;
    step?: string;
    /** 呼叫的情境（哪本小說、哪一章、哪個階段…），給紀錄用 */
    context?: Record<string, string | number>;
  };
}

export interface LlmModel {
  readonly profileId: string;
  generate(input: LlmInput): Promise<GenerateResult>;
}

// ---------- adapter 實作的：LlmAdapter ----------

/** adapter 收到「語意內容 + profile 的 model 與 options」。 */
export interface AdapterRequest<Options> extends LlmInput {
  model: string;
  options: Options;
}

export interface LlmAdapter<Options = unknown> {
  readonly provider: string;
  /** 驗證並轉換 profile 中的原始 options，啟動時呼叫，失敗即中止啟動。 */
  parseOptions(raw: unknown): Options;
  generate(req: AdapterRequest<Options>): Promise<GenerateResult>;
}

// ---------- 錯誤 ----------

export type LlmErrorKind =
  | "rate_limit"
  | "timeout"
  | "network"
  | "server"
  | "auth"
  | "quota"
  | "invalid_request"
  | "context_length"
  | "content_filtered"
  | "schema_validation"
  | "aborted"
  | "unknown";

/** 預設可重試的種類（文檔 01 §5）。 */
const RETRYABLE_BY_DEFAULT: ReadonlySet<LlmErrorKind> = new Set([
  "rate_limit",
  "timeout",
  "network",
  "server",
  "schema_validation",
]);

export interface LlmErrorOptions {
  retryable?: boolean;
  retryAfterMs?: number;
  status?: number;
  cause?: unknown;
}

export class LlmError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly status?: number;

  constructor(
    message: string,
    readonly kind: LlmErrorKind,
    readonly provider: string,
    opts: LlmErrorOptions = {},
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "LlmError";
    this.retryable = opts.retryable ?? RETRYABLE_BY_DEFAULT.has(kind);
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs;
    if (opts.status !== undefined) this.status = opts.status;
  }
}
