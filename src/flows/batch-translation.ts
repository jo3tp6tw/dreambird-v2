import { createHash, randomUUID } from "node:crypto";
import type { TranslatedLine } from "../core/analysis";
import { startTranslate } from "../core/analysis";
import type { TranslationItem } from "../core/chapter";
import { type IndexedItem, planChunks } from "../core/chunk";
import { mapLimit } from "../core/concurrency";
import { allWords } from "../core/glossary";
import { locateChapter } from "../core/novel";
import { TRANSLATION_STAGES, type TranslationStage } from "../core/stages";
import type { BatchCheckpointStore } from "../ports/batch-checkpoint-store";
import type { Usage } from "../ports/llm";
import { NovelStoreError } from "../ports/novel-store";
import type { Issue } from "../steps/check-consistency";
import {
  type Recorded,
  type RenderingSummary,
  changedNearOnly,
  decideRenderings,
  judgeRendering,
  recordRenderings,
} from "../steps/consistency";
import { PICK_ROUNDS } from "../steps/review-text";
import { reviseParagraph } from "../steps/revise-text";
import { TRANSLATE_CANDIDATES, type TranslateTextResult, contextAfter, contextBefore, translateTextChunk } from "../steps/translate-text";
import { type BilingualLine, translateTitleBatch } from "../steps/translate-title";
import {
  type BatchStageRecord,
  DEFAULT_BATCH_CONCURRENCY,
  MAX_BATCH_CONCURRENCY,
  type Phase,
  cached,
  newPhase,
  usageDiff,
} from "./batch-glossary";
import { PipelineError } from "./process-chapter";
import {
  type Context,
  type ParagraphCheck,
  type PovReport,
  type ReviewReport,
  type TranslateTextReport,
  type TranslateTitleReport,
  type TranslationDeps,
  type TranslationReport,
  addUsage,
  assertGlossaryDone,
  buildContext,
  callFor,
  completedTranslationStages,
  guard,
  open,
  paragraphKey,
  persist,
  previousTitles,
  runPov,
  runReviewText,
  sourceParagraphs,
  toTranslatedItem,
  translateLimitsOf,
} from "./translate-chapter";

// 多章翻譯流程（文檔 05 §8）：一段連續章節一起跑翻譯的各階段。
// - 視角：各章同時跑，章內大塊依序。
// - 正文：先翻初譯（各章同時跑，章內小塊依序，前文用這章前面小塊的初譯）；
//   全部初譯完成後才檢查用詞，以「詞」為單位看整個範圍（見 runConsistency），各步驟內全部同時送出。
//   沒有前文記憶（或請求指定不檢查）時跳過檢查，直接採用初譯。
// - 複查：各章同時跑，章內依序（挑完才逐段改），進度存在各章的分析檔。
// - 標題：每次 5 章一起翻（每章附最多 3 段相關內文），批與批之間依序。
// 前文記憶只存原文；用詞檢查用它找出「範圍內原文出現某個詞的所有段落」。

export interface TranslationBatchDeps extends TranslationDeps {
  checkpoints?: BatchCheckpointStore;
}

export interface TranslationBatchArgs {
  novelId: string;
  from: string;
  to: string;
  concurrency?: number;
  /**
   * 只重新檢查：範圍內的章節都已經有譯文時，拿現有譯文當初譯，不重翻，
   * 用多章模式的用詞檢查（runConsistency）看整個範圍、有問題的重寫，結果存回譯文。視角與標題不動。
   */
  recheck?: boolean;
  signal?: AbortSignal;
  traceId?: string;
}

export interface TranslationBatchReport {
  novelId: string;
  from: string;
  to: string;
  chapters: string[];
  ran: TranslationStage[];
  stages: BatchStageRecord[];
  concurrency: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  reports: TranslationReport[];
  reusedCalls: number;
  usage: Usage;
}

/** 標題每批幾章。 */
export const TITLE_BATCH_CHAPTERS = 5;

