import { LlmError, type LlmErrorKind } from "../../../ports/llm";

export const PROVIDER = "polystrata";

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

const BY_ERROR_TYPE: Record<string, LlmErrorKind> = {
  // 伺服器在驗證 JSON / schema 失敗時回 502（server.py 的 StructuredOutputError）
  structured_output_failed: "schema_validation",
  // 另一個請求佔著引擎、或模型正在載入：稍後再試
  model_busy: "server",
};

function kindFromStatus(status: number): LlmErrorKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 504) return "timeout";
  if (status === 409 || status === 429) return "rate_limit";
  if (status === 400 || status === 404 || status === 413 || status === 422) return "invalid_request";
  if (status >= 500) return "server";
  return "unknown";
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** 超過 context 的訊息格式未實測；用字樣判斷，只影響 kind（兩者都不重試）。 */
const CONTEXT_HINT = /context (length|window|size)|exceeds? .*context|too (long|many tokens)/i;

/** 把 PolyStrata 的錯誤轉成 LlmError。以 error.type 為主、HTTP 狀態碼為輔。 */
export function mapError(args: {
  status: number;
  error: RawError | undefined;
  retryAfterMs?: number;
  cause?: unknown;
}): LlmError {
  const { status, error } = args;
  const rawMessage = str(error?.message) ?? "未知的錯誤";
  const errorType = str(error?.type) ?? str(error?.code);

  let kind: LlmErrorKind = (errorType ? BY_ERROR_TYPE[errorType] : undefined) ?? kindFromStatus(status);
  if (kind === "invalid_request" && CONTEXT_HINT.test(rawMessage)) kind = "context_length";

  return new LlmError(`PolyStrata：${rawMessage}（${status}）`, kind, PROVIDER, {
    ...(args.retryAfterMs === undefined ? {} : { retryAfterMs: args.retryAfterMs }),
    status,
    cause: args.cause ?? error,
  });
}
