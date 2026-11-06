import { type GenerateResult, type LlmInput, LlmError, type LlmModel } from "../../ports/llm";

export type Middleware = (next: LlmModel) => LlmModel;

const SOURCE = "middleware";

function abortedError(cause?: unknown): LlmError {
  return new LlmError("請求已被取消", "aborted", SOURCE, { cause });
}

// ---------- timeout ----------

/**
 * 超過時間就中止請求並丟 `timeout`（可重試）。
 * 呼叫端自己的 signal 觸發時丟 `aborted`（不重試）。
 * 即使 adapter 不理會 signal，也會在時間到時結束等待。
 */
export function withTimeout(timeoutMs: number): Middleware {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs 必須是正數");
  }

  return (next) => ({
    profileId: next.profileId,
    generate(input: LlmInput): Promise<GenerateResult> {
      const controller = new AbortController();
      const outer = input.signal;
      if (outer?.aborted) return Promise.reject(abortedError());

      return new Promise<GenerateResult>((resolve, reject) => {
        let finished = false;
        const finish = (fn: () => void) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          outer?.removeEventListener("abort", onOuterAbort);
          fn();
        };

        const timer = setTimeout(() => {
          controller.abort();
          finish(() =>
            reject(new LlmError(`超過 ${timeoutMs} ms 沒有回應`, "timeout", SOURCE)),
          );
        }, timeoutMs);

        const onOuterAbort = () => {
          controller.abort();
          finish(() => reject(abortedError()));
        };
        outer?.addEventListener("abort", onOuterAbort, { once: true });

        next.generate({ ...input, signal: controller.signal }).then(
          (result) => finish(() => resolve(result)),
          (error) => finish(() => reject(error)),
        );
      });
    },
  });
}

// ---------- retry ----------

export interface RetryPolicy {
  /** 含第一次，所以 1 代表不重試 */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface RetryDeps {
  /** 測試用：取代真的等待 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 測試用：回傳 [0,1) */
  random?: () => number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 計算第 n 次失敗後的等待時間（n 從 1 開始）：指數退避加抖動，但尊重供應商給的 retryAfterMs。 */
export function backoffDelay(
  failures: number,
  policy: RetryPolicy,
  retryAfterMs: number | undefined,
  random: () => number,
): number {
  if (retryAfterMs !== undefined) return Math.max(0, retryAfterMs);
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (failures - 1));
  // 「完全抖動」：在 [exponential/2, exponential] 之間取值，避免大家同時重試
  return Math.round(exponential / 2 + (exponential / 2) * random());
}

/** 只對可重試的 LlmError 重試；其他錯誤原樣丟出。 */
export function withRetry(policy: RetryPolicy, deps: RetryDeps = {}): Middleware {
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new RangeError("maxAttempts 必須是 1 以上的整數");
  }
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;

  return (next) => ({
    profileId: next.profileId,
    async generate(input: LlmInput): Promise<GenerateResult> {
      for (let attempt = 1; ; attempt++) {
        try {
          return await next.generate(input);
        } catch (error) {
          const retryable = error instanceof LlmError && error.retryable;
          if (!retryable || attempt >= policy.maxAttempts) throw error;
          const wait = backoffDelay(attempt, policy, error.retryAfterMs, random);
          await sleep(wait, input.signal);
        }
      }
    },
  });
}

// ---------- compose ----------

/** 由外到內套用：compose(a, b)(model) 等於 a(b(model))。 */
export function compose(...middlewares: Middleware[]): Middleware {
  return (model) => middlewares.reduceRight((acc, mw) => mw(acc), model);
}