const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function processTranslationBatch(
  deps: TranslationBatchDeps,
  args: TranslationBatchArgs,
): Promise<TranslationBatchReport> {
  const { novelId, from, to } = args;
  const concurrency = args.concurrency ?? DEFAULT_BATCH_CONCURRENCY;
  const recheck = args.recheck === true;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_BATCH_CONCURRENCY) {
    throw new PipelineError(`concurrency 必須是 1～${MAX_BATCH_CONCURRENCY} 的整數：${concurrency}`, "batch-range");
  }
  const manifest = await deps.novels.getManifest(novelId);
  const start = locateChapter(manifest, from);
  const end = locateChapter(manifest, to);
  if (!start) throw new NovelStoreError(`清單中找不到章節: ${from}`, "not-found");
  if (!end) throw new NovelStoreError(`清單中找不到章節: ${to}`, "not-found");
  if (start.index > end.index) throw new PipelineError(`範圍不合法：${from} 在 ${to} 之後`, "batch-range");
  const chapterIds = manifest.chapters.slice(start.index, end.index + 1).map((c) => c.id);

  const opened = await Promise.all(chapterIds.map((id) => open(deps, novelId, id)));
  for (const [i, id] of chapterIds.entries()) {
    assertGlossaryDone((opened[i] as (typeof opened)[number]).glossary, id);
    const analysis = opened[i]?.analysis;
    if (analysis?.translate && !analysis.translate.completedAt) {
      throw new PipelineError(`第 ${id} 章的正文正在逐章翻譯中；要先用逐章流程完成或重設，才能用多章流程`, "batch-range");
    }
    if (recheck && !analysis?.translate?.completedAt) {
      throw new PipelineError(`第 ${id} 章還沒有譯文，不能只重新檢查`, "batch-range");
    }
  }
  const doneOf = opened.map((o) => completedTranslationStages(o.analysis));
  if (!recheck && doneOf.every((d) => d.length === TRANSLATION_STAGES.length)) {
    throw new PipelineError(`第 ${from}～${to} 章已經翻譯完成`, "already-done");
  }
  // 標題要接前一章的標題：範圍前一章的標題要先翻好
  const firstNeedingTitle = doneOf.findIndex((d) => !d.includes("translate-title"));
  if (!recheck && firstNeedingTitle === 0) await previousTitles(deps, novelId, opened[0]?.previousId);

  const runId = randomUUID().slice(0, 8);
  const call = { ...(args.signal && { signal: args.signal }), ...(args.traceId && { traceId: args.traceId }) };
  const contexts: Context[] = [];
  for (const [i, id] of chapterIds.entries()) {
    contexts.push(await buildContext(deps, { novelId, chapterId: id, ...call }, opened[i] as (typeof opened)[number], { runId }));
  }
  const reports: TranslationReport[] = contexts.map((ctx, i) => ({
    novelId,
    chapterId: ctx.chapterId,
    alreadyCompleted: doneOf[i] ?? [],
    usage: ctx.usage,
  }));
  const report: TranslationBatchReport = {
    novelId,
    from,
    to,
    chapters: chapterIds,
    ran: [],
    stages: [],
    concurrency,
    startedAt: new Date().toISOString(),
    reports,
    reusedCalls: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
  const totalUsage = (): Usage => {
    const sum: Usage = { inputTokens: 0, outputTokens: 0 };
    for (const ctx of contexts) addUsage(sum, ctx.usage);
    return sum;
  };
  const startedAll = Date.now();
  const saveReport = async (ctx: Context, stage: TranslationStage, result: unknown) =>
    deps.reports?.save(novelId, ctx.chapterId, {
      stage,
      chapterId: ctx.chapterId,
      completedAt: new Date().toISOString(),
      report: { ...(result as object), batch: { from, to, runId } },
    });

  for (const stage of TRANSLATION_STAGES) {
    if (recheck && stage !== "translate-text") continue;
    const pending = contexts.filter((_, i) => recheck || !(doneOf[i] ?? []).includes(stage));
    if (pending.length === 0) continue;
    const started = Date.now();
    const usageBefore = totalUsage();
    let phase: Phase = newPhase(undefined);
    let units = 0;
    let consistency: ConsistencyStats | undefined;

    if (stage === "pov") {
      const results = await mapLimit(pending, concurrency, async (ctx) => {
        phase.inFlight++;
        phase.peakInFlight = Math.max(phase.peakInFlight, phase.inFlight);
        try {
          return await runPov(ctx);
        } finally {
          phase.inFlight--;
        }
      });
      for (const [i, ctx] of pending.entries()) {
        const pov = results[i] as PovReport;
        units += pov.chunks.length;
        phase.modelCalls += pov.chunks.filter((c) => !c.skipped).length;
        (reports[contexts.indexOf(ctx)] as TranslationReport).pov = pov;
        await saveReport(ctx, stage, pov);
      }
      phase.callsDoneAt = Date.now();
    } else if (stage === "translate-text") {
      const outcome = await runTextPhase(deps, contexts, pending, concurrency, recheck);
      phase = outcome.phase;
      units = outcome.units;
      consistency = outcome.consistency;
      for (const [i, ctx] of pending.entries()) {
        const text = outcome.reports[i] as TranslateTextReport;
        (reports[contexts.indexOf(ctx)] as TranslationReport).translateText = text;
        await saveReport(ctx, stage, text);
      }
    } else if (stage === "review-text") {
      const results = await mapLimit(pending, concurrency, async (ctx) => {
        phase.inFlight++;
        phase.peakInFlight = Math.max(phase.peakInFlight, phase.inFlight);
        try {
          return await runReviewText(ctx);
        } finally {
          phase.inFlight--;
        }
      });
      for (const [i, ctx] of pending.entries()) {
        const review = results[i] as ReviewReport;
        units += review.chunks.length * PICK_ROUNDS + review.paragraphs.length;
        phase.modelCalls += review.calls;
        (reports[contexts.indexOf(ctx)] as TranslationReport).reviewText = review;
        await saveReport(ctx, stage, review);
      }
      phase.callsDoneAt = Date.now();
    } else {
      const outcome = await runTitlePhase(deps, pending);
      phase = outcome.phase;
      units = outcome.units;
      for (const [i, ctx] of pending.entries()) {
        const title = outcome.reports[i] as TranslateTitleReport;
        (reports[contexts.indexOf(ctx)] as TranslationReport).translateTitle = title;
        await saveReport(ctx, stage, title);
      }
    }

    report.ran.push(stage);
    report.reusedCalls += phase.reused;
    const finished = Date.now();
    report.stages.push({
      stage,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      callPhaseMs: (phase.callsDoneAt ?? finished) - started,
      units,
      modelCalls: phase.modelCalls,
      reused: phase.reused,
      skipped: Math.max(0, units - phase.modelCalls - phase.reused),
      peakInFlight: phase.peakInFlight,
      ...(consistency && { consistency: { ...consistency } }),
      usage: usageDiff(totalUsage(), usageBefore),
    });
  }

  report.usage = totalUsage();
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startedAll;
  return report;
}

