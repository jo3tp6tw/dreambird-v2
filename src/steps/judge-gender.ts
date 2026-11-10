import { z } from "zod";
import type { Character, Gender, Glossary } from "../core/glossary";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 流程三之後：性別證據互相衝突（男女票都有）的角色，多問一次，判斷是哪一種情況、現在該用哪個性別。
// 常見的情況：角色中途變性或換身體、合併時把同姓的另一個人併了進來、或真的看不出來。

export const judgeGenderSchema = z
  .object({
    situation: z.enum(["changed", "mixed-up", "unclear"]),
    gender: z.enum(["male", "female", "unknown"]),
    note: z.string(),
  })
  .strict();

export type JudgeGenderAnswer = z.infer<typeof judgeGenderSchema>;

const label = (g: "male" | "female") => (g === "male" ? "男" : "女");

/** 角色的叫法與依章節排好的性別證據 */
export function buildGenderMessage(character: Character): string {
  const forms = character.forms
    .map((f) => `${f.source}${f.translation ? `→${f.translation}` : ""}（第 ${f.firstChapter} 章起）`)
    .join("、");
  const evidence = [...character.genderEvidence]
    .sort((a, b) => a.chapter.localeCompare(b.chapter, undefined, { numeric: true }))
    .map((e) => `[第 ${e.chapter} 章] ${label(e.gender)}：${e.quote}`)
    .join("\n");
  return [
    `【角色】${character.id}`,
    `【叫法】${forms}`,
    `【票數】男 ${character.genderVotes.male}、女 ${character.genderVotes.female}`,
    `【性別證據（依章節排序）】\n${evidence || "（沒有記錄依據）"}`,
  ].join("\n\n");
}

/** situation 是 unclear 時一律當成不明；說明去掉前後空白 */
export function verifyGenderAnswer(answer: JudgeGenderAnswer): { situation: JudgeGenderAnswer["situation"]; gender: Gender; note: string } {
  return {
    situation: answer.situation,
    gender: answer.situation === "unclear" ? "unknown" : answer.gender,
    note: answer.note.trim(),
  };
}

export interface JudgeGenderResult {
  situation: JudgeGenderAnswer["situation"];
  gender: Gender;
  note: string;
  usage: Usage;
}

export async function judgeGender(
  deps: StepDeps,
  args: { glossary: Glossary; character: Character } & CallOptions,
): Promise<JudgeGenderResult> {
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildGenderMessage(args.character) }],
    output: { type: "json", schema: judgeGenderSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("judge-gender", args),
  });
  return { ...verifyGenderAnswer(judgeGenderSchema.parse(result.object)), usage: result.usage };
}
