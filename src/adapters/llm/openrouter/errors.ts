import { LlmError, type LlmErrorKind } from "../../../ports/llm";

export const PROVIDER = "openrouter";

export interface RawError {
  code?: unknown;
  message?: unknown;
  metadata?: Record<string, unknown> | null;
}

/** Retry-After 可以是秒數或 HTTP 日期。 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

const BY_ERROR_TYPE: Record<string, LlmErrorKind> = {
  rate_limit_exceeded: "rate_limit",
  provider_overloaded: "server",
  provider_unavailable: "server",
  server: "server",
  server_error: "server",
  timeout: "timeout",
  authentication: "auth",
  permission_denied: "auth",
  payment_required: "quota",
  context_length_exceeded: "context_length",
  string_too_long: "context_length",
  token_limit_exceeded: "context_length",
  content_policy_violation: "content_filtered",
  image_content_policy_violation: "content_filtered",
  refusal: "content_filtered",
  invalid_request: "invalid_request",
  invalid_prompt: "invalid_request",
  max_tokens_exceeded: "invalid_request",
  not_found: "invalid_request",
  precondition_failed: "invalid_request",
  payload_too_large: "invalid_request",
  unprocessable: "invalid_request",
  invalid_image: "invalid_request",
  image_too_large: "invalid_request",
  image_too_small: "invalid_request",
  unsupported_image_format: "invalid_request",
  image_not_found: "invalid_request",
  image_download_failed: "invalid_request",
};

function kindFromStatus(status: number | undefined): LlmErrorKind {
  if (status === undefined) return "unknown";
  if (status === 401) return "auth";
  if (status === 402) return "quota";
  if (status === 403) return "auth";
  if (status === 408 || status === 504) return "timeout";
  if (status === 429) return "rate_limit";
  if (status === 400 || status === 404 || status === 413 || status === 422) return "invalid_request";
  if (status >= 500) return "server";
  return "unknown";
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * 把 OpenRouter 的錯誤轉成 LlmError（文檔 01 §13.6）。
 * 以 metadata.error_type 為主、HTTP 狀態碼為輔。
 * `status` 是 HTTP 狀態碼；200 回應內的錯誤可以用 error.code 當作狀態碼傳入。
 */
export function mapError(args: {
  status?: number;
  error: RawError | undefined;
  retryAfterMs?: number;
  cause?: unknown;
}): LlmError {
  const { status, error } = args;
  const metadata = error?.metadata ?? undefined;
  const errorType = str(metadata?.error_type);
  const limitSource = str(metadata?.limit_source);
  const hasModerationReasons = Array.isArray(metadata?.reasons);
  const rawMessage = str(error?.message) ?? "未知的錯誤";
  const message = `OpenRouter：${rawMessage}${status ? `（${status}）` : ""}`;

  let kind: LlmErrorKind =
    (errorType ? BY_ERROR_TYPE[errorType] : undefined) ?? kindFromStatus(status);

  // 403 的細分：預算封鎖、內容審查
  if (status === 403 || errorType === "permission_denied") {
    if (limitSource) kind = "quota";
    else if (hasModerationReasons) kind = "content_filtered";
  }

  let retryable: boolean | undefined;
  let retryAfterMs = args.retryAfterMs;

  if (kind === "quota") {
    // 只有「進行中預算暫時用完」且有 Retry-After 才值得等
    const waitable = limitSource === "openrouter_in_flight_budget" && retryAfterMs !== undefined;
    retryable = waitable;
    if (!waitable) retryAfterMs = undefined;
  }

  return new LlmError(message, kind, PROVIDER, {
    ...(retryable === undefined ? {} : { retryable }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(status === undefined ? {} : { status }),
    cause: args.cause ?? error,
  });
}
