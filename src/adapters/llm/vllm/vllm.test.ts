import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bindModel } from "../../../core/llm/bind";
import { LlmError, type LlmInput } from "../../../ports/llm";
import { mapError, parseRetryAfter } from "./errors";
import { buildRequestBody, createVllmAdapter, vllmOptionsSchema } from "./index";

const input: LlmInput = { system: "你是助手", messages: [{ role: "user", content: "hi" }] };
const baseOptions = { maxTokens: 1000 };

interface Captured {
  url: string;
  init: RequestInit;
  body: Record<string, any>;
}

function fakeFetch(
  reply: { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | Error,
  captured: Captured[] = [],
): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    captured.push({ url, init, body: JSON.parse(init.body as string) });
    if (reply instanceof Error) throw reply;
    const text = reply.text ?? JSON.stringify(reply.body ?? {});
    return new Response(text, { status: reply.status ?? 200, headers: reply.headers });
  }) as typeof fetch;
}

function ok(message: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    model: "ornith",
    choices: [{ finish_reason: "stop", message: { role: "assistant", ...message } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: null },
    ...extra,
  };
}

function modelWith(fetchImpl: typeof fetch, options: unknown = baseOptions, connection: object = {}) {
  const adapter = createVllmAdapter({ fetch: fetchImpl, ...connection });
  return bindModel(adapter, { id: "v", model: "ornith", options });
}

async function errorOf(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LlmError);
    return error as LlmError;
  }
  throw new Error("應該要丟錯");
}

describe("parseOptions", () => {
  it("接受合法設定、拒絕不合法的設定", () => {
    expect(vllmOptionsSchema.parse({ maxTokens: 4096, temperature: 0, reasoningEffort: "low", thinking: false })).toBeTruthy();
    expect(() => vllmOptionsSchema.parse({})).toThrow();
    expect(() => vllmOptionsSchema.parse({ maxTokens: 1, reasoningEffort: "xhigh" })).toThrow();
    expect(() => vllmOptionsSchema.parse({ maxTokens: 1, strataPrefix: {} })).toThrow();
  });
});

