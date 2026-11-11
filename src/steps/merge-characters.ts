import { z } from "zod";
import type { ChapterItem } from "../core/chapter";
import { type Character, findHits } from "../core/glossary";
import { itemsText, quoteIn, textLines } from "../core/text";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./extract-glossary";

// 流程三：讀一個小塊的前後文，補上模糊配對找不到的歸組，並判斷性別。
// 只有文本明確寫出來才算，不確定就不回報；每一筆都要附原文依據，程式檢查依據真的在這個小塊裡。

export const mergeSchema = z
  .object({
    same: z.array(z.object({ ids: z.array(z.string()), evidence: z.string() }).strict()),
    genders: z.array(
      z.object({ id: z.string(), gender: z.enum(["male", "female"]), evidence: z.string() }).strict(),
    ),
  })
  .strict();

export interface RejectedClaim {
  kind: "same" | "gender";
  ids: string[];
  reason: "unknown-id" | "too-few" | "evidence-not-found";
}

export interface MergeAnswer {
  groups: string[][];
  /** groups 每一組的原文依據（同一個順序） */
  groupEvidence: string[];
  genders: { id: string; gender: "male" | "female"; evidence: string }[];
  rejected: RejectedClaim[];
}

/** 這個小塊裡出現的角色（任一個叫法出現就算）。 */
export function charactersInChunk(
  glossary: Parameters<typeof findHits>[0],
  items: readonly ChapterItem[],
): { character: Character; presentForms: string[] }[] {
  return findHits(glossary, itemsText(items)).characters;
}

export function buildMergeMessage(
  present: readonly { character: Character; presentForms: string[] }[],
  items: readonly ChapterItem[],
): string {
  const list = present
    .map(({ character, presentForms }) => {
      const forms = character.forms.map((f) => f.source).join("、");
      const here = presentForms.join("、");
      const gender = character.gender === "unknown" ? "不明" : character.gender === "male" ? "男（推測）" : "女（推測）";
      return `[${character.id}] 叫法：${forms}｜這段出現：${here}｜目前性別：${gender}`;
    })
    .join("\n");
  const body = textLines(items).map((line) => {
    const item = items[line.index] as ChapterItem;
    return "title" in item ? `[標題] ${line.text}` : line.text;
  });
  return `【這段文本裡出現的角色】\n${list}\n\n【文本】\n${body.join("\n\n")}`;
}

export function verifyMerge(
  answer: z.infer<typeof mergeSchema>,
  knownIds: ReadonlySet<string>,
  text: string,
): MergeAnswer {
  const groups: string[][] = [];
  const groupEvidence: string[] = [];
  const genders: MergeAnswer["genders"] = [];
  const rejected: RejectedClaim[] = [];

  for (const entry of answer.same) {
    const ids = [...new Set(entry.ids)];
    if (ids.some((id) => !knownIds.has(id))) rejected.push({ kind: "same", ids, reason: "unknown-id" });
    else if (ids.length < 2) rejected.push({ kind: "same", ids, reason: "too-few" });
    else if (!quoteIn(text, entry.evidence)) rejected.push({ kind: "same", ids, reason: "evidence-not-found" });
    else {
      groups.push(ids);
      groupEvidence.push(entry.evidence);
    }
  }
  for (const entry of answer.genders) {
    if (!knownIds.has(entry.id)) rejected.push({ kind: "gender", ids: [entry.id], reason: "unknown-id" });
    else if (!quoteIn(text, entry.evidence)) rejected.push({ kind: "gender", ids: [entry.id], reason: "evidence-not-found" });
    else genders.push(entry);
  }
  return { groups, groupEvidence, genders, rejected };
}

export interface MergeResult extends MergeAnswer {
  usage: Usage;
}

/** 這個小塊沒有任何角色出現時不呼叫 AI，回傳 undefined。 */
export async function judgeChunk(
  deps: StepDeps,
  args: {
    glossary: Parameters<typeof findHits>[0];
    items: readonly ChapterItem[];
  } & CallOptions,
): Promise<MergeResult | undefined> {
  const present = charactersInChunk(args.glossary, args.items);
  if (present.length === 0) return undefined;

  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildMergeMessage(present, args.items) }],
    output: { type: "json", schema: mergeSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("merge-characters", args),
  });
  const answer = mergeSchema.parse(result.object);
  const verified = verifyMerge(answer, new Set(present.map((p) => p.character.id)), itemsText(args.items));
  return { ...verified, usage: result.usage };
}