// ---------- 正文：初譯 → 依序檢查 ----------

interface Draft {
  ctx: Context;
  chunks: IndexedItem[][];
  results: (TranslateTextResult | undefined)[];
  /** 初譯：段落編號 → 譯文 */
  lines: Map<number, string>;
  /** 每個小塊附了幾段前文、幾段後文 */
  context: { before: number; after: number }[];
}

async function runTextPhase(
  deps: TranslationBatchDeps,
  all: readonly Context[],
  pending: readonly Context[],
  concurrency: number,
  recheck = false,
): Promise<{ phase: Phase; units: number; reports: TranslateTextReport[]; consistency?: ConsistencyStats }> {
  const novelId = (pending[0] as Context).novelId;

  // ---- 1. 初譯：各章同時，章內小塊依序 ----
  const drafts: Draft[] = pending.map((ctx) => {
    const limits = translateLimitsOf(ctx.deps);
    const chunks = planChunks(ctx.items, limits).big.flatMap((big) => big.small);
    return { ctx, chunks, results: [], lines: new Map(), context: [] };
  });
  // 只重新檢查：現有譯文就是「初譯」，標題的譯文也先留著，寫出時原樣放回
  const savedTitles = new Map<Context, Map<number, TranslationItem>>();
  if (recheck) {
    for (const draft of drafts) {
      const saved = await deps.novels.getTranslation(novelId, draft.ctx.chapterId);
      if (!saved) throw new PipelineError(`第 ${draft.ctx.chapterId} 章找不到譯文`, "batch-range");
      const titles = new Map<number, TranslationItem>();
      for (const p of sourceParagraphs(draft.ctx.items)) {
        const item = saved[p.index];
        if (!item || !("paragraph" in item)) throw new PipelineError(`第 ${draft.ctx.chapterId} 章第 ${p.index} 段沒有譯文`, "batch-range");
        draft.lines.set(p.index, item.paragraph);
      }
      saved.forEach((item, i) => {
        if ("title" in item) titles.set(i, item);
      });
      savedTitles.set(draft.ctx, titles);
    }
  }
  const draftPhase = newPhase(
    recheck ? undefined : await deps.checkpoints?.open(
      novelId,
      "translate-text-draft",
      // 開關 verifier 後不沿用另一種方式翻的初譯
      hash({ ...(deps.steps.translateText.bestOf && { bestOf: TRANSLATE_CANDIDATES }), glossary: pending[0]?.glossary, chapters: drafts.map((d) => ({ id: d.ctx.chapterId, items: d.ctx.items, pov: d.ctx.state.analysis.pov, chunks: d.chunks.length })) }),
    ),
  );
  await mapLimit(recheck ? [] : drafts, concurrency, async (draft) => {
    const { ctx, chunks } = draft;
    const pov = ctx.state.analysis.pov;
    if (!pov) throw new PipelineError(`第 ${ctx.chapterId} 章要先完成 pov`, "stage-order");
    const paragraphs = sourceParagraphs(ctx.items);
    for (const [index, entries] of chunks.entries()) {
      const first = entries[0]?.index ?? 0;
      const last = entries[entries.length - 1]?.index ?? first;
      const previous = contextBefore(
        paragraphs.flatMap((p) => {
          const translation = draft.lines.get(p.index);
          return p.index < first && translation !== undefined ? [{ source: p.source, translation }] : [];
        }),
      );
      const following = contextAfter(paragraphs.filter((p) => p.index > last).map((p) => p.source));
      draft.context[index] = { before: previous.length, after: following.length };
      const { result, fresh } = await cached<TranslateTextResult | undefined>(draftPhase, `${ctx.chapterId}.${index}`, () =>
        guard("translate-text", { index, total: chunks.length }, () =>
          translateTextChunk(ctx.deps.steps.translateText, {
            glossary: ctx.glossary,
            entries,
            pov: pov.segments,
            previous,
            following,
            ...callFor(ctx, "translate-text", index, chunks.length),
          }),
        ),
      );
      if (result && fresh) addUsage(ctx.usage, result.usage);
      draft.results[index] = result;
      for (const line of result?.lines ?? []) draft.lines.set(line.index, line.text);
    }
  });
  const callsAfterDraft = draftPhase.modelCalls;

  // ---- 2. 用詞檢查：以詞為單位看整個範圍（記錄 → 初步判斷 → 逐段判斷 → 修改） ----
  const { memory, steps } = deps;
  const checkEnabled = Boolean(memory && steps.record && steps.decide && steps.judge && steps.revise);
  const accepted = new Map<string, ParagraphCheck>();
  const texts = new Map<string, { source: string; translation: string }>();
  const checkPhases: Phase[] = [];
  let consistency: ConsistencyStats | undefined;
  if (checkEnabled) {
    const outcome = await runConsistency(deps, drafts, concurrency, recheck);
    for (const [key, entry] of outcome.accepted) accepted.set(key, entry);
    for (const [key, text] of outcome.texts) texts.set(key, text);
    checkPhases.push(...outcome.phases);
    consistency = outcome.stats;
  }

  // ---- 3. 寫出：每章的最終譯文、分析檔進度、報告 ----
  const reports: TranslateTextReport[] = [];
  for (const draft of drafts) {
    const { ctx, chunks } = draft;
    const finalText = (index: number) => texts.get(paragraphKey(ctx.chapterId, index))?.translation ?? draft.lines.get(index);
    const lines: TranslatedLine[] = [...draft.lines.keys()]
      .sort((a, b) => a - b)
      .map((index) => ({ index, text: finalText(index) as string }));
    const byIndex = new Map(lines.map((l) => [l.index, l.text]));
    const titles = savedTitles.get(ctx);
    await ctx.deps.novels.saveTranslation(
      ctx.novelId,
      ctx.chapterId,
      ctx.items.map((item, i) => titles?.get(i) ?? toTranslatedItem(item, byIndex.get(i), i)),
    );
    ctx.state.analysis = {
      ...ctx.state.analysis,
      translate: { ...startTranslate(translateLimitsOf(ctx.deps)), chunksDone: chunks.length, lines, completedAt: new Date().toISOString() },
    };
    await persist(ctx);

    reports.push({
      resumedFrom: 0,
      totalChunks: chunks.length,
      check: checkEnabled ? "enabled" : "disabled",
      chunks: chunks.map((entries, chunk) => {
        const result = draft.results[chunk];
        const checked = entries.flatMap((e) => {
          const entry = accepted.get(paragraphKey(ctx.chapterId, e.index));
          return entry ? [entry] : [];
        });
        if (!result) {
          return { chunk, skipped: true, lines: 0, context: { before: 0, after: 0 }, inconsistencies: [], retries: 0, ...(checkEnabled && recheck && { checked }) };
        }
        return {
          chunk,
          skipped: false,
          lines: result.lines.length,
          context: draft.context[chunk] ?? { before: 0, after: 0 },
          inconsistencies: result.inconsistencies,
          retries: result.retries,
          ...(result.selection && { selection: result.selection }),
          ...(checkEnabled && { checked }),
        };
      }),
    });
  }

  const phase: Phase = {
    checkpoint: undefined,
    reused: draftPhase.reused + checkPhases.reduce((n, p) => n + p.reused, 0),
    modelCalls: callsAfterDraft + checkPhases.reduce((n, p) => n + p.modelCalls, 0),
    inFlight: 0,
    peakInFlight: Math.max(draftPhase.peakInFlight, ...checkPhases.map((p) => p.peakInFlight)),
    callsDoneAt: Date.now(),
  };
  await deps.checkpoints?.clear(novelId, "translate-text-draft");
  for (const stage of CONSISTENCY_STAGES) await deps.checkpoints?.clear(novelId, stage);
  return { phase, units: drafts.reduce((n, d) => n + d.chunks.length, 0), reports, ...(consistency && { consistency }) };
}

