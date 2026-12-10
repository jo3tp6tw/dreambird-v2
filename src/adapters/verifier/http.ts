import { z } from "zod";
import { type SelectArgs, type Selection, type Verifier, VerifierError } from "../../ports/verifier";

// 驗證者的 HTTP 實作：呼叫 poly-strata/verifier/serve_verify.py（LLM-as-a-Verifier，用本機模型）。
// 服務會先回 200，比較期間持續送空白避免斷線，最後才送 JSON；中途失敗時 JSON 是 { error }。

export interface HttpVerifierOptions {
  baseUrl: string;
  /** 一次挑選（好幾次比較）的逾時，預設 1 小時 */
  timeoutMs?: number;
  /** 測試用：取代全域 fetch */
  fetch?: typeof fetch;
}

const responseSchema = z.object({ index: z.number().int().min(0), scores: z.array(z.number()) });

export function createHttpVerifier(options: HttpVerifierOptions): Verifier {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 3_600_000;

  return {
    async select({ signal, ...body }: SelectArgs): Promise<Selection> {
      const timeout = AbortSignal.timeout(timeoutMs);
      let status: number;
      let text: string;
      try {
        const response = await doFetch(`${base}/select`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        status = response.status;
        text = await response.text();
      } catch (error) {
        if (signal?.aborted) throw new VerifierError("請求已被取消", "aborted", { cause: error });
        const reason = timeout.aborted ? `超過 ${timeoutMs} ms 沒有結果` : error instanceof Error ? error.message : String(error);
        throw new VerifierError(`verifier 服務連不上或中斷（${base}）：${reason}`, "unavailable", { cause: error });
      }
      if (status !== 200) throw new VerifierError(`verifier 服務回應 ${status}：${text.slice(0, 300)}`, "failed");

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch (error) {
        throw new VerifierError("verifier 服務的回應不是 JSON", "invalid-response", { cause: error });
      }
      const failure = (json as { error?: unknown } | null)?.error;
      if (failure !== undefined) throw new VerifierError(`verifier 挑選失敗：${String(failure)}`, "failed");

      const parsed = responseSchema.safeParse(json);
      const count = body.candidates.length;
      if (!parsed.success || parsed.data.index >= count || parsed.data.scores.length !== count) {
        throw new VerifierError("verifier 服務的回應格式不對", "invalid-response");
      }
      return parsed.data;
    },
  };
}
