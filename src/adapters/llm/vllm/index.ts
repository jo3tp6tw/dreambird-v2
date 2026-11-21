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
import { type VllmOptions, vllmOptionsSchema } from "./options";

export { vllmOptionsSchema, type VllmOptions } from "./options";

/** 連線設定：供應商層級，由 composition root 傳入，adapter 不讀環境變數。 */
export interface VllmConnection {
  /** 預設 http://127.0.0.1:8000/v1 */
  baseUrl?: string;
  /** 伺服器用 --api-key 或 VLLM_API_KEY 啟動才需要 */
  apiKey?: string;
  /** 開關思考的 chat_template_kwargs 欄位名稱。Qwen3 是 enable_thinking（預設）；其他模型可能是 thinking */
  thinkingKwarg?: string;
  /**
   * 以串流（SSE）請求，收完再組成一次回應。前面有 Cloudflare 之類會在一段時間沒有回應位元組時切線（524）的代理時使用：
   * 串流會持續有資料（含 keep-alive），不會被切。預設 false
   */
  stream?: boolean;
  /** 測試用：取代全域 fetch */
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:8000/v1";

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
                // vLLM 新版叫 reasoning，舊版叫 reasoning_content；兩個都接
                reasoning: z.string().nullable().optional(),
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

type VllmResponse = z.infer<typeof responseSchema>;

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

const DEFAULT_THINKING_KWARG = "enable_thinking";

/** 組出送給 vLLM 的請求本體（導出供測試）。 */
export function buildRequestBody(
  req: AdapterRequest<VllmOptions>,
  thinkingKwarg: string = DEFAULT_THINKING_KWARG,
  stream = false,
): Record<string, unknown> {
  const { options } = req;
  // chat template 參數：思考開關（欄位名稱依模型），以及整數的思考強度
  const templateKwargs: Record<string, unknown> = {
    ...(options.thinking !== undefined && thinkingKwarg && { [thinkingKwarg]: options.thinking }),
    ...(typeof options.reasoningEffort === "number" && { reasoning_effort: options.reasoningEffort }),
  };
  const messages = [
    ...(req.system ? [{ role: "system", content: req.system }] : []),
    ...req.messages.map((m) => ({ role: m.role, content: m.content })),
  ];

  return {
    model: req.model,
    messages,
    max_tokens: options.maxTokens,
    stream,
    ...(stream && { stream_options: { include_usage: true } }),
    ...(options.temperature !== undefined && { temperature: options.temperature }),
    ...(typeof options.reasoningEffort === "string" && { reasoning_effort: options.reasoningEffort }),
    ...(Object.keys(templateKwargs).length > 0 && { chat_template_kwargs: templateKwargs }),
    ...(options.topP !== undefined && { top_p: options.topP }),
    ...(options.topK !== undefined && { top_k: options.topK }),
    ...(options.presencePenalty !== undefined && { presence_penalty: options.presencePenalty }),
    ...(options.thinkingTokenBudget !== undefined && { thinking_token_budget: options.thinkingTokenBudget }),
    ...(req.output?.type === "json" && {
      response_format: {
        type: "json_schema",
        json_schema: { name: "output", strict: true, schema: toJsonSchema(req.output.schema) },
      },
    }),
  };
}

/**
 * 讀完 SSE 串流，組回跟非串流一樣的回應形狀（content / reasoning 串接、最後一個 finish_reason 與 usage）。
 * 伺服器可能夾 ": keep-alive" 註解行，直接略過。
 */
export async function readStream(body: ReadableStream<Uint8Array>): Promise<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  let model: string | undefined;
  let content = "";
  let reasoning = "";
  let finish: string | null = null;
  let usage: unknown;

  const handle = (line: string): void => {
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let chunk: any;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk?.error) {
      throw fail(`vLLM 串流中回報錯誤：${String(chunk.error?.message ?? JSON.stringify(chunk.error)).slice(0, 200)}`, "server");
    }
    if (typeof chunk?.model === "string") model = chunk.model;
    if (chunk?.usage) usage = chunk.usage;
    const choice = chunk?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? {};
    if (typeof delta.content === "string") content += delta.content;
    const r = delta.reasoning ?? delta.reasoning_content;
    if (typeof r === "string") reasoning += r;
    if (choice.finish_reason) finish = choice.finish_reason;
  };

  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      handle(buffer.slice(0, nl).replace(/\r$/, ""));
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer) handle(buffer.replace(/\r$/, ""));

  return {
    ...(model && { model }),
    choices: [{ finish_reason: finish, message: { content, ...(reasoning && { reasoning }) } }],
    ...(usage ? { usage } : {}),
  };
}

export function createVllmAdapter(connection: VllmConnection = {}): LlmAdapter<VllmOptions> {
  const baseUrl = (connection.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = connection.fetch ?? fetch;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(connection.apiKey && { Authorization: `Bearer ${connection.apiKey}` }),
  };

  return {
    provider: PROVIDER,

    parseOptions: (raw) => vllmOptionsSchema.parse(raw),

    async generate(req): Promise<GenerateResult> {
      if (req.signal?.aborted) throw fail("請求已被取消", "aborted");

      const startedAt = Date.now();
      const streaming = connection.stream === true;
      const body = buildRequestBody(req, connection.thinkingKwarg, streaming);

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
          `連不上 vLLM（${baseUrl}），伺服器啟動了嗎？${error instanceof Error ? error.message : String(error)}`,
          "network",
          error,
        );
      }

      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));

      if (streaming && response.ok && response.body) {
        let assembled: unknown;
        try {
          assembled = await readStream(response.body);
        } catch (error) {
          if (error instanceof LlmError) throw error;
          if (req.signal?.aborted) throw fail("請求已被取消", "aborted", error);
          throw fail("讀取串流時中斷", "network", error);
        }
        const parsedStream = responseSchema.safeParse(assembled);
        if (!parsedStream.success) throw fail("vLLM 串流回應的格式無法辨識", "server", parsedStream.error);
        return toResult(parsedStream.data, req, startedAt);
      }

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
      if (!parsed.success) throw fail("vLLM 回應的格式無法辨識", "server", parsed.error);
      return toResult(parsed.data, req, startedAt);
    },
  };
}

function toResult(
  data: VllmResponse,
  req: AdapterRequest<VllmOptions>,
  startedAt: number,
): GenerateResult {
  const choice = data.choices?.[0];
  if (!choice) throw fail("vLLM 回應沒有 choices", "server");

  const text = choice.message?.content ?? "";
  const cached = data.usage?.prompt_tokens_details?.cached_tokens;
  const reasoning = choice.message?.reasoning || choice.message?.reasoning_content;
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
