import { z } from "zod";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./step";
import { isUntranslatedKorean } from "./translate-text";

// 複查流程（文檔 05 §6.5）。整章翻完之後：
// 1. 挑：只看譯文，挑出意思可能有問題的段落。只挑不改，多挑沒關係，漏掉才沒機會改。
// 2. 改：每個挑出來的段落各問一次，附整個大塊的原文與譯文，對照原文檢查並修改。

/** 同一個大塊挑幾次，挑到的合在一起（每次挑的差很多，只挑一次會漏）。 */
export const PICK_ROUNDS = 2;

export interface ReviewLine {
  index: number;
  source: string;
  translation: string;
}

export interface Pick {
  index: number;
  /** 每次挑到它的理由 */
  reasons: string[];
}

// ---------- 挑 ----------

export const pickSchema = z
  .object({ recheck: z.array(z.object({ index: z.number().int(), why: z.string() }).strict()) })
  .strict();

/** 只給譯文，不給原文。 */
export function buildPickMessage(lines: readonly ReviewLine[]): string {
  return `【译文】\n${lines.map((l) => `[${l.index}] ${l.translation}`).join("\n")}`;
}

/** 把幾次挑的合在一起，依段落順序；不在這個大塊裡的編號丟掉。 */
export function mergePicks(rounds: readonly z.infer<typeof pickSchema>["recheck"][], lines: readonly ReviewLine[]): Pick[] {
  const reasons = new Map<number, string[]>(lines.map((l) => [l.index, []]));
  const picked = new Set<number>();
  for (const { index, why } of rounds.flat()) {
    const list = reasons.get(index);
    if (!list) continue;
    picked.add(index);
    const reason = why.trim();
    if (reason !== "" && !list.includes(reason)) list.push(reason);
  }
  return lines.flatMap((l) => (picked.has(l.index) ? [{ index: l.index, reasons: reasons.get(l.index) ?? [] }] : []));
}

/** 沒有段落時不呼叫 AI，回傳 undefined。 */
export async function pickDoubtful(
  deps: StepDeps,
  args: { lines: readonly ReviewLine[] } & CallOptions,
): Promise<{ picks: Pick[]; usage: Usage[] } | undefined> {
  if (args.lines.length === 0) return undefined;
  const rounds: z.infer<typeof pickSchema>["recheck"][] = [];
  const usage: Usage[] = [];
  for (let round = 0; round < PICK_ROUNDS; round++) {
    const result = await deps.model.generate({
      system: deps.systemPrompt,
      messages: [{ role: "user", content: buildPickMessage(args.lines) }],
      output: { type: "json", schema: pickSchema },
      ...(args.signal && { signal: args.signal }),
      meta: callMeta("pick-doubtful", args),
    });
    rounds.push(pickSchema.parse(result.object).recheck);
    usage.push(result.usage);
  }
  return { picks: mergePicks(rounds, args.lines), usage };
}

// ---------- 改 ----------

export const fixSchema = z.object({ meaning: z.string(), text: z.string() }).strict();

/** 整個大塊放前面、要改的段落放最後：同一個大塊的每次請求開頭都一樣，伺服器可以重用。 */
export function buildFixMessage(lines: readonly ReviewLine[], target: ReviewLine, reasons: readonly string[]): string {
  const all = lines.map((l) => `[${l.index}]\n原文：${l.source}\n译文：${l.translation}`).join("\n\n");
  return [
    `【整体对照】\n\n${all}`,
    `【要检查并修改的段落】\n\n只改第 [${target.index}] 段：\n原文：${target.source}\n译文：${target.translation}`,
    ...(reasons.length > 0 ? [`复查时觉得的问题：${reasons.join("；")}`] : []),
  ].join("\n\n");
}

export interface FixResult {
  /** 採用的譯文；沒有採用修改時就是原本的譯文 */
  text: string;
  changed: boolean;
  /** 模型說這段原文在這裡的意思 */
  meaning: string;
  /** 模型給了不能用的譯文，維持原本的 */
  rejected?: "empty" | "untranslated";
  usage: Usage;
}

/** 空的、還是韓文的不採用；段落開頭的空白（例如留言的縮排）照原本的。 */
export function verifyFix(text: string, target: ReviewLine): Omit<FixResult, "meaning" | "usage"> {
  const trimmed = text.trim();
  const keep = { text: target.translation, changed: false };
  if (trimmed === "") return { ...keep, rejected: "empty" };
  if (isUntranslatedKorean(target.source, trimmed)) return { ...keep, rejected: "untranslated" };
  if (trimmed === target.translation.trim()) return keep;
  return { text: (/^\s*/.exec(target.translation)?.[0] ?? "") + trimmed, changed: true };
}

export async function fixParagraph(
  deps: StepDeps,
  args: { lines: readonly ReviewLine[]; target: ReviewLine; reasons: readonly string[] } & CallOptions,
): Promise<FixResult> {
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildFixMessage(args.lines, args.target, args.reasons) }],
    output: { type: "json", schema: fixSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("fix-translation", args),
  });
  const answer = fixSchema.parse(result.object);
  return { ...verifyFix(answer.text, args.target), meaning: answer.meaning, usage: result.usage };
}