// ---------- 用詞檢查（多章模式）：以詞為單位看整個範圍 ----------
//
// 1. 記錄：前文記憶（Kiwi）切出的兩個字以上的名詞，用字串在範圍內的原文找出它出現的段落（出現兩段以上的詞才看），
//    每 RECORD_BATCH 段一次呼叫，
//    記下譯文用什麼字翻這個詞（只記錄，不判斷）。
// 2. 初步判斷：每個有兩種以上譯法的詞一次呼叫，看總表（每種譯法的段數、意思、例句），
//    放過不用統一的；懷疑「指同一個東西時譯法不同會造成問題」的幾種譯法標出來，並決定統一用詞。
// 3. 逐段判斷：被標出的譯法（不是統一用詞的那些），每段一次呼叫，附前後文與最近幾段用統一用詞的參考段落，
//    判斷這一段要不要改。
// 4. 修改：依段落彙整要改的地方，每段一次呼叫（revise-text）；程式確認改動只在那幾個詞附近才採用。
// 每一步內全部同時送出，步與步之間等一次；沒有相依鏈。

/** 記錄時每次呼叫幾段 */
export const RECORD_BATCH = 10;
/** 初步判斷時每種譯法附幾句例句 */
export const DECIDE_EXAMPLES = 2;
/** 逐段判斷時附前後各幾段（同一章內） */
export const JUDGE_CONTEXT = 2;
/** 逐段判斷時附幾段用統一用詞的參考段落（離這一段最近的） */
export const JUDGE_REFERENCES = 3;
/** 一次查前文記憶的段落數 */
const LOOKUP_BATCH = 100;
/** 只檢查幾個字以上的詞 */
export const MIN_WORD_CHARS = 2;

