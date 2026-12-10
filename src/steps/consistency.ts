import { z } from "zod";
import type { Usage } from "../ports/llm";
import { type CallOptions, type StepDeps, callMeta } from "./step";

// 多章模式的用詞檢查（文檔 05 §9.5）。整段範圍一起翻好之後，以「詞」為單位看全部範圍：
// 1. 記錄：原文出現這個詞的段落，逐段記下譯文用什麼詞翻它（只記錄，不判斷）。
// 2. 初步判斷：看這個詞在範圍內的所有譯法（總表），放過不用統一的；
//    懷疑「指同一個東西時譯法不同會造成問題」的幾種譯法標出來，並決定統一用詞。
// 3. 逐段判斷：被標出的譯法，每段附前後文，判斷這一段是不是指同一個東西、要不要改成統一用詞。
// 最後由修改流程（revise-text）照標記修改。

// ---------- 1. 記錄 ----------

export const recordSchema = z
  .object({
    items: z.array(
      z
        .object({
          id: z.number().int(),
          /** 譯文裡翻這個詞的字串（逐字照抄）；沒有對應（意譯、省略）時是空陣列 */
          renderings: z.array(z.string()),
          /** 這個詞在這一段的字面意思，很短 */
          sense: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export interface RecordItem {
  source: string;
  translation: string;
}

export interface RecordInput {
  word: string;
  items: readonly RecordItem[];
}

export interface Recorded {
  /** 譯文裡實際出現的譯法；沒有對應時是空陣列 */
  renderings: string[];
  sense: string;
}

export interface RecordResult {
  /** 跟 items 一一對應；模型沒有回答的是 undefined */
  items: (Recorded | undefined)[];
  /** 模型回答了、但譯文裡找不到的譯法（不採用） */
  dropped: number;
  usage: Usage;
}

export function buildRecordMessage(input: RecordInput): string {
  const items = input.items.map((it, i) => `[${i + 1}]\n原文：${it.source}\n译文：${it.translation}`);
  return [`【要记录的词】\n${input.word}`, `【段落】\n${items.join("\n\n")}`].join("\n\n");
}

/** 譯法必須逐字出現在那一段的譯文裡，不是的丟掉；同一段重複的只留一個。 */
export function verifyRecord(answer: z.infer<typeof recordSchema>, input: RecordInput): Omit<RecordResult, "usage"> {
  const items: (Recorded | undefined)[] = input.items.map(() => undefined);
  let dropped = 0;
  for (const entry of answer.items) {
    const item = input.items[entry.id - 1];
    if (!item || items[entry.id - 1]) continue;
    const renderings: string[] = [];
    for (const raw of entry.renderings) {
      const r = raw.trim();
      if (r === "" || renderings.includes(r)) continue;
      if (!item.translation.includes(r)) {
        dropped++;
        continue;
      }
      renderings.push(r);
    }
    items[entry.id - 1] = { renderings, sense: entry.sense.trim() };
  }
  return { items, dropped };
}

export async function recordRenderings(deps: StepDeps, args: RecordInput & CallOptions): Promise<RecordResult | undefined> {
  if (args.items.length === 0) return undefined;
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildRecordMessage(args) }],
    output: { type: "json", schema: recordSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("record-renderings", args),
  });
  return { ...verifyRecord(recordSchema.parse(result.object), args), usage: result.usage };
}

// ---------- 2. 初步判斷 ----------

export const decideSchema = z
  .object({
    groups: z.array(
      z
        .object({
          /** 懷疑可能指同一個東西、譯法不同會造成問題的幾種譯法（編號） */
          ids: z.array(z.number().int()),
          /** 統一用詞的編號（必須是 ids 之一） */
          target: z.number().int(),
          reason: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export interface RenderingSummary {
  rendering: string;
  /** 用這個譯法的段落數 */
  count: number;
  /** 記錄時寫的字面意思（去重，多的在前） */
  senses: string[];
  /** 例句（原文＋譯文） */
  examples: readonly RecordItem[];
}

export interface DecideInput {
  word: string;
  renderings: readonly RenderingSummary[];
}

export interface Suspect {
  /** 懷疑的譯法（含統一用詞） */
  renderings: string[];
  target: string;
  reason: string;
}

export interface DecideResult {
  suspects: Suspect[];
  rejected: number;
  usage: Usage;
}

export function buildDecideMessage(input: DecideInput): string {
  const rows = input.renderings.map((r, i) => {
    const examples = r.examples.map((e) => `  - 原文：${e.source}\n    译文：${e.translation}`);
    return [`■ [${i + 1}] 「${r.rendering}」：${r.count} 段；意思：${r.senses.join("／") || "（未记录）"}`, ...examples].join("\n");
  });
  return [`【词】\n${input.word}`, `【这个词在范围内的所有译法】\n${rows.join("\n")}`].join("\n\n");
}

/** 編號要在總表內、至少兩種譯法、統一用詞是其中之一；同一個譯法只能出現在一組。 */
export function verifyDecide(answer: z.infer<typeof decideSchema>, input: DecideInput): Omit<DecideResult, "usage"> {
  const suspects: Suspect[] = [];
  const used = new Set<string>();
  let rejected = 0;
  for (const group of answer.groups) {
    const ids = [...new Set(group.ids)];
    const renderings = ids.map((id) => input.renderings[id - 1]?.rendering);
    const target = input.renderings[group.target - 1]?.rendering;
    if (
      renderings.some((r) => r === undefined) ||
      !target ||
      !ids.includes(group.target) ||
      ids.length < 2 ||
      renderings.some((r) => used.has(r as string))
    ) {
      rejected++;
      continue;
    }
    for (const r of renderings) used.add(r as string);
    suspects.push({ renderings: renderings as string[], target, reason: group.reason.trim() });
  }
  return { suspects, rejected };
}

export async function decideRenderings(deps: StepDeps, args: DecideInput & CallOptions): Promise<DecideResult | undefined> {
  if (args.renderings.length < 2) return undefined;
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildDecideMessage(args) }],
    output: { type: "json", schema: decideSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("decide-renderings", args),
  });
  return { ...verifyDecide(decideSchema.parse(result.object), args), usage: result.usage };
}

// ---------- 3. 逐段判斷 ----------

export const judgeSchema = z.object({ change: z.boolean(), reason: z.string() }).strict();

export interface JudgeInput {
  word: string;
  /** 這一段現在的譯法、統一用詞 */
  current: string;
  target: string;
  paragraph: RecordItem;
  /** 這一段前後的段落（原文＋譯文） */
  before: readonly RecordItem[];
  after: readonly RecordItem[];
  /** 用統一用詞的段落（離這一段最近的幾段） */
  references: readonly RecordItem[];
}

export interface JudgeResult {
  change: boolean;
  reason: string;
  usage: Usage;
}

export function buildJudgeMessage(input: JudgeInput): string {
  const lines = (items: readonly RecordItem[]) => items.map((e) => `原文：${e.source}\n译文：${e.translation}`).join("\n\n");
  const refs = input.references.map((e) => `- 原文：${e.source}\n  译文：${e.translation}`).join("\n");
  return [
    `【词】${input.word}`,
    `【这一段的译法】「${input.current}」　【统一用词】「${input.target}」`,
    `【参考：用「${input.target}」的段落】\n${refs || "（无）"}`,
    `【这一段的前文】\n${lines(input.before) || "（无）"}`,
    `【这一段】\n原文：${input.paragraph.source}\n译文：${input.paragraph.translation}`,
    `【这一段的后文】\n${lines(input.after) || "（无）"}`,
  ].join("\n\n");
}

export async function judgeRendering(deps: StepDeps, args: JudgeInput & CallOptions): Promise<JudgeResult> {
  const result = await deps.model.generate({
    system: deps.systemPrompt,
    messages: [{ role: "user", content: buildJudgeMessage(args) }],
    output: { type: "json", schema: judgeSchema },
    ...(args.signal && { signal: args.signal }),
    meta: callMeta("judge-rendering", args),
  });
  const answer = judgeSchema.parse(result.object);
  return { change: answer.change, reason: answer.reason.trim(), usage: result.usage };
}

// ---------- 修改後的確認 ----------

/**
 * 修改只能動到要改的那幾個詞附近：比對前後譯文，改動的範圍（扣掉相同的開頭、結尾）
 * 必須落在「原本那些譯法出現的位置」前後 margin 個字之內。
 */
export function changedNearOnly(before: string, after: string, currents: readonly string[], margin = 6): boolean {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  const changedFrom = start;
  const changedTo = before.length - end; // 原本譯文裡被改動的範圍 [changedFrom, changedTo)
  const spans: [number, number][] = [];
  for (const c of currents) {
    if (c === "") continue;
    for (let i = before.indexOf(c); i >= 0; i = before.indexOf(c, i + 1)) spans.push([i, i + c.length]);
  }
  if (spans.length === 0) return false;
  const lo = Math.min(...spans.map((s) => s[0])) - margin;
  const hi = Math.max(...spans.map((s) => s[1])) + margin;
  return changedFrom >= lo && changedTo <= hi;
}
