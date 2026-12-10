import { describe, expect, it } from "vitest";
import { z } from "zod";
import { bindModel } from "../../../core/llm/bind";
import { LlmError, type LlmInput } from "../../../ports/llm";
import { mapError, parseRetryAfter } from "./errors";
import { buildRequestBody, createPolyStrataAdapter, polyStrataOptionsSchema } from "./index";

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
    model: "qwen3.6-35b-a3b-ud-q3_k_m",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 } },
    ...extra,
  };
}

function modelWith(fetchImpl: typeof fetch, options: unknown = baseOptions, apiKey?: string) {
  const adapter = createPolyStrataAdapter({ fetch: fetchImpl, ...(apiKey && { apiKey }) });
  return bindModel(adapter, { id: "p", model: "qwen3.6", options });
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
    expect(polyStrataOptionsSchema.parse({ maxTokens: 4096, temperature: 0, reasoningEffort: "high" })).toBeTruthy();
    expect(() => polyStrataOptionsSchema.parse({})).toThrow(); // 缺 maxTokens
    expect(() => polyStrataOptionsSchema.parse({ maxTokens: 1, reasoningEffort: "minimal" })).toThrow();
    expect(() => polyStrataOptionsSchema.parse({ maxTokens: 1, strataPrefix: {} })).toThrow(); // 基礎版沒有快取欄位
  });
});