describe("請求", () => {
  it("送到 baseUrl 的 /chat/completions，沒有 apiKey 就不帶 Authorization，預設不送思考欄位", async () => {
    const captured: Captured[] = [];
    await modelWith(fakeFetch({ body: ok({ content: "你好" }) }, captured), { maxTokens: 500, temperature: 0 }, {
      baseUrl: "http://h:9/v1/",
    }).generate(input);
    const [call] = captured;
    expect(call?.url).toBe("http://h:9/v1/chat/completions");
    expect((call?.init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(call?.body).toEqual({
      model: "ornith",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "hi" },
      ],
      max_tokens: 500,
      stream: false,
      temperature: 0,
    });
  });

  it("有 apiKey 時帶 Bearer", async () => {
    const captured: Captured[] = [];
    await modelWith(fakeFetch({ body: ok({ content: "x" }) }, captured), baseOptions, { apiKey: "k" }).generate(input);
    expect((captured[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer k");
  });

  it("thinking 以 chat_template_kwargs 送出，欄位名稱可設定", () => {
    const req = { model: "m", messages: [], options: { maxTokens: 1, thinking: false } } as never;
    expect(buildRequestBody(req).chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(buildRequestBody(req, "thinking").chat_template_kwargs).toEqual({ thinking: false });
    expect(buildRequestBody({ ...(req as object), options: { maxTokens: 1 } } as never)).not.toHaveProperty("chat_template_kwargs");
  });

  it("思考強度：字串送上層的 reasoning_effort；整數放進 chat_template_kwargs，跟思考開關合併", () => {
    const named = buildRequestBody({ model: "m", messages: [], options: { maxTokens: 1, reasoningEffort: "max" } } as never);
    expect(named.reasoning_effort).toBe("max");
    expect(named).not.toHaveProperty("chat_template_kwargs");

    const numeric = buildRequestBody({
      model: "m",
      messages: [],
      options: { maxTokens: 1, reasoningEffort: 70, thinking: true },
    } as never);
    expect(numeric).not.toHaveProperty("reasoning_effort");
    expect(numeric.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: 70 });

    expect(vllmOptionsSchema.safeParse({ maxTokens: 1, reasoningEffort: 0 }).success).toBe(false);
    expect(vllmOptionsSchema.safeParse({ maxTokens: 1, reasoningEffort: 101 }).success).toBe(false);
    expect(vllmOptionsSchema.safeParse({ maxTokens: 1, reasoningEffort: 1 }).success).toBe(true);
  });

  it("topP / topK 送 top_p / top_k，沒填就不送", () => {
    const withSampling = { model: "m", messages: [], options: { maxTokens: 9, topP: 0.95, topK: 20 } } as never;
    const body = buildRequestBody(withSampling);
    expect(body.top_p).toBe(0.95);
    expect(body.top_k).toBe(20);
    expect(buildRequestBody({ model: "m", messages: [], options: { maxTokens: 9 } } as never)).not.toHaveProperty("top_k");
    expect(() => vllmOptionsSchema.parse({ maxTokens: 9, topP: 0 })).toThrow();
    expect(() => vllmOptionsSchema.parse({ maxTokens: 9, topK: 1.5 })).toThrow();
  });

  it("presencePenalty 送 presence_penalty，沒填就不送，超出 -2 到 2 會被拒絕", () => {
    const body = buildRequestBody({ model: "m", messages: [], options: { maxTokens: 9, presencePenalty: 1.5 } } as never);
    expect(body.presence_penalty).toBe(1.5);
    expect(buildRequestBody({ model: "m", messages: [], options: { maxTokens: 9 } } as never)).not.toHaveProperty("presence_penalty");
    expect(() => vllmOptionsSchema.parse({ maxTokens: 9, presencePenalty: 2.5 })).toThrow();
  });

  it("thinkingTokenBudget 送 thinking_token_budget，沒填就不送", () => {
    const withBudget = { model: "m", messages: [], options: { maxTokens: 9, thinkingTokenBudget: 200 } } as never;
    expect(buildRequestBody(withBudget).thinking_token_budget).toBe(200);
    const without = { model: "m", messages: [], options: { maxTokens: 9 } } as never;
    expect(buildRequestBody(without)).not.toHaveProperty("thinking_token_budget");
    expect(() => vllmOptionsSchema.parse({ maxTokens: 9, thinkingTokenBudget: 0 })).toThrow();
  });

  it("reasoningEffort 直接送 reasoning_effort", () => {
    const req = { model: "m", messages: [], options: { maxTokens: 1, reasoningEffort: "low" } } as never;
    expect(buildRequestBody(req).reasoning_effort).toBe("low");
  });

  it("json 輸出走 response_format json_schema", async () => {
    const captured: Captured[] = [];
    const result = await modelWith(fakeFetch({ body: ok({ content: '{"name":"Bob"}' }) }, captured)).generate({
      ...input,
      output: { type: "json", schema: z.object({ name: z.string() }) },
    });
    expect(captured[0]?.body.response_format.type).toBe("json_schema");
    expect(result.object).toEqual({ name: "Bob" });
  });
});

describe("回應", () => {
  it("讀 reasoning 欄位（新版），也接受舊的 reasoning_content", async () => {
    const a = await modelWith(fakeFetch({ body: ok({ content: "2", reasoning: "想一下" }) })).generate(input);
    expect(a.reasoning).toBe("想一下");
    const b = await modelWith(fakeFetch({ body: ok({ content: "2", reasoning_content: "舊欄位" }) })).generate(input);
    expect(b.reasoning).toBe("舊欄位");
    const c = await modelWith(fakeFetch({ body: ok({ content: "2", reasoning: null }) })).generate(input);
    expect(c.reasoning).toBeUndefined();
  });

  it("prompt_tokens_details 為 null 時不帶 cachedInputTokens", async () => {
    const r = await modelWith(fakeFetch({ body: ok({ content: "x" }) })).generate(input);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
  });
});

describe("錯誤", () => {
  it("超過 context（vLLM 0.30.1 實測的 400 格式）→ context_length", async () => {
    const body = {
      error: {
        message:
          "This model's maximum context length is 32768 tokens. However, you requested 10 output tokens and your prompt contains at least 32759 input tokens",
        type: "BadRequestError",
        param: "input_tokens",
        code: 400,
      },
    };
    const error = await errorOf(modelWith(fakeFetch({ status: 400, body })).generate(input));
    expect(error.kind).toBe("context_length");
    expect(error.provider).toBe("vllm");
  });

  it("狀態碼對應", () => {
    expect(mapError({ status: 401, error: {} }).kind).toBe("auth");
    expect(mapError({ status: 429, error: {} }).kind).toBe("rate_limit");
    expect(mapError({ status: 400, error: { message: "bad" } }).kind).toBe("invalid_request");
    expect(mapError({ status: 500, error: {} }).kind).toBe("server");
  });

  it("連線失敗 → network", async () => {
    const error = await errorOf(modelWith(fakeFetch(new Error("ECONNREFUSED"))).generate(input));
    expect(error.kind).toBe("network");
  });

  it("Retry-After 解析", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(undefined)).toBeUndefined();
  });
});

describe("串流", () => {
  function sse(lines: string[]): Response {
    return new Response(lines.join("\n") + "\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n`;

  it("stream 開啟時送 stream:true 與 include_usage，並把 reasoning / content 串接起來，略過 keep-alive", async () => {
    const captured: Captured[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      captured.push({ url, init, body: JSON.parse(init.body as string) });
      return sse([
        chunk({ model: "ornith", choices: [{ delta: { role: "assistant", content: "" }, finish_reason: null }] }),
        ": keep-alive\n",
        chunk({ choices: [{ delta: { reasoning_content: "想" }, finish_reason: null }] }),
        chunk({ choices: [{ delta: { reasoning_content: "一下" }, finish_reason: null }] }),
        chunk({ choices: [{ delta: { content: "你" }, finish_reason: null }] }),
        chunk({ choices: [{ delta: { content: "好" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 4 } }),
        "data: [DONE]\n",
      ]);
    }) as typeof fetch;
    const result = await modelWith(fetchImpl, baseOptions, { stream: true }).generate(input);
    expect(captured[0]?.body.stream).toBe(true);
    expect(captured[0]?.body.stream_options).toEqual({ include_usage: true });
    expect(result.text).toBe("你好");
    expect(result.reasoning).toBe("想一下");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 4 });
  });

  it("串流中的 error 事件 → server 錯誤；json 輸出照樣驗證", async () => {
    const bad = (async () => sse([chunk({ error: { message: "boom" } })])) as unknown as typeof fetch;
    const error = await errorOf(modelWith(bad, baseOptions, { stream: true }).generate(input));
    expect(error.kind).toBe("server");

    const ok = (async () =>
      sse([chunk({ choices: [{ delta: { content: '{"name":"Bob"}' }, finish_reason: "stop" }] })])) as unknown as typeof fetch;
    const r = await modelWith(ok, baseOptions, { stream: true }).generate({
      ...input,
      output: { type: "json", schema: z.object({ name: z.string() }) },
    });
    expect(r.object).toEqual({ name: "Bob" });
  });

  it("沒開 stream 時維持原本的 stream:false", () => {
    expect(buildRequestBody({ model: "m", messages: [], options: { maxTokens: 1 } } as never).stream).toBe(false);
  });
});
