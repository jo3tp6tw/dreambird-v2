import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bindModel } from "../../../core/llm/bind";
import { LlmError, type LlmInput } from "../../../ports/llm";
import { mapError, parseRetryAfter } from "./errors";
import { buildRequestBody, createOpenRouterAdapter, openRouterOptionsSchema } from "./index";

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

function ok(content: string, extra: Record<string, unknown> = {}) {
  return {
    model: "anthropic/claude-sonnet-5.5",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } },
    ...extra,
  };
}

function modelWith(fetchImpl: typeof fetch, options: unknown = baseOptions, model = "anthropic/claude-sonnet-5.5") {
  const adapter = createOpenRouterAdapter({ apiKey: "k", fetch: fetchImpl, referer: "https://x", title: "T" });
  return bindModel(adapter, { id: "p", model, options });
}

describe("parseOptions", () => {
  const adapter = createOpenRouterAdapter({ apiKey: "k" });

  it("接受合法設定", () => {
    expect(
      adapter.parseOptions({
        maxTokens: 4096,
        temperature: 0.3,
        reasoning: { effort: "low" },
        cacheControl: { ttl: "1h" },
        provider: { order: ["anthropic"], allowFallbacks: false, dataCollection: "deny" },
      }),
    ).toMatchObject({ maxTokens: 4096 });
  });

  it("拒絕不合法的設定", () => {
    expect(() => adapter.parseOptions({})).toThrow(); // 缺 maxTokens
    expect(() => adapter.parseOptions({ maxTokens: 1, models: ["a"] })).toThrow(); // 不支援 models
    expect(() => adapter.parseOptions({ maxTokens: 1, temperature: 3 })).toThrow();
    expect(() => adapter.parseOptions({ maxTokens: 1, reasoning: {} })).toThrow();
    expect(() =>
      adapter.parseOptions({ maxTokens: 1, reasoning: { effort: "low", maxTokens: 1024 } }),
    ).toThrow();
  });

  it("沒有 apiKey 就不能建立", () => {
    expect(() => createOpenRouterAdapter({ apiKey: "" })).toThrow();
  });
});

describe("請求內容", () => {
  it("文字請求：system 成為第一則 message，max_tokens 帶入，沒有多餘欄位", () => {
    const body = buildRequestBody({
      ...input,
      model: "m",
      options: openRouterOptionsSchema.parse(baseOptions),
    });
    expect(body).toEqual({
      model: "m",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "hi" },
      ],
      max_tokens: 1000,
    });
  });

  it("profile 的選項對應到 OpenRouter 的欄位", () => {
    const body = buildRequestBody({
      ...input,
      model: "m",
      options: openRouterOptionsSchema.parse({
        maxTokens: 2000,
        temperature: 0.5,
        reasoning: { maxTokens: 1024 },
        cacheControl: { ttl: "1h" },
        sessionId: "s1",
        provider: { order: ["anthropic"], allowFallbacks: false, dataCollection: "deny", zdr: true },
      }),
    });
    expect(body).toMatchObject({
      temperature: 0.5,
      reasoning: { max_tokens: 1024 },
      cache_control: { type: "ephemeral", ttl: "1h" },
      session_id: "s1",
      provider: { order: ["anthropic"], allow_fallbacks: false, data_collection: "deny", zdr: true },
    });
  });

  it("預設 5 分鐘快取不帶 ttl", () => {
    const body = buildRequestBody({
      ...input,
      model: "m",
      options: openRouterOptionsSchema.parse({ ...baseOptions, cacheControl: {} }),
    });
    expect(body.cache_control).toEqual({ type: "ephemeral" });
  });

  it("JSON 輸出：json_schema strict，且預設要求 require_parameters", () => {
    const schema = z.object({ terms: z.array(z.string()) }).strict();
    const body = buildRequestBody({
      ...input,
      model: "m",
      output: { type: "json", schema },
      options: openRouterOptionsSchema.parse(baseOptions),
    }) as any;

    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["terms"],
    });
    expect(body.response_format.json_schema.schema.$schema).toBeUndefined();
    expect(body.provider.require_parameters).toBe(true);
  });

  it("可以明確關閉 require_parameters", () => {
    const body = buildRequestBody({
      ...input,
      model: "m",
      output: { type: "json", schema: z.object({}) },
      options: openRouterOptionsSchema.parse({ ...baseOptions, requireParameters: false }),
    });
    expect(body.provider).toBeUndefined();
  });

  it("不送 models 與 stream", () => {
    const body = buildRequestBody({
      ...input,
      model: "m",
      options: openRouterOptionsSchema.parse(baseOptions),
    });
    expect(body).not.toHaveProperty("models");
    expect(body).not.toHaveProperty("stream");
  });
});

