import { z } from "zod";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 檢查流程（文檔 05 §6）。一段翻完之後，拿這一段的譯文跟前文對照：
// 同一個詞、同一個意思，用的詞是不是跟前文不一樣？有問題才交給修改流程。
//
// 要對照哪些前文段落，由前文記憶（詞向量）挑：這一段的每個名詞，前文裡最像的幾次出現。
// 這裡只做比對，不保存任何「這個詞該怎麼翻」的結果；每次都重新看前文當時的譯文。

export const checkSchema = z
  .object({
    issues: z.array(
      z
        .object({
          id: z.number().int(),
          /** 這一段的譯文裡，這個詞現在用的說法 */
          current: z.string(),
          /** 前文的譯文裡，這個詞用的說法 */
          previous: z.string(),
          reason: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export type CheckAnswer = z.infer<typeof checkSchema>;

export interface PastOccurrence {
  /** 哪一章、哪一段（給報告看） */
  key: string;
  source: string;
  translation: string;
  similarity: number;
}

export interface CheckWord {
  word: string;
  /** 前文裡這個詞出現過的段落，最像的在前 */
  past: readonly PastOccurrence[];
}

export interface CheckInput {
  /** 這一段的原文與剛翻好的譯文 */
  source: string;
  translation: string;
  words: readonly CheckWord[];
}

export interface Issue {
  source: string;
  current: string;
  previous: string;
  reason: string;
}

export interface RejectedIssue {
  source: string;
  reason: "not-requested" | "duplicate" | "empty" | "same" | "current-not-in-translation" | "previous-not-in-past";
}

export function buildCheckMessage(input: CheckInput): string {
  const words = input.words.map((w, i) => {
    const past = w.past.map((p) => `  - 原文：${p.source}\n    译文：${p.translation}`);
    return [`■ [${i + 1}] ${w.word}`, ...past].join("\n");
  });
  return [
    `【这一段】\n原文：${input.source}\n译文：${input.translation}`,
    `【要检查的词，以及它在前文出现过的段落】\n${words.join("\n")}`,
  ].join("\n\n");
}

/**
 * 模型回報的問題要經過程式確認才算數：
 * - 只收這次要檢查的詞，一個詞一筆；
 * - current 必須真的在這一段的譯文裡；
 * - previous 必須真的在那個詞的前文譯文裡（不能是模型自己想的譯法）；
 * - 兩者一樣就不是問題。
 */
export function verifyIssues(answer: CheckAnswer, input: CheckInput): { issues: Issue[]; rejected: RejectedIssue[] } {
  const issues: Issue[] = [];
  const rejected: RejectedIssue[] = [];
  for (const entry of answer.issues) {
    const word = entry.id >= 1 ? input.words[entry.id - 1] : undefined;
    const source = word ? word.word : `#${entry.id}`;
    const current = entry.current.trim();
    const previous = entry.previous.trim();
    if (!word) rejected.push({ source, reason: "not-requested" });
    else if (issues.some((i) => i.source === source)) rejected.push({ source, reason: "duplicate" });
    else if (current === "" || previous === "") rejected.push({ source, reason: "empty" });
    else if (current === previous) rejected.push({ source, reason: "same" });
    else if (!input.translation.includes(current)) rejected.push({ source, reason: "current-not-in-translation" });
    else if (!word.past.some((p) => p.translation.includes(previous))) rejected.push({ source, reason: "previous-not-in-past" });
    else issues.push({ source, current, previous, reason: entry.reason.trim() });
  }
  return { issues, rejected };
}

export interface CheckResult {
  issues: Issue[];
  rejected: RejectedIssue[];
  usage: Usage;
}

/** 沒有要檢查的詞時不呼叫 AI，回傳 undefined。 */
export async function checkParagraph(deps: StepDeps, args: CheckInput & CallOptions): Promise<CheckResult | undefined> {
  if (args.words.length === 0) return undefined;
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildCheckMessage(args) }],
    output: { type: "json", schema: checkSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("check-consistency", args),
  });
  const answer = checkSchema.parse(result.object);
  return { ...verifyIssues(answer, args), usage: result.usage };
}
