import { type GenerateResult, LlmError, type LlmInput, type LlmModel, type Usage } from "../../ports/llm";
import type { Selection, Verifier } from "../../ports/verifier";

// 同一個問題問好幾次，由 verifier 挑一份（文檔 01 §8）。步驟本身不用知道：拿到的就是被選中的那一份。
// 正文翻譯有自己的做法（先淘汰漏段、漏翻的），不用這個。

/** 有 verifier 時，同一個問題問幾次。 */
export const ANSWER_CANDIDATES = 3;

export interface BestOfOptions {
  verifier: Verifier;
  /** 評分標準（prompts/verify-<步驟>） */
  criterion: string;
  onSelect?: (event: { step?: string; candidates: number; verdict: Selection }) => void;
}

const NOTE =
  'This is a text analysis task for novel translation, not a coding task. Each "trajectory" is one candidate answer (JSON) ' +
  "to the same request. The JSON format is already checked: judge only whether the content is right.";

/** 比較內容用：物件的欄位順序、陣列的先後都不算差別。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(",")}]`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{${fields.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).sort().join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function addUsage(total: Usage, usage: Usage): void {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  if (usage.cachedInputTokens !== undefined) {
    total.cachedInputTokens = (total.cachedInputTokens ?? 0) + usage.cachedInputTokens;
  }
}

/** 包在重試與逾時的外面：每一份各自重試。用量是每一份的總和，不含 verifier。 */
export function withBestOf(next: LlmModel, options: BestOfOptions): LlmModel {
  return {
    profileId: next.profileId,
    async generate(input: LlmInput): Promise<GenerateResult> {
      const usage: Usage = { inputTokens: 0, outputTokens: 0 };
      const answers = new Map<string, GenerateResult>();
      let latencyMs = 0;
      let failure: unknown;
      for (let i = 0; i < ANSWER_CANDIDATES; i++) {
        try {
          const result = await next.generate(input);
          addUsage(usage, result.usage);
          latencyMs += result.latencyMs;
          const key = canonical(result.object ?? result.text);
          if (!answers.has(key)) answers.set(key, result);
        } catch (error) {
          // 格式不對只淘汰這一份；連不上、逾時、取消等直接失敗
          if (!(error instanceof LlmError && error.kind === "schema_validation")) throw error;
          failure = error;
        }
      }

      const candidates = [...answers.values()];
      if (candidates.length === 0) throw failure;
      let index = 0;
      if (candidates.length > 1) {
        const verdict = await options.verifier.select({
          problem: [input.system, ...input.messages.map((m) => m.content)].filter(Boolean).join("\n\n"),
          note: NOTE,
          criteria: { "Answer quality": options.criterion },
          candidates: candidates.map((c) => (c.object === undefined ? c.text : JSON.stringify(c.object, null, 1))),
          ...(input.signal && { signal: input.signal }),
        });
        options.onSelect?.({ ...(input.meta?.step && { step: input.meta.step }), candidates: candidates.length, verdict });
        index = verdict.index;
      }
      return { ...(candidates[index] as GenerateResult), usage, latencyMs };
    },
  };
}
