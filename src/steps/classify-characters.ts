import { z } from "zod";
import type { Character } from "../core/glossary";
import type { Passage } from "../core/passages";
import { quoteIn } from "../core/text";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 流程二：模糊配對出的候選組，由 AI 看「這些詞出現的位置」的參考文本，判斷是不是同一個人。
// 不確定就不歸組；歸組必須附上原文依據，程式檢查依據真的在參考文本裡。

export const classifySchema = z
  .object({
    same: z.array(z.object({ ids: z.array(z.string()), evidence: z.string() }).strict()),
  })
  .strict();

export interface RejectedGroup {
  ids: string[];
  reason: "unknown-id" | "too-few" | "evidence-not-found";
}

function describeCharacter(c: Character): string {
  const forms = c.forms
    .map((f) => (f.translation ? `${f.source}（譯名：${f.translation}）` : f.source))
    .join("、");
  return `[${c.id}] ${forms}`;
}

export function buildClassifyMessage(characters: readonly Character[], passages: readonly Passage[]): string {
  const list = characters.map(describeCharacter).join("\n");
  const refs = passages.map((p, i) => `(${i + 1}，第 ${p.chapterId} 章)\n${p.text}`).join("\n\n");
  return `【候選角色】\n${list}\n\n【參考文本】\n${refs}`;
}

/** 驗證 AI 的回答：id 必須在候選組內、至少兩個、依據必須在參考文本裡。 */
export function verifyClassification(
  answer: z.infer<typeof classifySchema>,
  knownIds: ReadonlySet<string>,
  passages: readonly Passage[],
): { groups: string[][]; groupEvidence: string[]; rejected: RejectedGroup[] } {
  const haystack = passages.map((p) => p.text).join("\n");
  const groups: string[][] = [];
  const groupEvidence: string[] = [];
  const rejected: RejectedGroup[] = [];
  for (const entry of answer.same) {
    const ids = [...new Set(entry.ids)];
    if (ids.some((id) => !knownIds.has(id))) rejected.push({ ids, reason: "unknown-id" });
    else if (ids.length < 2) rejected.push({ ids, reason: "too-few" });
    else if (!quoteIn(haystack, entry.evidence)) rejected.push({ ids, reason: "evidence-not-found" });
    else {
      groups.push(ids);
      groupEvidence.push(entry.evidence);
    }
  }
  return { groups, groupEvidence, rejected };
}

export interface ClassifyResult {
  groups: string[][];
  /** groups 每一組的原文依據（同一個順序） */
  groupEvidence: string[];
  rejected: RejectedGroup[];
  usage: Usage;
}

export async function classifyGroup(
  deps: StepDeps,
  args: { characters: readonly Character[]; passages: readonly Passage[] } & CallOptions,
): Promise<ClassifyResult> {
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildClassifyMessage(args.characters, args.passages) }],
    output: { type: "json", schema: classifySchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("classify-characters", args),
  });
  const answer = classifySchema.parse(result.object);
  const verified = verifyClassification(answer, new Set(args.characters.map((c) => c.id)), args.passages);
  return { ...verified, usage: result.usage };
}