describe("generate", () => {
  it("送到正確的網址與標頭，並轉換回應", async () => {
    const captured: Captured[] = [];
    const model = modelWith(fakeFetch({ body: ok("你好") }, captured));
    const result = await model.generate(input);

    expect(captured[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const headers = captured[0]?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer k");
    expect(headers["HTTP-Referer"]).toBe("https://x");
    expect(headers["X-OpenRouter-Title"]).toBe("T");

    expect(result).toMatchObject({
      text: "你好",
      finishReason: "stop",
      model: "anthropic/claude-sonnet-5.5",
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 },
    });
  });

  it("沒有快取資訊時不填 cachedInputTokens", async () => {
    const model = modelWith(
      fakeFetch({
        body: {
          choices: [{ finish_reason: "stop", message: { content: "x" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        },
      }),
    );
    const result = await model.generate(input);
    expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 1 });
  });

  it("思考過程：優先用 message.reasoning，沒有就用 reasoning_details 的文字或摘要", async () => {
    const reply = (message: Record<string, unknown>) =>
      modelWith(
        fakeFetch({ body: { choices: [{ finish_reason: "stop", message: { content: "x", ...message } }], usage: {} } }),
      ).generate(input);
    expect((await reply({ reasoning: "想了一下" })).reasoning).toBe("想了一下");
    expect(
      (
        await reply({
          reasoning: null,
          reasoning_details: [
            { type: "reasoning.summary", summary: "摘要" },
            { type: "reasoning.text", text: "內容" },
            { type: "reasoning.encrypted", data: "xxx" },
          ],
        })
      ).reasoning,
    ).toBe("摘要\n內容");
    expect((await reply({})).reasoning).toBeUndefined();
  });

  it("結構化輸出：驗證後放進 object", async () => {
    const schema = z.object({ terms: z.array(z.string()) });
    const model = modelWith(fakeFetch({ body: ok('{"terms":["魔導具"]}') }));
    const result = await model.generate({ ...input, output: { type: "json", schema } });
    expect(result.object).toEqual({ terms: ["魔導具"] });
  });

  it("容許 ```json 圍欄", async () => {
    const schema = z.object({ a: z.number() });
    const model = modelWith(fakeFetch({ body: ok('```json\n{"a":1}\n```') }));
    const result = await model.generate({ ...input, output: { type: "json", schema } });
    expect(result.object).toEqual({ a: 1 });
  });

  it("JSON 不合法或不符 schema → schema_validation（可重試）", async () => {
    const schema = z.object({ a: z.number() });
    for (const content of ["不是 json", '{"a":"x"}']) {
      const model = modelWith(fakeFetch({ body: ok(content) }));
      const error = await model.generate({ ...input, output: { type: "json", schema } }).catch((e) => e);
      expect(error).toBeInstanceOf(LlmError);
      expect(error.kind).toBe("schema_validation");
      expect(error.retryable).toBe(true);
    }
  });

  it("被長度截斷的 JSON，錯誤訊息要提示 maxTokens", async () => {
    const body = ok('{"a":', { choices: [{ finish_reason: "length", message: { content: '{"a":' } }] });
    const error = await modelWith(fakeFetch({ body }))
      .generate({ ...input, output: { type: "json", schema: z.object({ a: z.number() }) } })
      .catch((e) => e);
    expect(error.kind).toBe("schema_validation");
    expect(error.message).toContain("maxTokens");
  });

  it("文字輸出被截斷時回傳 length，不丟錯", async () => {
    const body = ok("", { choices: [{ finish_reason: "length", message: { content: null } }] });
    const result = await modelWith(fakeFetch({ body })).generate(input);
    expect(result).toMatchObject({ text: "", finishReason: "length" });
  });

  it("拒絕 ~ 開頭的最新別名", async () => {
    const captured: Captured[] = [];
    const model = modelWith(fakeFetch({ body: ok("x") }, captured), baseOptions, "~anthropic/claude-sonnet-latest");
    const error = await model.generate(input).catch((e) => e);
    expect(error.kind).toBe("invalid_request");
    expect(captured).toHaveLength(0);
  });
});

describe("錯誤", () => {
  it("HTTP 錯誤依 error_type 對應", async () => {
    const cases: [number, string, string][] = [
      [429, "rate_limit_exceeded", "rate_limit"],
      [503, "provider_overloaded", "server"],
      [502, "provider_unavailable", "server"],
      [401, "authentication", "auth"],
      [400, "context_length_exceeded", "context_length"],
      [403, "content_policy_violation", "content_filtered"],
      [400, "invalid_request", "invalid_request"],
      [402, "payment_required", "quota"],
    ];
    for (const [status, errorType, kind] of cases) {
      const body = { error: { code: status, message: "m", metadata: { error_type: errorType } } };
      const error = await modelWith(fakeFetch({ status, body })).generate(input).catch((e) => e);
      expect(error.kind, errorType).toBe(kind);
      expect(error.status).toBe(status);
    }
  });

  it("沒有 error_type 時退回看狀態碼", () => {
    expect(mapError({ status: 429, error: { message: "x" } }).kind).toBe("rate_limit");
    expect(mapError({ status: 500, error: undefined }).kind).toBe("server");
    expect(mapError({ status: 408, error: undefined }).kind).toBe("timeout");
    expect(mapError({ status: 418, error: undefined }).kind).toBe("unknown");
  });

  it("429 帶 Retry-After → retryAfterMs", async () => {
    const error = await modelWith(
      fakeFetch({
        status: 429,
        body: { error: { code: 429, message: "x" } },
        headers: { "retry-after": "7" },
      }),
    )
      .generate(input)
      .catch((e) => e);
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBe(7000);
  });

  it("402：進行中預算有 Retry-After 才可重試，額度不足不可重試", () => {
    const waitable = mapError({
      status: 402,
      error: { metadata: { limit_source: "openrouter_in_flight_budget" } },
      retryAfterMs: 3000,
    });
    expect(waitable.kind).toBe("quota");
    expect(waitable.retryable).toBe(true);
    expect(waitable.retryAfterMs).toBe(3000);

    const broke = mapError({
      status: 402,
      error: { metadata: { limit_source: "openrouter_credits" } },
      retryAfterMs: 3000,
    });
    expect(broke.retryable).toBe(false);
    expect(broke.retryAfterMs).toBeUndefined();

    expect(mapError({ status: 402, error: undefined }).retryable).toBe(false);
  });

  it("403：預算封鎖是 quota，內容審查是 content_filtered，其餘是 auth", () => {
    expect(mapError({ status: 403, error: { metadata: { limit_source: "openrouter_key_limit" } } }).kind).toBe("quota");
    expect(mapError({ status: 403, error: { metadata: { reasons: ["violence"] } } }).kind).toBe("content_filtered");
    expect(mapError({ status: 403, error: { message: "no" } }).kind).toBe("auth");
  });

  it("HTTP 200 但整份回應只有 error", async () => {
    const body = { error: { code: 429, message: "x", metadata: { error_type: "rate_limit_exceeded" } } };
    const error = await modelWith(fakeFetch({ body })).generate(input).catch((e) => e);
    expect(error.kind).toBe("rate_limit");
  });

  it("HTTP 200 但 choice 帶 error 或 finish_reason 為 error", async () => {
    const body = {
      choices: [
        {
          finish_reason: "error",
          message: { content: "半截" },
          error: { code: 503, message: "x", metadata: { error_type: "provider_overloaded" } },
        },
      ],
    };
    const error = await modelWith(fakeFetch({ body })).generate(input).catch((e) => e);
    expect(error.kind).toBe("server");

    const bare = { choices: [{ finish_reason: "error", message: { content: "" } }] };
    const error2 = await modelWith(fakeFetch({ body: bare })).generate(input).catch((e) => e);
    expect(error2).toBeInstanceOf(LlmError);
  });

  it("回應不是 JSON 或格式無法辨識 → server（可重試）", async () => {
    const error = await modelWith(fakeFetch({ text: "<html>" })).generate(input).catch((e) => e);
    expect(error.kind).toBe("server");
    expect(error.retryable).toBe(true);

    const error2 = await modelWith(fakeFetch({ body: { choices: [] } })).generate(input).catch((e) => e);
    expect(error2.kind).toBe("server");
  });

  it("非 2xx 且本體不是 JSON 時仍能對應狀態碼", async () => {
    const error = await modelWith(fakeFetch({ status: 502, text: "Bad Gateway" })).generate(input).catch((e) => e);
    expect(error.kind).toBe("server");
  });

  it("網路錯誤 → network；取消 → aborted", async () => {
    const net = await modelWith(fakeFetch(new TypeError("fetch failed"))).generate(input).catch((e) => e);
    expect(net.kind).toBe("network");
    expect(net.retryable).toBe(true);

    const aborted = await modelWith(fakeFetch(new Error("x")))
      .generate({ ...input, signal: AbortSignal.abort() })
      .catch((e) => e);
    expect(aborted.kind).toBe("aborted");
  });
});

describe("parseRetryAfter", () => {
  it("秒數與日期", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("abc")).toBeUndefined();
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:05 GMT", now)).toBe(5000);
  });
});

describe.skipIf(!process.env.OPENROUTER_API_KEY || !process.env.OPENROUTER_TEST_MODEL)("真實呼叫", () => {
  it("文字與 JSON 輸出", async () => {
    const adapter = createOpenRouterAdapter({ apiKey: process.env.OPENROUTER_API_KEY as string });
    const model = bindModel(adapter, {
      id: "live",
      model: process.env.OPENROUTER_TEST_MODEL as string,
      options: { maxTokens: 300 },
    });
    const text = await model.generate({ messages: [{ role: "user", content: "只回答 OK" }] });
    expect(text.text.length).toBeGreaterThan(0);

    const json = await model.generate({
      messages: [{ role: "user", content: "回傳 {\"ok\": true}" }],
      output: { type: "json", schema: z.object({ ok: z.boolean() }) },
    });
    expect(json.object).toEqual({ ok: true });
  }, 60_000);
});
