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
import { type OpenRouterOptions, openRouterOptionsSchema } from "./options";

export { openRouterOptionsSchema, type OpenRouterOptions } from "./options";

/** 連線設定：供應商層級，由 composition root 傳入，adapter 不讀環境變數。 */
export interface OpenRouterConnection {
  apiKey: string;
  /** 預設 https://openrouter.ai/api/v1 */
  baseUrl?: string;
  /** HTTP-Referer，選填，用於 OpenRouter 的排行歸因 */
  referer?: string;
  /** X-OpenRouter-Title，選填 */
  title?: string;
  /** 測試用：取代全域 fetch */
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

const rawErrorSchema = z
  .object({
    code: z.unknown().optional(),
    message: z.unknown().optional(),
    metadata: z.record(z.unknown()).nullable().optional(),
  })
  .passthrough();

const responseSchema = z
  .object({
    model: z.string().optional(),
    error: rawErrorSchema.optional(),
    choices: z
      .array(
        z
          .object({
            finish_reason: z.string().nullable().optional(),
            message: z
              .object({
                content: z.string().nullable().optional(),
                /** 模型的思考過程（有開 reasoning 且供應商有回傳才有） */
                reasoning: z.string().nullable().optional(),
                /** 結構化的思考內容；有的模型只給摘要或加密內容 */
                reasoning_details: z
                  .array(
                    z
                      .object({ type: z.string().optional(), text: z.string().nullable().optional(), summary: z.string().nullable().optional() })
                      .passthrough(),
                  )
                  .nullable()
                  .optional(),
              })
              .passthrough()
              .optional(),
            error: rawErrorSchema.optional(),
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

type OpenRouterResponse = z.infer<typeof responseSchema>;

function fail(message: string, kind: ConstructorParameters<typeof LlmError>[1], cause?: unknown): LlmError {
  return new LlmError(message, kind, PROVIDER, { cause });
}

function statusFromCode(code: unknown): number | undefined {
  return typeof code === "number" && Number.isInteger(code) ? code : undefined;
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

/** 組出送給 OpenRouter 的請求本體（導出供測試）。 */
export function buildRequestBody(req: AdapterRequest<OpenRouterOptions>): Record<string, unknown> {
  const { options } = req;
  const wantsJson = req.output?.type === "json";

  const messages = [
    ...(req.system ? [{ role: "system", content: req.system }] : []),
    ...req.messages.map((m) => ({ role: m.role, content: m.content })),
  ];

  const p = options.provider;
  const requireParameters = options.requireParameters ?? wantsJson;
  const provider: Record<string, unknown> = {
    ...(p?.order && { order: p.order }),
    ...(p?.only && { only: p.only }),
    ...(p?.ignore && { ignore: p.ignore }),
    ...(p?.allowFallbacks !== undefined && { allow_fallbacks: p.allowFallbacks }),
    ...(p?.dataCollection && { data_collection: p.dataCollection }),
    ...(p?.zdr !== undefined && { zdr: p.zdr }),
    ...(p?.sort && { sort: p.sort }),
    ...(requireParameters && { require_parameters: true }),
  };

  const reasoning = options.reasoning
    ? options.reasoning.effort !== undefined
      ? { effort: options.reasoning.effort }
      : { max_tokens: options.reasoning.maxTokens }
    : undefined;

  return {
    model: req.model,
    messages,
    max_tokens: options.maxTokens,
    ...(options.temperature !== undefined && { temperature: options.temperature }),
    ...(reasoning && { reasoning }),
    ...(options.cacheControl && {
      cache_control: {
        type: "ephemeral",
        ...(options.cacheControl.ttl === "1h" && { ttl: "1h" }),
      },
    }),
    ...(options.sessionId && { session_id: options.sessionId }),
    ...(Object.keys(provider).length > 0 && { provider }),
    ...(wantsJson &&
      req.output?.type === "json" && {
        response_format: {
          type: "json_schema",
          json_schema: { name: "output", strict: true, schema: toJsonSchema(req.output.schema) },
        },
      }),
  };
}

export function createOpenRouterAdapter(connection: OpenRouterConnection): LlmAdapter<OpenRouterOptions> {
  if (!connection.apiKey) throw new Error("OpenRouter 的 apiKey 不可為空");
  const baseUrl = (connection.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = connection.fetch ?? fetch;

  const headers: Record<string, string> = {
    Authorization: `Bearer ${connection.apiKey}`,
    "Content-Type": "application/json",
    ...(connection.referer && { "HTTP-Referer": connection.referer }),
    ...(connection.title && { "X-OpenRouter-Title": connection.title }),
  };

  return {
    provider: PROVIDER,

    parseOptions: (raw) => openRouterOptionsSchema.parse(raw),

    async generate(req): Promise<GenerateResult> {
      if (!req.model || req.model.startsWith("~")) {
        // 翻譯一整本書的過程中，模型不能被悄悄換掉
        throw fail(`model 必須是固定的 slug，不可使用 "~" 開頭的最新別名：${req.model}`, "invalid_request");
      }
      if (req.signal?.aborted) throw fail("請求已被取消", "aborted");

      const startedAt = Date.now();
      const body = buildRequestBody(req);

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
        throw fail(`網路錯誤：${error instanceof Error ? error.message : String(error)}`, "network", error);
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
          retryAfterMs,
        });
      }

      const parsed = responseSchema.safeParse(json);
      if (!parsed.success) {
        throw fail("OpenRouter 回應的格式無法辨識", "server", parsed.error);
      }
      return toResult(parsed.data, req, startedAt, retryAfterMs);
    },
  };
}

function toResult(
  data: OpenRouterResponse,
  req: AdapterRequest<OpenRouterOptions>,
  startedAt: number,
  retryAfterMs: number | undefined,
): GenerateResult {
  // 200 也可能是錯誤：整份回應只有 error，或 choice 帶 error
  if (data.error) {
    throw mapError({ status: statusFromCode(data.error.code), error: data.error, retryAfterMs });
  }
  const choice = data.choices?.[0];
  if (!choice) throw fail("OpenRouter 回應沒有 choices", "server");

  if (choice.finish_reason === "error" || choice.error) {
    throw mapError({
      status: statusFromCode(choice.error?.code),
      error: choice.error ?? { message: "生成過程中發生錯誤" },
      retryAfterMs,
    });
  }

  const text = choice.message?.content ?? "";
  const cached = data.usage?.prompt_tokens_details?.cached_tokens;
  const details = (choice.message?.reasoning_details ?? [])
    .map((d) => d.text ?? d.summary ?? "")
    .filter((t) => t !== "")
    .join("\n");
  const reasoning = choice.message?.reasoning || details;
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
