import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { LlmError } from "../../ports/llm";
import type { TraceEntry } from "../../ports/trace-store";
import { createFakeModel } from "../../testing/fake-model";
import { compose, withRetry } from "./middleware";
import { type TraceTarget, withTrace } from "./trace";

const context = { novelId: "n", chapterId: "c1", stage: "translate", runId: "r1", unitIndex: 2, unitTotal: 5 };
const input = {
  system: "SYSTEM 內容",
  messages: [{ role: "user" as const, content: "USER 內容" }],
  meta: { step: "translate-words", context },
};
const profile = { id: "p", model: "m/x", options: { maxTokens: 10 } };

function collect() {
  const targets: TraceTarget[] = [];
  return { targets, sink: (t: TraceTarget) => void targets.push(t) };
}

describe("withTrace", () => {
  it("記下送出的 system 與 messages、使用的設定、收到的回應與用量", async () => {
    const { targets, sink } = collect();
    const model = withTrace(sink, profile)(createFakeModel(['{"terms":["回應"]}']));
    await model.generate({ ...input, output: { type: "json", schema: z.unknown() } });

    expect(targets).toHaveLength(1);
    const { novelId, chapterId, entry } = targets[0] as TraceTarget;
    expect([novelId, chapterId]).toEqual(["n", "c1"]);
    expect(entry).toMatchObject({
      runId: "r1",
      stage: "translate",
      unit: { index: 2, total: 5 },
      step: "translate-words",
      profile,
      request: { system: "SYSTEM 內容", messages: [{ role: "user", content: "USER 內容" }], output: "json" },
      response: {
        text: '{"terms":["回應"]}',
        object: { terms: ["回應"] },
        usage: { inputTokens: 1, outputTokens: 1 },
        finishReason: "stop",
        model: "fake",
      },
    });
    expect(entry.error).toBeUndefined();
    expect(() => new Date(entry.at).toISOString()).not.toThrow();
  });

  it("模型回了思考過程就一起記下來", async () => {
    const { targets, sink } = collect();
    const inner = {
      profileId: "p",
      generate: async () => ({
        text: "答案",
        reasoning: "先想一想",
        usage: { inputTokens: 1, outputTokens: 1 },
        finishReason: "stop" as const,
        model: "m",
        latencyMs: 1,
      }),
    };
    await withTrace(sink, profile)(inner).generate(input);
    expect((targets[0] as TraceTarget).entry.response).toMatchObject({ text: "答案", reasoning: "先想一想" });
  });

  it("失敗也記錄（錯誤種類、可否重試、狀態碼），並把錯誤原樣丟出", async () => {
    const { targets, sink } = collect();
    const model = withTrace(sink, profile)(createFakeModel([new LlmError("額度不足", "quota", "openrouter", { status: 402 })]));
    await expect(model.generate(input)).rejects.toThrow("額度不足");
    expect((targets[0] as TraceTarget).entry.error).toEqual({
      name: "LlmError",
      message: "額度不足",
      kind: "quota",
      retryable: false,
      status: 402,
    });
    expect((targets[0] as TraceTarget).entry.response).toBeUndefined();
  });

  it("放在重試的最內層時，每一次嘗試各留一筆（失敗的和成功的）", async () => {
    const { targets, sink } = collect();
    const model = compose(
      withRetry({ maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 }, { sleep: async () => {}, random: () => 0 }),
      withTrace(sink, profile),
    )(createFakeModel([new LlmError("限流", "rate_limit", "p"), new LlmError("伺服器", "server", "p"), "成功"]));
    await model.generate(input);

    expect(targets.map((t) => (t.entry.error ? `錯誤:${t.entry.error.kind}` : "成功"))).toEqual(["錯誤:rate_limit", "錯誤:server", "成功"]);
    // 三次送出的內容完全相同
    expect(new Set(targets.map((t) => JSON.stringify(t.entry.request))).size).toBe(1);
  });

  it("記下的是當時的內容，之後輸入被改動不會影響紀錄", async () => {
    const { targets, sink } = collect();
    const messages = [{ role: "user" as const, content: "原本" }];
    await withTrace(sink, profile)(createFakeModel(["ok"])).generate({ ...input, messages });
    messages[0]!.content = "被改掉了";
    expect((targets[0] as TraceTarget).entry.request.messages[0]?.content).toBe("原本");
  });

  it("沒有情境（不是在章節流程裡呼叫）就不記錄，也不影響呼叫", async () => {
    const { targets, sink } = collect();
    const result = await withTrace(sink, profile)(createFakeModel(["ok"])).generate({ messages: input.messages });
    expect(result.text).toBe("ok");
    expect(targets).toHaveLength(0);
  });

  it("情境不完整或階段不合法時不記錄", async () => {
    const { targets, sink } = collect();
    const model = withTrace(sink, profile)(createFakeModel(["ok"]));
    await model.generate({ ...input, meta: { context: { novelId: "n", chapterId: "c1", stage: "nope", runId: "r" } } });
    await model.generate({ ...input, meta: { context: { chapterId: "c1", stage: "extract", runId: "r" } } });
    expect(targets).toHaveLength(0);
  });

  it("寫紀錄失敗不會讓呼叫失敗，只會警告", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const model = withTrace(() => {
      throw new Error("磁碟滿了");
    }, profile)(createFakeModel(["ok"]));
    await expect(model.generate(input)).resolves.toMatchObject({ text: "ok" });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("單位資訊是選填的", async () => {
    const { targets, sink } = collect();
    const { unitIndex: _i, unitTotal: _t, ...noUnit } = context;
    await withTrace(sink, profile)(createFakeModel(["ok"])).generate({ ...input, meta: { context: noUnit } });
    expect((targets[0] as TraceTarget).entry.unit).toBeUndefined();
  });
});

export type { TraceEntry };
