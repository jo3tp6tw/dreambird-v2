import type { LlmModel } from "../ports/llm";

// 每個步驟共用的東西：模型與提示詞、呼叫時帶的選項。

export interface StepDeps {
  model: LlmModel;
  /** prompt 檔的內容（system） */
  systemPrompt: string;
}

export interface CallOptions {
  signal?: AbortSignal;
  traceId?: string;
  /** 呼叫的情境（哪本小說、哪一章、哪個階段…），給呼叫紀錄用 */
  context?: Record<string, string | number>;
}

/** 組出 LlmInput.meta：步驟名稱、追蹤代碼、情境。 */
export function callMeta(step: string, call: CallOptions) {
  return {
    step,
    ...(call.traceId && { traceId: call.traceId }),
    ...(call.context && { context: call.context }),
  };
}
