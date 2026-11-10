import { z } from "zod";
import type { Character, Gender, Glossary } from "../core/glossary";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 流程三之後：性別證據互相衝突（男女票都有）的角色，多問一次，判斷是哪一種情況、現在該用哪個性別。
// 常見的情況：角色中途變性或換身體、合併時把同姓的另一個人併了進來、或真的看不出來。
// 給它看的內容有上限（不隨章數、叫法數增加）：票數、少數那一邊的證據（附前後文）、多數那一邊的代表，以及上一次的判斷。

export const judgeGenderSchema = z
  .object({
    situation: z.enum(["changed", "mixed-up", "unclear"]),
    gender: z.enum(["male", "female", "unknown"]),
    note: z.string(),
  })
  .strict();

export type JudgeGenderAnswer = z.infer<typeof judgeGenderSchema>;

const label = (g: "male" | "female") => (g === "male" ? "男" : "女");

/** 少數那一邊最多給幾條（超過就取最早和最近各一半） */
export const MAX_MINORITY_EVIDENCE = 6;

const byChapter = (a: { chapter: string }, b: { chapter: string }) =>
  a.chapter.localeCompare(b.chapter, undefined, { numeric: true });

type Evidence = Character["genderEvidence"][number];
export type SelectedEvidence = Evidence & { role: "minority" | "earliest" | "latest" };

/**
 * 給判斷看的性別證據，數量有上限：
 * - 少數那一邊（票數少的）每條都給（最多 MAX_MINORITY_EVIDENCE 條，超過取最早與最近各一半），各附前後各一段；
 * - 多數那一邊只給最早和最近各一條，其餘只有票數；
 * - 票數一樣多時兩邊都算少數。
 * 回傳依章節排序。
 */
export function selectGenderEvidence(character: Pick<Character, "genderVotes" | "genderEvidence">): SelectedEvidence[] {
  const { male, female } = character.genderVotes;
  const minority: ("male" | "female")[] = male === female ? ["male", "female"] : male < female ? ["male"] : ["female"];
  const selected: SelectedEvidence[] = [];
  for (const side of ["male", "female"] as const) {
    const list = character.genderEvidence.filter((e) => e.gender === side).sort(byChapter);
    if (minority.includes(side)) {
      const half = Math.floor(MAX_MINORITY_EVIDENCE / 2);
      const kept = list.length <= MAX_MINORITY_EVIDENCE ? list : [...list.slice(0, half), ...list.slice(list.length - half)];
      selected.push(...kept.map((e) => ({ ...e, role: "minority" as const })));
    } else if (list.length > 0) {
      selected.push({ ...(list[0] as Evidence), role: "earliest" });
      if (list.length > 1) selected.push({ ...(list[list.length - 1] as Evidence), role: "latest" });
    }
  }
  return selected.sort(byChapter);
}

const roleLabel = { minority: "少數方", earliest: "多數方・最早", latest: "多數方・最近" } as const;
const genderName = (g: Gender) => (g === "male" ? "男" : g === "female" ? "女" : "不明");

/** 角色的票數、挑出來的衝突證據（附前後文），以及上一次的判斷（如果有） */
export function buildGenderMessage(character: Character): string {
  const { male, female } = character.genderVotes;
  const evidence = selectGenderEvidence(character)
    .map((e) =>
      [
        `[第 ${e.chapter} 章｜${label(e.gender)}｜${roleLabel[e.role]}] ${e.quote}`,
        e.before ? `  前一段：${e.before}` : null,
        e.after ? `  後一段：${e.after}` : null,
      ]
        .filter((line) => line !== null)
        .join("\n"),
    )
    .join("\n");
  const parts = [
    `【角色】${character.id}（共 ${character.forms.length} 個叫法）`,
    `【票數】男 ${male}、女 ${female}`,
    `【性別證據】少數那一邊全部列出，多數那一邊只列最早和最近各一條；依章節排序\n${evidence || "（沒有記錄依據）"}`,
  ];
  const judgment = character.genderJudgment;
  if (judgment) {
    const gained = `之後新增：男 ${male - judgment.votes.male}、女 ${female - judgment.votes.female}`;
    parts.push(
      `【上一次的判斷】性別：${genderName(judgment.gender)}；說明：${judgment.note}\n（判斷當時票數：男 ${judgment.votes.male}、女 ${judgment.votes.female}；${gained}）`,
    );
  }
  return parts.join("\n\n");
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
