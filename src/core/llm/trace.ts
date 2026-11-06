import { STAGES, type Stage } from "../glossary";
import { type GenerateResult, type LlmInput, LlmError } from "../../ports/llm";
import type { TraceEntry } from "../../ports/trace-store";
import type { Middleware } from "./middleware";

export interface TraceTarget {
  novelId: string;
  chapterId: string;
  entry: TraceEntry;
}

export interface TraceProfile {
  id: string;
  model?: string;
  options?: unknown;
}

/** 從呼叫的情境取出要記到哪裡；情境不完整就不記錄。 */
function targetOf(input: LlmInput): { novelId: string; chapterId: string; stage: Stage; runId: string; unit?: { index: number; total: number } } | undefined {
  const c = input.meta?.context;
  if (!c) return undefined;
  const { novelId, chapterId, stage, runId, unitIndex, unitTotal } = c;
  if (typeof novelId !== "string" || typeof chapterId !== "string" || typeof runId !== "string") return undefined;
  if (typeof stage !== "string" || !(STAGES as readonly string[]).includes(stage)) return undefined;
  return {
    novelId,
    chapterId,
    stage: stage as Stage,
    runId,
    ...(typeof unitIndex === "number" && typeof unitTotal === "number" && { unit: { index: unitIndex, total: unitTotal } }),
  };
}

/**
 * 記錄每一次呼叫：送出的 system 與 messages、收到的回應或錯誤。
 * 放在重試與逾時的最內層，所以每一次嘗試（包含失敗的重試）都各留一筆。
 * 記錄失敗不會影響呼叫本身，只會在 console 警告。
 */
export function withTrace(
  sink: (target: TraceTarget) => void | Promise<void>,
  profile: TraceProfile,
): Middleware {
  return (next) => ({
    profileId: next.profileId,
    async generate(input: LlmInput): Promise<GenerateResult> {
      const target = targetOf(input);
      if (!target) return next.generate(input);

      const base = {
        runId: target.runId,
        stage: target.stage,
        ...(target.unit && { unit: target.unit }),
        ...(input.meta?.step && { step: input.meta.step }),
        profile,
        request: {
          ...(input.system !== undefined && { system: input.system }),
          messages: input.messages.map((m) => ({ role: m.role, content: m.content })),
          output: input.output?.type === "json" ? ("json" as const) : ("text" as const),
        },
      };

      const write = async (entry: TraceEntry) => {
        try {
          await sink({ novelId: target.novelId, chapterId: target.chapterId, entry });
        } catch (error) {
          console.warn("寫入呼叫紀錄失敗：", error instanceof Error ? error.message : error);
        }
      };

      try {
        const result = await next.generate(input);
        await write({
          at: new Date().toISOString(),
          ...base,
          response: {
            text: result.text,
            ...(result.reasoning && { reasoning: result.reasoning }),
            ...(result.object !== undefined && { object: result.object }),
            usage: result.usage,
            finishReason: result.finishReason,
            model: result.model,
            latencyMs: result.latencyMs,
          },
        });
        return result;
      } catch (error) {
        await write({
          at: new Date().toISOString(),
          ...base,
          error: {
            name: error instanceof Error ? error.name : "Error",
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof LlmError && {
              kind: error.kind,
              retryable: error.retryable,
              ...(error.status !== undefined && { status: error.status }),
            }),
          },
        });
        throw error;
      }
    },
  });
}