/** 原文裡詞表人名、術語所在的位置。 */
function glossarySpans(source: string, words: readonly string[]): [number, number][] {
  const spans: [number, number][] = [];
  for (const w of words) {
    if (w === "") continue;
    for (let i = source.indexOf(w); i >= 0; i = source.indexOf(w, i + 1)) spans.push([i, i + w.length]);
  }
  return spans;
}


const CONSISTENCY_STAGES = ["consistency-record", "consistency-decide", "consistency-judge", "consistency-revise"] as const;

export interface ConsistencyStats {
  /** 範圍內出現兩段以上、要記錄的詞 */
  words: number;
  /** 要記錄的（段落，詞） */
  occurrences: number;
  /** 記錄後找不到對應譯法的（意譯、省略） */
  unmatched: number;
  /** 有兩種以上譯法、做了初步判斷的詞 */
  decided: number;
  /** 初步判斷標出的組數 */
  suspects: number;
  /** 逐段判斷的段數（段落×詞） */
  judged: number;
  /** 判斷要改的（段落×詞） */
  marked: number;
  /** 修改後採用的段落 */
  revised: number;
  /** 修改沒有採用的段落（沒改到、改動超出範圍） */
  revisionRejected: number;
}

interface Para {
  key: string;
  ctx: Context;
  chunk: number;
  total: number;
  index: number;
  order: [number, number];
  /** 在整個範圍的閱讀順序中的位置 */
  pos: number;
  source: string;
  translation: string;
}

