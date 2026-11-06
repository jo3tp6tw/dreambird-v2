import type { GenerateResult, LlmInput, LlmModel } from "../ports/llm";

type Reply = string | GenerateResult | Error;

export interface FakeModel extends LlmModel {
  /** 每次呼叫收到的輸入，依序記錄 */
  readonly calls: LlmInput[];
}

function toResult(text: string): GenerateResult {
  return {
    text,
    usage: { inputTokens: 1, outputTokens: 1 },
    finishReason: "stop",
    model: "fake",
    latencyMs: 0,
  };
}

function finish(input: LlmInput, result: GenerateResult): GenerateResult {
  if (input.output?.type === "json") {
    const parsed = input.output.schema.parse(JSON.parse(result.text));
    return { ...result, object: parsed };
  }
  return result;
}

/**
 * 測試用的 LlmModel。依序回傳預先設定的回應；
 * 字串會被包成結果，且若輸入要求 JSON 就會解析並以 schema 驗證，Error 會被丟出。
 * 回應用完後重複最後一個。
 */
export function createFakeModel(replies: Reply[], profileId = "fake"): FakeModel {
  if (replies.length === 0) throw new Error("至少要有一個回應");
  const calls: LlmInput[] = [];
  let next = 0;

  return {
    profileId,
    calls,
    async generate(input) {
      calls.push(input);
      const reply = replies[Math.min(next++, replies.length - 1)] as Reply;
      if (reply instanceof Error) throw reply;
      return finish(input, typeof reply === "string" ? toResult(reply) : reply);
    },
  };
}

/**
 * 依輸入決定回應的 LlmModel：handler 回傳要 JSON 化的物件，或 Error。
 * 用來在流程測試裡，讓同一個假模型依步驟與內容給出合理的答案。
 */
export function createHandlerModel(handler: (input: LlmInput) => unknown, profileId = "fake"): FakeModel {
  const calls: LlmInput[] = [];
  return {
    profileId,
    calls,
    async generate(input) {
      calls.push(input);
      const value = handler(input);
      if (value instanceof Error) throw value;
      return finish(input, toResult(JSON.stringify(value)));
    },
  };
}