describe("請求", () => {
  it("送到 baseUrl 的 /chat/completions，system 放第一則，沒有 apiKey 就不帶 Authorization", async () => {
    const captured: Captured[] = [];
    await modelWith(fakeFetch({ body: ok("你好") }, captured), {
      maxTokens: 500,
      temperature: 0,
      reasoningEffort: "high",
    }).generate(input);

    const [call] = captured as [Captured];
    expect(call.url).toBe("http://127.0.0.1:8080/v1/chat/completions");
    expect((call.init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(call.body).toEqual({
      model: "qwen3.6",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "hi" },
      ],
      max_tokens: 500,
      stream: false,
      temperature: 0,
      reasoning_effort: "high",
    });
  });

  it("有 apiKey 才帶 Authorization；baseUrl 結尾的斜線會被去掉", async () => {
    const captured: Captured[] = [];
    const adapter = createPolyStrataAdapter({
      baseUrl: "http://10.0.0.5:8080/v1///",
      apiKey: "secret",
      fetch: fakeFetch({ body: ok("x") }, captured),
    });
    await bindModel(adapter, { id: "p", model: "m", options: baseOptions }).generate(input);
    expect(captured[0]?.url).toBe("http://10.0.0.5:8080/v1/chat/completions");
    expect((captured[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer secret");
  });

  it("取樣時每次請求帶不同的 seed；temperature 0 不帶", async () => {
    const captured: Captured[] = [];
    const sampled = modelWith(fakeFetch({ body: ok("x") }, captured), { maxTokens: 10, temperature: 1 });
    await sampled.generate(input);
    await sampled.generate(input);
    await modelWith(fakeFetch({ body: ok("x") }, captured), { maxTokens: 10, temperature: 0 }).generate(input);
    const [first, second, greedy] = captured.map((c) => c.body.seed);
    expect(first).toBeGreaterThan(0);
    expect(second).not.toBe(first);
    expect(greedy).toBeUndefined();
  });

  it("基礎版：請求裡沒有任何快取相關欄位", () => {
    const body = buildRequestBody({ ...input, model: "m", options: { maxTokens: 1, reasoningEffort: "low" } });
    expect(Object.keys(body).filter((k) => /cache|prefix|checkpoint|session/i.test(k))).toEqual([]);
  });

  it("JSON 輸出送 response_format json_schema", () => {
    const body = buildRequestBody({
      ...input,
      model: "m",
      options: baseOptions,
      output: { type: "json", schema: z.object({ a: z.string() }) },
    }) as { response_format: { type: string; json_schema: { strict: boolean; schema: Record<string, unknown> } } };
    expect(body.response_format.type).toBe("json_schema");
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema).toMatchObject({ type: "object" });
    expect(body.response_format.json_schema.schema).not.toHaveProperty("$schema");
  });
});

describe("回應", () => {
  it("轉成 GenerateResult（含 cached_tokens）", async () => {
    const result = await modelWith(fakeFetch({ body: ok("你好") })).generate(input);
    expect(result).toMatchObject({
      text: "你好",
      usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 3 },
      finishReason: "stop",
      model: "qwen3.6-35b-a3b-ud-q3_k_m",
    });
  });

  it("有 reasoning_content 就帶出 reasoning，沒有就省略", async () => {
    const withReasoning = ok("答", {
      choices: [{ finish_reason: "stop", message: { content: "答", reasoning_content: "先想一想" } }],
    });
    expect((await modelWith(fakeFetch({ body: withReasoning })).generate(input)).reasoning).toBe("先想一想");
    expect(await modelWith(fakeFetch({ body: ok("答") })).generate(input)).not.toHaveProperty("reasoning");
  });

  it("沒有 cached_tokens 時省略 cachedInputTokens", async () => {
    const body = ok("x", { usage: { prompt_tokens: 1, completion_tokens: 2 } });
    const result = await modelWith(fakeFetch({ body })).generate(input);
    expect(result.usage).toEqual({ inputTokens: 1, outputTokens: 2 });
  });

  it("JSON：通過 schema 驗證，也容忍 ```json 圍欄", async () => {
    const schema = z.object({ a: z.number() });
    const result = await modelWith(fakeFetch({ body: ok('```json\n{"a":1}\n```') })).generate({
      ...input,
      output: { type: "json", schema },
    });
    expect(result.object).toEqual({ a: 1 });
  });

  it("JSON：不合法或不符 schema → schema_validation（可重試）", async () => {
    const schema = z.object({ a: z.number() });
    for (const content of ["不是 json", '{"a":"x"}']) {
      const error = await errorOf(
        modelWith(fakeFetch({ body: ok(content) })).generate({ ...input, output: { type: "json", schema } }),
      );
      expect(error).toMatchObject({ kind: "schema_validation", retryable: true });
    }
  });

  it("空輸出加 length：文字模式照實回傳；JSON 模式的錯誤要提示 maxTokens", async () => {
    const body = { ...ok(""), choices: [{ finish_reason: "length", message: { content: "" } }] };
    const result = await modelWith(fakeFetch({ body })).generate(input);
    expect(result).toMatchObject({ text: "", finishReason: "length" });

    const error = await errorOf(
      modelWith(fakeFetch({ body })).generate({ ...input, output: { type: "json", schema: z.object({}) } }),
    );
    expect(error.kind).toBe("schema_validation");
    expect(error.message).toContain("maxTokens");
  });

  it("沒有 choices 或格式無法辨識 → server", async () => {
    expect((await errorOf(modelWith(fakeFetch({ body: {} })).generate(input))).kind).toBe("server");
    expect((await errorOf(modelWith(fakeFetch({ text: "not json" })).generate(input))).kind).toBe("server");
  });
});

describe("錯誤", () => {
  it("連不上伺服器 → network（可重試），訊息提示是否已啟動", async () => {
    const error = await errorOf(modelWith(fakeFetch(new TypeError("fetch failed"))).generate(input));
    expect(error).toMatchObject({ kind: "network", retryable: true });
    expect(error.message).toContain("啟動");
  });

  it("signal 已取消 → aborted，且不發請求", async () => {
    const captured: Captured[] = [];
    const ac = new AbortController();
    ac.abort();
    const error = await errorOf(
      modelWith(fakeFetch({ body: ok("x") }, captured)).generate({ ...input, signal: ac.signal }),
    );
    expect(error.kind).toBe("aborted");
    expect(captured).toHaveLength(0);
  });

  it("請求途中被取消 → aborted", async () => {
    const ac = new AbortController();
    const fetchImpl = (async () => {
      ac.abort();
      throw new DOMException("aborted", "AbortError");
    }) as unknown as typeof fetch;
    const error = await errorOf(modelWith(fetchImpl).generate({ ...input, signal: ac.signal }));
    expect(error).toMatchObject({ kind: "aborted", retryable: false });
  });
});

describe("mapError / parseRetryAfter", () => {
  const map = (status: number, error: Record<string, unknown> = {}, retryAfterMs?: number) =>
    mapError({ status, error, ...(retryAfterMs !== undefined && { retryAfterMs }) });

  it("依狀態碼與 error.type 對應", () => {
    expect(map(502, { type: "structured_output_failed" })).toMatchObject({ kind: "schema_validation", retryable: true });
    expect(map(409, { type: "model_busy" })).toMatchObject({ kind: "server", retryable: true });
    expect(map(429)).toMatchObject({ kind: "rate_limit", retryable: true });
    expect(map(503)).toMatchObject({ kind: "server", retryable: true });
    expect(map(401)).toMatchObject({ kind: "auth", retryable: false });
    expect(map(400, { message: "bad" })).toMatchObject({ kind: "invalid_request", retryable: false });
    expect(map(400, { message: "prompt exceeds the context length" })).toMatchObject({
      kind: "context_length",
      retryable: false,
    });
    expect(map(504)).toMatchObject({ kind: "timeout", retryable: true });
    expect(map(418)).toMatchObject({ kind: "unknown", retryable: false });
  });

  it("帶出 retryAfterMs 與狀態碼", () => {
    expect(map(429, {}, 2000)).toMatchObject({ retryAfterMs: 2000, status: 429 });
    expect(parseRetryAfter("3")).toBe(3000);
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  it("HTTP 錯誤回應經 adapter 轉成 LlmError", async () => {
    const error = await errorOf(
      modelWith(
        fakeFetch({ status: 429, body: { error: { message: "busy" } }, headers: { "retry-after": "2" } }),
      ).generate(input),
    );
    expect(error).toMatchObject({ kind: "rate_limit", retryAfterMs: 2000, provider: "polystrata" });
  });

  it("非 JSON 的錯誤本文也能處理", async () => {
    const error = await errorOf(modelWith(fakeFetch({ status: 500, text: "boom" })).generate(input));
    expect(error).toMatchObject({ kind: "server", status: 500 });
    expect(error.message).toContain("boom");
  });
});