async function runConsistency(
  deps: TranslationBatchDeps,
  drafts: readonly Draft[],
  concurrency: number,
  recheck: boolean,
): Promise<{ accepted: Map<string, ParagraphCheck>; texts: Map<string, { source: string; translation: string }>; phases: Phase[]; stats: ConsistencyStats }> {
  const memory = deps.memory as NonNullable<TranslationBatchDeps["memory"]>;
  const steps = deps.steps as Required<TranslationBatchDeps["steps"]>;
  const first = drafts[0] as Draft;
  const novelId = first.ctx.novelId;
  const glossary = first.ctx.glossary;

  // 範圍內的段落，照閱讀順序
  const paras: Para[] = [];
  for (const draft of drafts) {
    const chunkOf = new Map<number, number>();
    draft.chunks.forEach((entries, chunk) => {
      for (const e of entries) chunkOf.set(e.index, chunk);
    });
    for (const p of sourceParagraphs(draft.ctx.items)) {
      const translation = draft.lines.get(p.index);
      if (translation === undefined) continue;
      paras.push({
        key: paragraphKey(draft.ctx.chapterId, p.index),
        ctx: draft.ctx,
        chunk: chunkOf.get(p.index) ?? 0,
        total: draft.chunks.length,
        index: p.index,
        order: [draft.ctx.chapterIndex, p.index],
        pos: paras.length,
        source: p.source,
        translation,
      });
    }
  }
  const stats: ConsistencyStats = { words: 0, occurrences: 0, unmatched: 0, decided: 0, suspects: 0, judged: 0, marked: 0, revised: 0, revisionRejected: 0 };
  const accepted = new Map<string, ParagraphCheck>();
  const texts = new Map<string, { source: string; translation: string }>();
  const fingerprint = hash({ glossary, recheck, paras: paras.map((p) => [p.key, p.source, p.translation]) });
  const [recordPhase, decidePhase, judgePhase, revisePhase] = (await Promise.all(
    CONSISTENCY_STAGES.map(async (stage) => newPhase(await deps.checkpoints?.open(novelId, stage, fingerprint))),
  )) as [Phase, Phase, Phase, Phase];
  const phases = [recordPhase, decidePhase, judgePhase, revisePhase];
  const last = paras[paras.length - 1];
  if (!last) return { accepted, texts, phases, stats };
  const tag = (value: unknown) => hash(value).slice(0, 16);
  const unitOf = (p: Para) => ({ index: p.chunk, total: p.total });

  // ---- 找出要檢查的詞與它出現的段落 ----
  // 詞：前文記憶（Kiwi）切出的名詞，只要兩個字以上的（單音節多半是切碎的片段或一詞多義的常用字）。
  // 段落：用字串在原文裡找，不看 Kiwi 的切法——同一個詞 Kiwi 有時切開、有時不切（例如 빨간약），
  // 只要有一處被完整切出來，就能找到它所有的出現。跟詞表的人名、術語重疊的位置不算。
  await guard("translate-text", { index: 0, total: 1 }, () =>
    memory.remember(
      novelId,
      paras.map((p) => ({ key: p.key, order: p.order, source: p.source })),
    ),
  );
  const excludeWords = allWords(glossary).map((w) => w.source);
  const lookupJobs: Para[][] = [];
  for (let i = 0; i < paras.length; i += LOOKUP_BATCH) lookupJobs.push(paras.slice(i, i + LOOKUP_BATCH));
  const lookups = await mapLimit(lookupJobs, Math.min(concurrency, 8), (job) =>
    guard("translate-text", { index: 0, total: 1 }, () =>
      memory.lookup(novelId, { sources: job.map((p) => p.source), before: [last.order[0] + 1, 0], excludeWords, top: 1 }),
    ),
  );
  const candidates = new Set<string>();
  for (const found of lookups.flat(2)) if ([...found.word].length >= MIN_WORD_CHARS) candidates.add(found.word);
  // 長的詞先佔位置：被包在較長候選詞裡的不算（게이트 裡的 게이、목소리 裡的 소리、이터널리셋 裡的 이터널）
  const byLength = [...candidates].sort((x, y) => y.length - x.length);
  const occurrences = new Map<string, Para[]>();
  for (const p of paras) {
    const taken = glossarySpans(p.source, excludeWords);
    const found = new Set<string>();
    for (const word of byLength) {
      for (let i = p.source.indexOf(word); i >= 0; i = p.source.indexOf(word, i + 1)) {
        const end = i + word.length;
        if (taken.some(([a, b]) => i < b && a < end)) continue;
        taken.push([i, end]);
        found.add(word);
      }
    }
    for (const word of found) {
      const list = occurrences.get(word) ?? [];
      list.push(p);
      occurrences.set(word, list);
    }
  }
  const words = [...occurrences].filter(([, list]) => list.length >= 2);
  stats.words = words.length;

  // ---- 1. 記錄 ----
  const recorded = new Map<string, Map<string, Recorded>>(); // 詞 → 段落 → 譯法
  const recordJobs = words.flatMap(([word, list]) => {
    const jobs: { word: string; part: number; items: Para[] }[] = [];
    for (let i = 0; i < list.length; i += RECORD_BATCH) jobs.push({ word, part: i / RECORD_BATCH, items: list.slice(i, i + RECORD_BATCH) });
    return jobs;
  });
  stats.occurrences = recordJobs.reduce((n, j) => n + j.items.length, 0);
  const recordResults = await mapLimit(recordJobs, concurrency, async (job) => {
    const owner = job.items[0] as Para;
    const { result, fresh } = await cached(recordPhase, `${tag(job.word)}.${job.part}`, () =>
      guard("translate-text", unitOf(owner), () =>
        recordRenderings(steps.record, {
          word: job.word,
          items: job.items.map((p) => ({ source: p.source, translation: p.translation })),
          ...callFor(owner.ctx, "translate-text", owner.chunk, owner.total),
        }),
      ),
    );
    if (result && fresh) addUsage(owner.ctx.usage, result.usage);
    return result;
  });
  recordJobs.forEach((job, j) => {
    const map = recorded.get(job.word) ?? new Map<string, Recorded>();
    recorded.set(job.word, map);
    job.items.forEach((p, i) => {
      const r = recordResults[j]?.items[i];
      if (r) map.set(p.key, r);
    });
  });

  // ---- 2. 初步判斷：每個有兩種以上譯法的詞 ----
  interface Summary extends RenderingSummary {
    paras: Para[];
  }
  const decideJobs: { word: string; summaries: Summary[] }[] = [];
  for (const [word, list] of words) {
    const map = recorded.get(word);
    const byRendering = new Map<string, { paras: Para[]; senses: Map<string, number> }>();
    for (const p of list) {
      const r = map?.get(p.key);
      if (!r) continue;
      if (r.renderings.length === 0) stats.unmatched++;
      for (const rendering of r.renderings) {
        const entry = byRendering.get(rendering) ?? { paras: [] as Para[], senses: new Map<string, number>() };
        entry.paras.push(p);
        if (r.sense) entry.senses.set(r.sense, (entry.senses.get(r.sense) ?? 0) + 1);
        byRendering.set(rendering, entry);
      }
    }
    if (byRendering.size < 2) continue;
    const summaries: Summary[] = [...byRendering]
      .map(([rendering, e]) => {
        const step = e.paras.length / DECIDE_EXAMPLES;
        const picks = [...new Set(Array.from({ length: Math.min(DECIDE_EXAMPLES, e.paras.length) }, (_, i) => Math.floor(i * step)))];
        return {
          rendering,
          count: e.paras.length,
          senses: [...e.senses].sort((a, b) => b[1] - a[1]).map(([s]) => s).slice(0, 5),
          examples: picks.map((i) => {
            const p = e.paras[i] as Para;
            return { source: p.source, translation: p.translation };
          }),
          paras: e.paras,
        };
      })
      .sort((a, b) => b.count - a.count);
    decideJobs.push({ word, summaries });
  }
  stats.decided = decideJobs.length;
  const decisions = await mapLimit(decideJobs, concurrency, async (job) => {
    const owner = (job.summaries[0] as Summary).paras[0] as Para;
    const { result, fresh } = await cached(decidePhase, tag(job.word), () =>
      guard("translate-text", unitOf(owner), () =>
        decideRenderings(steps.decide, {
          word: job.word,
          renderings: job.summaries.map(({ paras: _, ...s }) => s),
          ...callFor(owner.ctx, "translate-text", owner.chunk, owner.total),
        }),
      ),
    );
    if (result && fresh) addUsage(owner.ctx.usage, result.usage);
    return result;
  });

  // ---- 3. 逐段判斷：被標出、但不是統一用詞的譯法，每段一次 ----
  const neighbors = (p: Para, dir: -1 | 1) => {
    const out: { source: string; translation: string }[] = [];
    for (let i = p.pos + dir; out.length < JUDGE_CONTEXT && i >= 0 && i < paras.length; i += dir) {
      const q = paras[i] as Para;
      if (q.ctx !== p.ctx) break;
      out.push({ source: q.source, translation: q.translation });
    }
    return dir < 0 ? out.reverse() : out;
  };
  const judgeJobs: { word: string; current: string; target: string; reason: string; para: Para; references: Para[] }[] = [];
  decideJobs.forEach((job, j) => {
    for (const suspect of decisions[j]?.suspects ?? []) {
      stats.suspects++;
      const withTarget = job.summaries.find((s) => s.rendering === suspect.target)?.paras ?? [];
      for (const current of suspect.renderings) {
        if (current === suspect.target) continue;
        for (const para of job.summaries.find((s) => s.rendering === current)?.paras ?? []) {
          const references = withTarget
            .filter((q) => q !== para)
            .sort((a, b) => Math.abs(a.pos - para.pos) - Math.abs(b.pos - para.pos))
            .slice(0, JUDGE_REFERENCES)
            .sort((a, b) => a.pos - b.pos);
          judgeJobs.push({ word: job.word, current, target: suspect.target, reason: suspect.reason, para, references });
        }
      }
    }
  });
  stats.judged = judgeJobs.length;
  const judgements = await mapLimit(judgeJobs, concurrency, async (job) => {
    const { para } = job;
    const { result, fresh } = await cached(judgePhase, tag([job.word, para.key, job.current, job.target]), () =>
      guard("translate-text", unitOf(para), () =>
        judgeRendering(steps.judge, {
          word: job.word,
          current: job.current,
          target: job.target,
          paragraph: { source: para.source, translation: para.translation },
          before: neighbors(para, -1),
          after: neighbors(para, 1),
          references: job.references.map((q) => ({ source: q.source, translation: q.translation })),
          ...callFor(para.ctx, "translate-text", para.chunk, para.total),
        }),
      ),
    );
    if (result && fresh) addUsage(para.ctx.usage, result.usage);
    return result;
  });

  // ---- 4. 修改：同一段要改的地方一次改完 ----
  const marks = new Map<Para, Issue[]>();
  judgeJobs.forEach((job, j) => {
    const judged = judgements[j];
    if (!judged?.change) return;
    stats.marked++;
    const list = marks.get(job.para) ?? [];
    if (!list.some((i) => i.current === job.current)) {
      list.push({ source: job.word, current: job.current, previous: job.target, reason: judged.reason || job.reason });
    }
    marks.set(job.para, list);
  });
  const toRevise = [...marks].sort((a, b) => a[0].pos - b[0].pos);
  const revisions = await mapLimit(toRevise, concurrency, async ([para, issues]) => {
    const { result, fresh } = await cached(revisePhase, tag([para.key, issues]), () =>
      guard("translate-text", unitOf(para), () =>
        reviseParagraph(steps.revise, {
          source: para.source,
          translation: para.translation,
          issues,
          ...callFor(para.ctx, "translate-text", para.chunk, para.total),
        }),
      ),
    );
    if (result && fresh) addUsage(para.ctx.usage, result.usage);
    return result;
  });
  toRevise.forEach(([para, issues], i) => {
    const revision = revisions[i];
    if (!revision) return;
    let { text, changed } = revision;
    let rejected = revision.rejected as string | undefined;
    if (changed && !changedNearOnly(para.translation, text, issues.map((x) => x.current))) {
      text = para.translation;
      changed = false;
      rejected = "too-wide";
    }
    if (changed) {
      stats.revised++;
      texts.set(para.key, { source: para.source, translation: text });
    } else stats.revisionRejected++;
    accepted.set(para.key, {
      index: para.index,
      words: issues.map((x) => ({ word: x.source, past: [] })),
      issues,
      rejected: [],
      revision: {
        before: para.translation,
        after: text,
        changed,
        unresolved: changed ? revision.unresolved : issues.map((x) => x.source),
        ...(rejected && { rejected }),
      },
    });
  });
  for (const p of phases) p.callsDoneAt = Date.now();
  return { accepted, texts, phases, stats };
}

