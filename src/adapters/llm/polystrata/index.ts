import { randomInt } from "node:crypto";
import { Agent, fetch as undiciFetch } from "undici";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  type AdapterRequest,
  type FinishReason,
  type GenerateResult,
  type LlmAdapter,
  LlmError,
} from "../../../ports/llm";
import { PROVIDER, type RawError, mapError, parseRetryAfter } from "./errors";
import { type PolyStrataOptions, polyStrataOptionsSchema } from "./options";

export { polyStrataOptionsSchema, type PolyStrataOptions } from "./options";

/** 連線設定：供應商層級，由 composition root 傳入，adapter 不讀環境變數。 */
export interface PolyStrataConnection {
  /** 預設 http://127.0.0.1:8080/v1 */
  baseUrl?: string;
  /** 伺服器的 config 設了 api_key 才需要 */
  apiKey?: string;
  /** 測試用：取代預設的 fetch */
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8080/v1";

/**
 * 伺服器寫完整份答案才回應，可能超過 5 分鐘；Node 內建的 fetch 等 5 分鐘沒收到資料就會斷線，而且不能調。
 * 這裡取消那個限制，逾時只由 profile 的 timeoutMs 管（withTimeout 會中止請求）。
 */
function createPatientFetch(): typeof fetch {
  const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  return ((url: string, init: object) => undiciFetch(url, { ...init, dispatcher })) as unknown as typeof fetch;
}

const responseSchema = z
  .object({
    model: z.string().optional(),
    choices: z
      .array(
        z
          .object({
            finish_reason: z.string().nullable().optional(),
            message: z
              .object({
                content: z.string().nullable().optional(),
                reasoning_content: z.string().nullable().optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
    usage: z
      .object({
        prompt_tokens: z.number().optional(),
        completion_tokens: z.number().optional(),
        prompt_tokens_details: z
          .object({ cached_tokens: z.number().nullable().optional() })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

type PolyStrataResponse = z.infer<typeof responseSchema>;

function fail(message: string, kind: ConstructorParameters<typeof LlmError>[1], cause?: unknown): LlmError {
  return new LlmError(message, kind, PROVIDER, { cause });
}

function finishReason(raw: string | null | undefined): FinishReason {
  switch (raw) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "other";
  }
}

/** 模型有時會把 JSON 包在 ```json 圍欄裡。 */
function stripFence(text: string): string {
  const match = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/i.exec(text);
  return match ? (match[1] as string) : text;
}

function toJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  const json = zodToJsonSchema(schema, { $refStrategy: "none" }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = json;
  return rest;
}

/** 組出送給 PolyStrata 的請求本體（導出供測試）。基礎版：不帶任何快取欄位。 */
export function buildRequestBody(req: AdapterRequest<PolyStrataOptions>): Record<string, unknown> {
  const { options } = req;
  const messages = [
    ...(req.system ? [{ role: "system", content: req.system }] : []),
    ...req.messages.map((m) => ({ role: m.role, content: m.content })),
  ];

  return {
    model: req.model,
    messages,
    max_tokens: options.maxTokens,
    stream: false,
    ...(options.temperature !== undefined && { temperature: options.temperature }),
    ...(options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
    ...(options.topP !== undefined && { top_p: options.topP }),
    ...(options.topK !== undefined && { top_k: options.topK }),
    ...(options.presencePenalty !== undefined && { presence_penalty: options.presencePenalty }),
    ...(options.thinkingTokenBudget !== undefined && { reasoning_budget_tokens: options.thinkingTokenBudget }),
    ...(req.output?.type === "json" && {
      response_format: {
        type: "json_schema",
        json_schema: { name: "output", strict: true, schema: toJsonSchema(req.output.schema) },
      },
    }),
  };
}

export function createPolyStrataAdapter(connection: PolyStrataConnection = {}): LlmAdapter<PolyStrataOptions> {
  const baseUrl = (connection.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = connection.fetch ?? createPatientFetch();

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(connection.apiKey && { Authorization: `Bearer ${connection.apiKey}` }),
  };

  return {
    provider: PROVIDER,

    parseOptions: (raw) => polyStrataOptionsSchema.parse(raw),

    async generate(req): Promise<GenerateResult> {
      if (req.signal?.aborted) throw fail("請求已被取消", "aborted");

      const startedAt = Date.now();
      // 伺服器沒收到 seed 時用固定的 0：取樣時每次帶不同的 seed，同一個提示重問或翻多份才會有不同的答案
      const sampled = req.options.temperature !== 0;
      const body = { ...buildRequestBody(req), ...(sampled && { seed: randomInt(1, 2 ** 31) }) };

      let response: Response;
      try {
        response = await doFetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          ...(req.signal && { signal: req.signal }),
        });
      } catch (error) {
        if (req.signal?.aborted) throw fail("請求已被取消", "aborted", error);
        throw fail(
          `連不上 PolyStrata（${baseUrl}），伺服器啟動了嗎？${error instanceof Error ? error.message : String(error)}`,
          "network",
          error,
        );
      }

      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));

      let rawText: string;
      try {
        rawText = await response.text();
      } catch (error) {
        if (req.signal?.aborted) throw fail("請求已被取消", "aborted", error);
        throw fail("讀取回應時中斷", "network", error);
      }

      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch {
        json = undefined;
      }

      if (!response.ok) {
        const errorField = (json as { error?: RawError } | undefined)?.error;
        throw mapError({
          status: response.status,
          error: errorField ?? { message: rawText.slice(0, 200) || response.statusText },
          ...(retryAfterMs !== undefined && { retryAfterMs }),
        });
      }

      const parsed = responseSchema.safeParse(json);
      if (!parsed.success) throw fail("PolyStrata 回應的格式無法辨識", "server", parsed.error);
      return toResult(parsed.data, req, startedAt);
    },
  };
}

function toResult(
  data: PolyStrataResponse,
  req: AdapterRequest<PolyStrataOptions>,
  startedAt: number,
): GenerateResult {
  const choice = data.choices?.[0];
  if (!choice) throw fail("PolyStrata 回應沒有 choices", "server");

  const text = choice.message?.content ?? "";
  const cached = data.usage?.prompt_tokens_details?.cached_tokens;
  const reasoning = choice.message?.reasoning_content;
  const result: GenerateResult = {
    text,
    ...(reasoning && { reasoning }),
    usage: {
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
      ...(typeof cached === "number" && { cachedInputTokens: cached }),
    },
    finishReason: finishReason(choice.finish_reason),
    model: data.model ?? req.model,
    latencyMs: Date.now() - startedAt,
  };

  if (req.output?.type !== "json") return result;

  const truncated = result.finishReason === "length";
  const hint = truncated ? "（輸出被長度上限截斷，可能是 maxTokens 不足或 reasoning 用掉了額度）" : "";

  let value: unknown;
  try {
    value = JSON.parse(stripFence(text));
  } catch (error) {
    throw fail(`回應不是合法的 JSON${hint}`, "schema_validation", error);
  }
  const validated = req.output.schema.safeParse(value);
  if (!validated.success) {
    throw fail(`回應不符合 schema：${validated.error.message}${hint}`, "schema_validation", validated.error);
  }
  return { ...result, object: validated.data };
}
