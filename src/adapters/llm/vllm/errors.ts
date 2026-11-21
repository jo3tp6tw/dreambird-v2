import { LlmError, type LlmErrorKind } from "../../../ports/llm";

export const PROVIDER = "vllm";

export interface RawError {
  code?: unknown;
  message?: unknown;
  type?: unknown;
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

function kindFromStatus(status: number): LlmErrorKind {
  if (status === 401 || status === 403) return "auth";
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
 * vLLM 超過 context 時回 HTTP 400，error.type="BadRequestError"，
 * message 含 "maximum context length"（0.30.1 實測；官方文件沒寫）。用字樣判斷，只影響 kind。
 */
const CONTEXT_HINT = /context (length|window|size)|exceeds? .*context|too (long|many tokens)/i;

export function mapError(args: {
  status: number;
  error: RawError | undefined;
  retryAfterMs?: number;
  cause?: unknown;
}): LlmError {
  const { status, error } = args;
  const rawMessage = str(error?.message) ?? "未知的錯誤";

  let kind = kindFromStatus(status);
  if (kind === "invalid_request" && CONTEXT_HINT.test(rawMessage)) kind = "context_length";

  return new LlmError(`vLLM：${rawMessage}（${status}）`, kind, PROVIDER, {
    ...(args.retryAfterMs === undefined ? {} : { retryAfterMs: args.retryAfterMs }),
    status,
    cause: args.cause ?? error,
  });
}
