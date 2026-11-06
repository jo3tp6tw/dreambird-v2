import { describe, expect, it } from "vitest";
import { type GenerateResult, type LlmAdapter, LlmError, type LlmModel } from "../../ports/llm";
import { createFakeModel } from "../../testing/fake-model";
import { bindModel } from "./bind";
import { backoffDelay, compose, withRetry, withTimeout } from "./middleware";

const input = { messages: [{ role: "user" as const, content: "hi" }] };
const policy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 };
const noSleep = { sleep: async () => {}, random: () => 0 };

describe("LlmError", () => {
  it("依種類決定預設是否可重試", () => {
    expect(new LlmError("x", "rate_limit", "p").retryable).toBe(true);
    expect(new LlmError("x", "schema_validation", "p").retryable).toBe(true);
    for (const kind of ["auth", "quota", "invalid_request", "context_length", "aborted"] as const) {
      expect(new LlmError("x", kind, "p").retryable, kind).toBe(false);
    }
  });

  it("可以明確覆寫 retryable", () => {
    expect(new LlmError("x", "quota", "p", { retryable: true }).retryable).toBe(true);
  });
});

describe("bindModel", () => {
  it("把 profile 的 model 與驗證後的 options 帶給 adapter，步驟的輸入原樣傳入", async () => {
    let seen: unknown;
    const adapter: LlmAdapter<{ n: number }> = {
      provider: "t",
      parseOptions: (raw) => {
        const n = (raw as { n: unknown }).n;
        if (typeof n !== "number") throw new Error("bad options");
        return { n: n * 2 };
      },
      async generate(req) {
        seen = req;
        return createResult();
      },
    };

    const model = bindModel(adapter, { id: "p1", model: "m", options: { n: 2 } });
    expect(model.profileId).toBe("p1");
    await model.generate({ ...input, system: "sys" });
    expect(seen).toMatchObject({ model: "m", options: { n: 4 }, system: "sys" });
  });

  it("options 不合法時，綁定當下就失敗", () => {
    const adapter: LlmAdapter<unknown> = {
      provider: "t",
      parseOptions: () => {
        throw new Error("bad options");
      },
      generate: async () => createResult(),
    };
    expect(() => bindModel(adapter, { id: "p", model: "m", options: {} })).toThrow("bad options");
  });
});

describe("withRetry", () => {
  it("可重試的錯誤會重試，成功就回傳", async () => {
    const model = createFakeModel([new LlmError("x", "server", "p"), "ok"]);
    const result = await withRetry(policy, noSleep)(model).generate(input);
    expect(result.text).toBe("ok");
    expect(model.calls).toHaveLength(2);
  });

  it("用盡次數後丟出最後的錯誤", async () => {
    const model = createFakeModel([new LlmError("again", "rate_limit", "p")]);
    await expect(withRetry(policy, noSleep)(model).generate(input)).rejects.toThrow("again");
    expect(model.calls).toHaveLength(3);
  });

  it("不可重試的錯誤與非 LlmError 立刻丟出", async () => {
    const auth = createFakeModel([new LlmError("no", "auth", "p")]);
    await expect(withRetry(policy, noSleep)(auth).generate(input)).rejects.toThrow("no");
    expect(auth.calls).toHaveLength(1);

    const plain = createFakeModel([new Error("boom")]);
    await expect(withRetry(policy, noSleep)(plain).generate(input)).rejects.toThrow("boom");
    expect(plain.calls).toHaveLength(1);
  });

  it("等待時間：尊重 retryAfterMs，否則指數退避並限制上限", async () => {
    const waits: number[] = [];
    const model = createFakeModel([
      new LlmError("a", "rate_limit", "p", { retryAfterMs: 777 }),
      new LlmError("b", "server", "p"),
      "ok",
    ]);
    await withRetry(policy, {
      sleep: async (ms) => void waits.push(ms),
      random: () => 1,
    })(model).generate(input);
    expect(waits).toEqual([777, 200]);

    expect(backoffDelay(1, policy, undefined, () => 1)).toBe(100);
    expect(backoffDelay(10, policy, undefined, () => 1)).toBe(1000);
    expect(backoffDelay(10, policy, undefined, () => 0)).toBe(500);
  });

  it("maxAttempts 為 1 就不重試", async () => {
    const model = createFakeModel([new LlmError("x", "server", "p")]);
    await expect(
      withRetry({ ...policy, maxAttempts: 1 }, noSleep)(model).generate(input),
    ).rejects.toThrow("x");
    expect(model.calls).toHaveLength(1);
  });

  it("拒絕不合法的次數", () => {
    expect(() => withRetry({ ...policy, maxAttempts: 0 })).toThrow(RangeError);
  });
});

function hangingModel(): LlmModel {
  return {
    profileId: "hang",
    generate: () => new Promise<GenerateResult>(() => {}),
  };
}

describe("withTimeout", () => {
  it("時間到就丟 timeout（可重試），即使 adapter 不理會 signal", async () => {
    const error = await withTimeout(20)(hangingModel())
      .generate(input)
      .catch((e) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error.kind).toBe("timeout");
    expect(error.retryable).toBe(true);
  });

  it("及時回應就正常回傳", async () => {
    const result = await withTimeout(1000)(createFakeModel(["ok"])).generate(input);
    expect(result.text).toBe("ok");
  });

  it("呼叫端取消時丟 aborted，且不可重試", async () => {
    const controller = new AbortController();
    const pending = withTimeout(1000)(hangingModel()).generate({
      ...input,
      signal: controller.signal,
    });
    controller.abort();
    const error = await pending.catch((e) => e);
    expect(error.kind).toBe("aborted");
    expect(error.retryable).toBe(false);
  });

  it("已經取消的 signal 立刻失敗", async () => {
    const error = await withTimeout(1000)(createFakeModel(["ok"]))
      .generate({ ...input, signal: AbortSignal.abort() })
      .catch((e) => e);
    expect(error.kind).toBe("aborted");
  });

  it("把合併後的 signal 傳給下一層", async () => {
    const model = createFakeModel(["ok"]);
    await withTimeout(1000)(model).generate(input);
    expect(model.calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("compose", () => {
  it("timeout 在 retry 裡面：每次嘗試各自計時", async () => {
    let calls = 0;
    const slowThenFast: LlmModel = {
      profileId: "x",
      generate: () => {
        calls++;
        return calls === 1 ? new Promise<GenerateResult>(() => {}) : Promise.resolve(createResult());
      },
    };
    const wrapped = compose(withRetry(policy, noSleep), withTimeout(20))(slowThenFast);
    await expect(wrapped.generate(input)).resolves.toMatchObject({ text: "ok" });
    expect(calls).toBe(2);
  });
});

function createResult(): GenerateResult {
  return {
    text: "ok",
    usage: { inputTokens: 1, outputTokens: 1 },
    finishReason: "stop",
    model: "m",
    latencyMs: 0,
  };
}
