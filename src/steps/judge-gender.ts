import { z } from "zod";
import type { Character, Gender } from "../core/glossary";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 合併的當下：要併在一起的兩邊，性別一邊是男、一邊是女。
// 拿「這次合併的原文依據」判斷：真的是同一個人嗎？是的話，合併之後該用哪個性別（例如角色中途變性或換了身體）。
// 判斷是不同人就不合併。給它看的只有兩邊的叫法與性別，加上那一句依據，份量很小。

export const judgeGenderSchema = z
  .object({
    same: z.enum(["yes", "no", "unclear"]),
    gender: z.enum(["male", "female", "unknown"]),
    note: z.string(),
  })
  .strict();

export type JudgeGenderAnswer = z.infer<typeof judgeGenderSchema>;

/** 每一邊最多列幾個叫法（叫法很多時只列前面的，加上總數） */
export const MAX_FORMS_PER_SIDE = 8;

const genderName = (g: Gender) => (g === "male" ? "男" : g === "female" ? "女" : "不明");

function describeSide(character: Character): string {
  const shown = character.forms.slice(0, MAX_FORMS_PER_SIDE);
  const forms = shown.map((f) => `${f.source}（第 ${f.firstChapter} 章起）`).join("、");
  const more = character.forms.length > shown.length ? `…等共 ${character.forms.length} 個叫法` : "";
  return `[${character.id}] 性別：${genderName(character.gender)}｜叫法：${forms}${more}`;
}

/** 要合併的各邊（叫法與性別）與這次合併的原文依據 */
export function buildGenderMessage(sides: readonly Character[], evidence: string): string {
  return [`【要合併的各邊】\n${sides.map(describeSide).join("\n")}`, `【合併的原文依據】\n${evidence.trim()}`].join("\n\n");
}

/** 兩邊以上、而且有確定是男的、也有確定是女的：合併的當下性別衝突 */
export function hasGenderConflictAmong(sides: readonly Pick<Character, "gender">[]): boolean {
  return sides.some((c) => c.gender === "male") && sides.some((c) => c.gender === "female");
}

/** 不是同一個人（no）時不用性別；看不出來（unclear）時性別也當成不明；說明去掉前後空白 */
export function verifyGenderAnswer(answer: JudgeGenderAnswer): { same: JudgeGenderAnswer["same"]; gender: Gender; note: string } {
  return {
    same: answer.same,
    gender: answer.same === "yes" ? answer.gender : "unknown",
    note: answer.note.trim(),
  };
}

export interface JudgeGenderResult {
  same: JudgeGenderAnswer["same"];
  gender: Gender;
  note: string;
  usage: Usage;
}

export async function judgeGender(
  deps: StepDeps,
  args: { sides: readonly Character[]; evidence: string } & CallOptions,
): Promise<JudgeGenderResult> {
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildGenderMessage(args.sides, args.evidence) }],
    output: { type: "json", schema: judgeGenderSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("judge-gender", args),
  });
  return { ...verifyGenderAnswer(judgeGenderSchema.parse(result.object)), usage: result.usage };
}