// ---------- 標題：每次 5 章一起翻 ----------

async function runTitlePhase(
  deps: TranslationBatchDeps,
  pending: readonly Context[],
): Promise<{ phase: Phase; units: number; reports: TranslateTitleReport[] }> {
  const novelId = (pending[0] as Context).novelId;
  const phase = newPhase(await deps.checkpoints?.open(novelId, "translate-title", hash({ range: pending.map((c) => c.chapterId) })));
  const reports = new Map<Context, TranslateTitleReport>();
  const batches: Context[][] = [];
  for (let i = 0; i < pending.length; i += TITLE_BATCH_CHAPTERS) batches.push(pending.slice(i, i + TITLE_BATCH_CHAPTERS));

  for (const [b, batch] of batches.entries()) {
    const first = batch[0] as Context;
    const previous = await previousTitles(deps, novelId, first.previousId);
    const chapters = batch.map((ctx) => {
      const lines = ctx.state.analysis.translate?.lines ?? [];
      const byIndex = new Map(lines.map((l) => [l.index, l.text]));
      const paragraphs: BilingualLine[] = ctx.items.flatMap((item, index) => {
        const translation = byIndex.get(index);
        return "paragraph" in item && translation !== undefined ? [{ index, source: item.paragraph, translation }] : [];
      });
      return {
        chapterId: ctx.chapterId,
        titles: ctx.items.flatMap((item, index) => ("title" in item ? [{ index, text: item.title }] : [])),
        paragraphs,
      };
    });
    const { result, fresh } = await cached(phase, `t${b}`, () =>
      guard("translate-title", { index: b, total: batches.length }, () =>
        translateTitleBatch(first.deps.steps.translateTitle, {
          glossary: first.glossary,
          previousTitles: previous,
          chapters,
          ...callFor(first, "translate-title", b, batches.length),
        }),
      ),
    );
    if (result && fresh) addUsage(first.usage, result.usage);

    for (const [i, ctx] of batch.entries()) {
      const done = result?.chapters[i];
      const lines = done?.lines ?? [];
      if (lines.length > 0) {
        const current = await deps.novels.getTranslation(novelId, ctx.chapterId);
        if (!current) throw new Error(`第 ${ctx.chapterId} 章還沒有譯文檔`);
        const byIndex = new Map(lines.map((l) => [l.index, l.text]));
        await deps.novels.saveTranslation(
          novelId,
          ctx.chapterId,
          current.map((item, k) => (byIndex.has(k) ? { title: byIndex.get(k) as string } : item)),
        );
      }
      ctx.state.analysis = { ...ctx.state.analysis, title: { completedAt: new Date().toISOString(), lines } };
      await persist(ctx);
      const titles = chapters[i]?.titles ?? [];
      reports.set(ctx, {
        skipped: lines.length === 0,
        previousTitles: i === 0 ? previous.map((p) => p.source) : [],
        related: (done?.selected ?? []).map((s) => ({ index: s.index, containsQuery: s.containsQuery, score: s.score })),
        titles: lines.map((l) => ({ index: l.index, source: titles.find((t) => t.index === l.index)?.text ?? "", translation: l.text })),
        retries: result?.retries ?? 0,
      });
    }
  }
  phase.callsDoneAt = Date.now();
  await deps.checkpoints?.clear(novelId, "translate-title");
  return { phase, units: batches.length, reports: pending.map((ctx) => reports.get(ctx) as TranslateTitleReport) };
}
