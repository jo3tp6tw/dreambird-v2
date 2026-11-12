import { z } from "zod";
import type { Usage } from "../ports/llm";
import type { Issue } from "./check-consistency";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 修改流程（文檔 05 §6）。檢查流程指出某一段的用詞跟前文不一致時，把那一段整句交給模型重寫。
// 換一個詞常常要跟著調整前後的字，所以不用程式替換字串。

export const reviseSchema = z.object({ text: z.string() }).strict();

export interface ReviseInput {
  source: string;
  translation: string;
  issues: readonly Issue[];
}

export function buildReviseMessage(input: ReviseInput): string {
  const issues = input.issues.map((i) => `- ${i.source}：前文用「${i.previous}」，這一段用了「${i.current}」。請改成「${i.previous}」。`);
  return [`【原文】\n${input.source}`, `【現在的譯文】\n${input.translation}`, `【要修改的地方】\n${issues.join("\n")}`].join("\n\n");
}

export interface ReviseResult {
  /** 採用的譯文；沒有採用修改時就是原本的譯文 */
  text: string;
  changed: boolean;
  /** 修改後的譯文裡仍然沒有用前文說法的詞 */
  unresolved: string[];
  /** 沒有採用修改的原因 */
  rejected?: "empty" | "unchanged" | "nothing-resolved";
  usage: Usage;
}

/**
 * 修改後的譯文要經過程式確認：至少有一個問題真的改成了前文的說法才採用；
 * 一個都沒改到就維持原本的譯文（不讓模型白白改寫一遍）。
 */
export function verifyRevision(text: string, input: ReviseInput): Omit<ReviseResult, "usage"> {
  const revised = text.trim();
  const keep = (rejected: NonNullable<ReviseResult["rejected"]>) => ({
    text: input.translation,
    changed: false,
    unresolved: input.issues.map((i) => i.source),
    rejected,
  });
  if (revised === "") return keep("empty");
  if (revised === input.translation) return keep("unchanged");
  const unresolved = input.issues.filter((i) => !revised.includes(i.previous)).map((i) => i.source);
  if (unresolved.length === input.issues.length) return keep("nothing-resolved");
  return { text: revised, changed: true, unresolved };
}

/** 沒有問題時不呼叫 AI，回傳 undefined。 */
export async function reviseParagraph(deps: StepDeps, args: ReviseInput & CallOptions): Promise<ReviseResult | undefined> {
  if (args.issues.length === 0) return undefined;
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildReviseMessage(args) }],
    output: { type: "json", schema: reviseSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("revise-text", args),
  });
  const answer = reviseSchema.parse(result.object);
  return { ...verifyRevision(answer.text, args), usage: result.usage };
}
