import { randomUUID } from "node:crypto";
import {
  type ChapterAnalysis,
  type ChapterTerm,
  type PovSegment,
  type TempTerm,
  emptyAnalysis,
  startTranslate,
} from "../core/analysis";
import type { ChapterItem, TranslationItem } from "../core/chapter";
import { type ChunkLimits, DEFAULT_CHUNK_LIMITS, type IndexedItem, planChunks } from "../core/chunk";
import { type Glossary, isChapterDone } from "../core/glossary";
import { locateChapter } from "../core/novel";
import { TRANSLATION_STAGES, type TranslationStage } from "../core/stages";
import type { AnalysisStore } from "../ports/analysis-store";
import type { GlossaryStore } from "../ports/glossary-store";
import type { Usage } from "../ports/llm";
import { type NovelStore, NovelStoreError } from "../ports/novel-store";
import type { ReportStore } from "../ports/report-store";
import type { StepDeps } from "../steps/extract-glossary";
import {
  type AcceptedTempTerm,
  type PovNote,
  type RejectedPov,
  type RejectedTempTerm,
  analyzeChunk,
  limitTempTerms,
  mergeAdjacent,
} from "../steps/pretranslate";
import {
  CONTEXT_LINES,
  type Inconsistency,
  type RejectedChapterTerm,
  textEntries,
  translateTextChunk,
} from "../steps/translate-text";
import { type BilingualLine, translateTitles } from "../steps/translate-title";
import { PipelineError, StageFailedError } from "./process-chapter";

// 翻譯流程（文檔 05）：流程五（翻譯前分析）→ 流程六（翻譯正文）→ 流程七（翻譯標題）。
// 前提是這一章的詞表流程（一到四）已經完成。翻譯只讀詞表，不寫詞表。
// 各階段的結果與進度都存在這一章的分析檔。

export interface TranslationDeps {
  novels: NovelStore;
  glossaries: GlossaryStore;
  analyses: AnalysisStore;
  reports?: ReportStore;
  steps: { pretranslate: StepDeps; translateText: StepDeps; translateTitle: StepDeps };
  /** 大小塊的字元數上限；未指定用預設值（文檔 02） */
  limits?: Partial<ChunkLimits>;
}

export interface TranslationArgs {
  novelId: string;
  chapterId: string;
  signal?: AbortSignal;
  traceId?: string;
}

// ---------- 報告 ----------

export interface PretranslateReport {
  chunks: {
    chunk: number;
    range: { from: number; to: number };
    skipped: boolean;
    pov: PovSegment[];
    povRejected: RejectedPov[];
    povNotes: PovNote[];
    tempTerms: string[];
    tempTermsRejected: RejectedTempTerm[];
    /** 視角是空的而重問的次數 */
    retries: number;
  }[];
  /** 整章的視角（已合併相鄰相同的段落） */
  pov: PovSegment[];
  tempTerms: TempTerm[];
  /** 超過數量上限而沒收的 */
  overLimit: RejectedTempTerm[];
}

export interface TranslateTextReport {
  /** 這次從第幾個小塊開始（續跑時不是 0） */
  resumedFrom: number;
  totalChunks: number;
  chunks: {
    chunk: number;
    skipped: boolean;
    lines: number;
    chapterTerms: { source: string; translation: string }[];
    termsRejected: RejectedChapterTerm[];
    inconsistencies: Inconsistency[];
    retries: number;
  }[];
  /** 這章目前所有的章節術語 */
  chapterTerms: ChapterTerm[];
  /** 這章的暫時術語裡，到最後都沒有定下譯法的 */
  undecided: string[];
}

export interface TranslateTitleReport {
  /** 這章沒有標題，沒有呼叫 AI */
  skipped: boolean;
  /** 附上的前一章標題（原文） */
  previousTitles: string[];
  /** 附上的相關內文：段落編號、是否包含整句標題、BM25 分數 */
  related: { index: number; containsQuery: boolean; score: number }[];
  titles: { index: number; source: string; translation: string }[];
  retries: number;
}

export interface TranslationReport {
  novelId: string;
  chapterId: string;
  /** 之前已經完成、這次略過的階段 */
  alreadyCompleted: TranslationStage[];
  pretranslate?: PretranslateReport;
  translateText?: TranslateTextReport;
  translateTitle?: TranslateTitleReport;
  usage: Usage;
}

// ---------- 內部 ----------

interface Context {
  deps: TranslationDeps;
  novelId: string;
  chapterId: string;
  items: ChapterItem[];
  glossary: Glossary;
  /** 清單上的前一章（標題翻譯要用前一章的標題） */
  previousId: string | undefined;
  state: { analysis: ChapterAnalysis };
  usage: Usage;
  call: { signal?: AbortSignal; traceId?: string };
  runId: string;
}

function callFor(ctx: Context, stage: TranslationStage, index: number, total: number) {
  return {
    ...ctx.call,
    context: {
      novelId: ctx.novelId,
      chapterId: ctx.chapterId,
      stage,
      runId: ctx.runId,
      unitIndex: index,
      unitTotal: total,
    },
  };
}

function addUsage(total: Usage, u: Usage): void {
  total.inputTokens += u.inputTokens;
  total.outputTokens += u.outputTokens;
  if (u.cachedInputTokens !== undefined) total.cachedInputTokens = (total.cachedInputTokens ?? 0) + u.cachedInputTokens;
}

async function guard<T>(
  stage: TranslationStage,
  unit: { index: number; total: number },
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new StageFailedError(stage, unit, error);
  }
}

async function persist(ctx: Context): Promise<void> {
  await ctx.deps.analyses.save(ctx.novelId, ctx.state.analysis);
}

function limitsOf(deps: TranslationDeps): ChunkLimits {
  return { ...DEFAULT_CHUNK_LIMITS, ...deps.limits };
}

export function isTranslationStageDone(analysis: ChapterAnalysis | undefined, stage: TranslationStage): boolean {
  if (!analysis) return false;
  if (stage === "pretranslate") return analysis.pretranslate !== undefined;
  if (stage === "translate-text") return analysis.translate?.completedAt !== undefined;
  return analysis.title !== undefined;
}

function completedTranslationStages(analysis: ChapterAnalysis | undefined): TranslationStage[] {
  return TRANSLATION_STAGES.filter((s) => isTranslationStageDone(analysis, s));
}

// ---------- 流程五：翻譯前分析（大塊） ----------

async function runPretranslate(ctx: Context): Promise<PretranslateReport> {
  const plan = planChunks(ctx.items, limitsOf(ctx.deps));
  const report: PretranslateReport = { chunks: [], pov: [], tempTerms: [], overLimit: [] };
  const segments: PovSegment[] = [];
  const accepted: AcceptedTempTerm[] = [];

  for (const [index, big] of plan.big.entries()) {
    const range = { from: big.items[0]?.index ?? 0, to: big.items[big.items.length - 1]?.index ?? 0 };
    const previousPov = segments[segments.length - 1];
    const result = await guard("pretranslate", { index, total: plan.big.length }, () =>
      analyzeChunk(ctx.deps.steps.pretranslate, {
        glossary: ctx.glossary,
        entries: big.items,
        chapterItems: ctx.items,
        previousTempTerms: accepted.map((t) => t.source),
        ...(previousPov && { previousPov }),
        ...callFor(ctx, "pretranslate", index, plan.big.length),
      }),
    );
    if (!result) {
      report.chunks.push({
        chunk: index,
        range,
        skipped: true,
        pov: [],
        povRejected: [],
        povNotes: [],
        tempTerms: [],
        tempTermsRejected: [],
        retries: 0,
      });
      continue;
    }
    addUsage(ctx.usage, result.usage);
    segments.push(...result.segments);
    accepted.push(...result.tempTerms);
    report.chunks.push({
      chunk: index,
      range,
      skipped: false,
      pov: result.segments,
      povRejected: result.povRejected,
      povNotes: result.povNotes,
      tempTerms: result.tempTerms.map((t) => t.source),
      tempTermsRejected: result.tempTermsRejected,
      retries: result.retries,
    });
  }

  const limited = limitTempTerms(accepted);
  report.pov = mergeAdjacent(segments);
  report.tempTerms = limited.kept;
  report.overLimit = limited.dropped;

  ctx.state.analysis = {
    ...ctx.state.analysis,
    pretranslate: { completedAt: new Date().toISOString(), pov: report.pov, tempTerms: report.tempTerms },
  };
  await persist(ctx);
  return report;
}

// ---------- 流程六：翻譯（小塊，依序） ----------

/** 標題不在這個流程翻譯，留 null 給之後的標題流程；skip 原樣複製。 */
function toTranslatedItem(item: ChapterItem, text: string | undefined, index: number): TranslationItem {
  if ("skip" in item) return item;
  if ("title" in item) return { title: null };
  if (text === undefined) throw new Error(`第 ${index} 段沒有譯文`);
  return { paragraph: text };
}

async function runTranslateText(ctx: Context): Promise<TranslateTextReport> {
  const analysis = ctx.state.analysis;
  const pre = analysis.pretranslate;
  if (!pre) throw new PipelineError("要先完成 pretranslate，才能執行 translate-text", "stage-order");

  // 續跑時沿用第一次開始時的上限，小塊邊界才會一樣
  const progress = analysis.translate ?? startTranslate(limitsOf(ctx.deps));
  ctx.state.analysis = { ...analysis, translate: progress };
  const plan = planChunks(ctx.items, progress.limits);
  const chunks: IndexedItem[][] = plan.big.flatMap((big) => big.small);

  const report: TranslateTextReport = {
    resumedFrom: progress.chunksDone,
    totalChunks: chunks.length,
    chunks: [],
    chapterTerms: [],
    undecided: [],
  };

  for (let index = progress.chunksDone; index < chunks.length; index++) {
    const entries = chunks[index] as IndexedItem[];
    const previous = [...progress.lines]
      .sort((a, b) => a.index - b.index)
      .slice(-CONTEXT_LINES)
      .map((line) => {
        const item = ctx.items[line.index];
        const source = item && "paragraph" in item ? item.paragraph : "";
        return { source, translation: line.text };
      });

    const result = await guard("translate-text", { index, total: chunks.length }, () =>
      translateTextChunk(ctx.deps.steps.translateText, {
        glossary: ctx.glossary,
        entries,
        pov: pre.pov,
        tempTerms: pre.tempTerms,
        chapterTerms: progress.chapterTerms,
        previous,
        ...callFor(ctx, "translate-text", index, chunks.length),
      }),
    );

    if (!result) {
      progress.chunksDone = index + 1;
      await persist(ctx);
      report.chunks.push({ chunk: index, skipped: true, lines: 0, chapterTerms: [], termsRejected: [], inconsistencies: [], retries: 0 });
      continue;
    }
    addUsage(ctx.usage, result.usage);

    const fixed: { source: string; translation: string }[] = [];
    for (const term of result.chapterTerms) {
      // 先翻的先算
      if (progress.chapterTerms.some((c) => c.source === term.source)) continue;
      progress.chapterTerms.push({ ...term, chunk: index });
      fixed.push(term);
    }
    progress.lines.push(...result.lines);
    progress.chunksDone = index + 1;
    await persist(ctx);

    report.chunks.push({
      chunk: index,
      skipped: false,
      lines: result.lines.length,
      chapterTerms: fixed,
      termsRejected: result.termsRejected,
      inconsistencies: result.inconsistencies,
      retries: result.retries,
    });
  }

  // 全部完成：組成完整譯文（對齊檢查在 saveTranslation 裡）
  const byIndex = new Map(progress.lines.map((l) => [l.index, l.text]));
  const translated = ctx.items.map((item, i) => toTranslatedItem(item, byIndex.get(i), i));
  await ctx.deps.novels.saveTranslation(ctx.novelId, ctx.chapterId, translated);
  progress.completedAt = new Date().toISOString();
  await persist(ctx);

  report.chapterTerms = [...progress.chapterTerms];
  report.undecided = pre.tempTerms
    .filter((t) => !progress.chapterTerms.some((c) => c.source === t.source))
    .map((t) => t.source);
  return report;
}

// ---------- 流程七：翻譯標題（一章一次） ----------

/**
 * 前一章標題的原文與譯文。前一章有標題卻還沒翻譯時擋下來（第一章、前一章沒有標題時回傳空陣列）。
 */
async function previousTitles(deps: TranslationDeps, novelId: string, previousId: string | undefined): Promise<BilingualLine[]> {
  if (!previousId) return [];
  const source = await deps.novels.getSource(novelId, previousId);
  const titles = source.flatMap((item, index) => ("title" in item ? [{ index, source: item.title }] : []));
  if (titles.length === 0) return [];
  const translation = await deps.novels.getTranslation(novelId, previousId);
  const lines = titles.map((t) => {
    const item = translation?.[t.index];
    return { ...t, translation: item && "title" in item ? item.title : null };
  });
  if (lines.some((l) => l.translation === null)) {
    throw new PipelineError(`前一章（${previousId}）的標題還沒翻譯，要先翻譯它`, "previous-not-done");
  }
  return lines as BilingualLine[];
}

async function runTranslateTitle(ctx: Context): Promise<TranslateTitleReport> {
  const { analysis } = ctx.state;
  const pre = analysis.pretranslate;
  const progress = analysis.translate;
  if (!pre || !progress?.completedAt) {
    throw new PipelineError("要先完成：translate-text，才能執行 translate-title", "stage-order");
  }

  const previous = await previousTitles(ctx.deps, ctx.novelId, ctx.previousId);
  const titles = ctx.items.flatMap((item, index) => ("title" in item ? [{ index, text: item.title }] : []));
  const translatedByIndex = new Map(progress.lines.map((l) => [l.index, l.text]));
  const paragraphs = ctx.items.flatMap((item, index) => {
    const translation = translatedByIndex.get(index);
    return "paragraph" in item && translation !== undefined ? [{ index, source: item.paragraph, translation }] : [];
  });

  const result = await guard("translate-title", { index: 0, total: 1 }, () =>
    translateTitles(ctx.deps.steps.translateTitle, {
      glossary: ctx.glossary,
      titles,
      previousTitles: previous,
      paragraphs,
      tempTerms: pre.tempTerms,
      chapterTerms: progress.chapterTerms,
      ...callFor(ctx, "translate-title", 0, 1),
    }),
  );

  const lines = result?.lines ?? [];
  if (result) {
    addUsage(ctx.usage, result.usage);
    // 把譯文檔裡標題那幾格（null）換成譯文
    const current = await ctx.deps.novels.getTranslation(ctx.novelId, ctx.chapterId);
    if (!current) throw new Error(`第 ${ctx.chapterId} 章還沒有譯文檔`);
    const byIndex = new Map(lines.map((l) => [l.index, l.text]));
    const updated = current.map((item, i) => (byIndex.has(i) ? { title: byIndex.get(i) as string } : item));
    await ctx.deps.novels.saveTranslation(ctx.novelId, ctx.chapterId, updated);
  }
  ctx.state.analysis = { ...ctx.state.analysis, title: { completedAt: new Date().toISOString(), lines } };
  await persist(ctx);

  return {
    skipped: result === undefined,
    previousTitles: previous.map((p) => p.source),
    related: (result?.selected ?? []).map((s) => ({ index: s.index, containsQuery: s.containsQuery, score: s.score })),
    titles: lines.map((l) => ({ index: l.index, source: titles.find((t) => t.index === l.index)?.text ?? "", translation: l.text })),
    retries: result?.retries ?? 0,
  };
}

// ---------- 入口 ----------

interface Opened {
  glossary: Glossary;
  analysis: ChapterAnalysis | undefined;
  previousId: string | undefined;
}

async function open(deps: TranslationDeps, novelId: string, chapterId: string): Promise<Opened> {
  const manifest = await deps.novels.getManifest(novelId);
  const position = locateChapter(manifest, chapterId);
  if (!position) throw new NovelStoreError(`清單中找不到章節: ${chapterId}`, "not-found");
  const glossary = await deps.glossaries.get(novelId);
  const analysis = await deps.analyses.get(novelId, chapterId);
  return { glossary, analysis, previousId: position.previous?.id };
}

function assertGlossaryDone(glossary: Glossary, chapterId: string): void {
  if (!isChapterDone(glossary, chapterId)) {
    throw new PipelineError(`第 ${chapterId} 章的詞表流程（提取、分類、合併、譯名）還沒完成，不能翻譯`, "glossary-not-done");
  }
}

async function buildContext(deps: TranslationDeps, args: TranslationArgs, opened: Opened): Promise<Context> {
  const items = await deps.novels.getSource(args.novelId, args.chapterId);
  return {
    deps,
    novelId: args.novelId,
    chapterId: args.chapterId,
    items,
    glossary: opened.glossary,
    previousId: opened.previousId,
    state: { analysis: opened.analysis ?? emptyAnalysis(args.chapterId) },
    usage: { inputTokens: 0, outputTokens: 0 },
    call: { ...(args.signal && { signal: args.signal }), ...(args.traceId && { traceId: args.traceId }) },
    runId: randomUUID().slice(0, 8),
  };
}

async function executeStage(ctx: Context, stage: TranslationStage, report: TranslationReport): Promise<void> {
  let result: unknown;
  if (stage === "pretranslate") result = report.pretranslate = await runPretranslate(ctx);
  else if (stage === "translate-text") result = report.translateText = await runTranslateText(ctx);
  else result = report.translateTitle = await runTranslateTitle(ctx);
  await ctx.deps.reports?.save(ctx.novelId, ctx.chapterId, {
    stage,
    chapterId: ctx.chapterId,
    completedAt: new Date().toISOString(),
    report: result,
  });
}

/** 把這一章還沒完成的翻譯階段依序跑完（翻譯沒完成時從斷掉的小塊繼續）。 */
export async function processTranslation(deps: TranslationDeps, args: TranslationArgs): Promise<TranslationReport> {
  const opened = await open(deps, args.novelId, args.chapterId);
  assertGlossaryDone(opened.glossary, args.chapterId);
  const done = completedTranslationStages(opened.analysis);
  if (done.length === TRANSLATION_STAGES.length) {
    throw new PipelineError(`第 ${args.chapterId} 章已經翻譯完成`, "already-done");
  }
  // 標題要用前一章的標題譯文：先檢查，避免前面的階段跑完才在標題卡住
  if (!done.includes("translate-title")) await previousTitles(deps, args.novelId, opened.previousId);

  const ctx = await buildContext(deps, args, opened);
  const report: TranslationReport = {
    novelId: args.novelId,
    chapterId: args.chapterId,
    alreadyCompleted: done,
    usage: ctx.usage,
  };
  for (const stage of TRANSLATION_STAGES) {
    if (done.includes(stage)) continue;
    await executeStage(ctx, stage, report);
  }
  return report;
}

export interface RunTranslationStageArgs extends TranslationArgs {
  stage: TranslationStage;
  /** 這個階段已經完成過時，要明確表示重跑 */
  rerun?: boolean;
}

/**
 * 單獨跑一個翻譯階段。
 * - 這一章的詞表流程要先完成；translate-text 要先完成 pretranslate；translate-title 要先完成 translate-text，
 *   而且前一章的標題要已經翻譯。
 * - 已完成的要明確指定 rerun，且之後的階段不能有進度（要先重設）。
 * - translate-text 沒完成時再執行，就是從斷掉的小塊繼續；完成後重跑會從頭翻（章節術語也重新決定）。
 */
export async function runTranslationStage(
  deps: TranslationDeps,
  args: RunTranslationStageArgs,
): Promise<TranslationReport> {
  const { chapterId, stage } = args;
  const opened = await open(deps, args.novelId, chapterId);
  assertGlossaryDone(opened.glossary, chapterId);

  if (stage === "translate-text" && !isTranslationStageDone(opened.analysis, "pretranslate")) {
    throw new PipelineError("要先完成：pretranslate，才能執行 translate-text", "stage-order");
  }
  if (stage === "translate-title" && !isTranslationStageDone(opened.analysis, "translate-text")) {
    throw new PipelineError("要先完成：translate-text，才能執行 translate-title", "stage-order");
  }
  if (isTranslationStageDone(opened.analysis, stage)) {
    if (!args.rerun) {
      throw new PipelineError(`第 ${chapterId} 章的 ${stage} 已經完成；要重跑請明確指定 rerun`, "already-done");
    }
    if (stage === "pretranslate" && opened.analysis?.translate) {
      throw new PipelineError("translate-text 已經有進度；要先重設它，才能重跑 pretranslate", "later-stages-done");
    }
    if (stage === "translate-text" && opened.analysis?.title) {
      throw new PipelineError("translate-title 已經完成；要先重設它，才能重跑 translate-text", "later-stages-done");
    }
  }
  if (stage === "translate-title") await previousTitles(deps, args.novelId, opened.previousId);

  const ctx = await buildContext(deps, args, opened);
  if (stage === "translate-text" && isTranslationStageDone(opened.analysis, stage)) {
    // 完成後重跑：從頭翻
    const { translate: _old, ...rest } = ctx.state.analysis;
    ctx.state.analysis = rest;
  }
  const report: TranslationReport = {
    novelId: args.novelId,
    chapterId,
    alreadyCompleted: completedTranslationStages(opened.analysis).filter((s) => s !== stage),
    usage: ctx.usage,
  };
  await executeStage(ctx, stage, report);
  return report;
}

/**
 * 重設：這個階段和之後的階段一起清掉。pretranslate 刪除整個分析檔；translate-text 清翻譯進度、章節術語與標題翻譯；
 * translate-title 只清標題翻譯。已寫出的譯文檔不刪除，下次完成時覆蓋。
 */
export async function resetTranslationStage(
  deps: TranslationDeps,
  args: { novelId: string; chapterId: string; stage: TranslationStage },
): Promise<{ stages: TranslationStage[] }> {
  const { analysis } = await open(deps, args.novelId, args.chapterId);
  if (!analysis) return { stages: [] };
  if (args.stage === "pretranslate") {
    await deps.analyses.remove(args.novelId, args.chapterId);
    return { stages: [] };
  }
  const { translate, title: _title, ...rest } = analysis;
  const next = args.stage === "translate-title" && translate ? { ...rest, translate } : rest;
  await deps.analyses.save(args.novelId, next);
  return { stages: completedTranslationStages(next) };
}

/** 翻譯各階段目前的狀態。 */
export async function translationStatus(
  deps: TranslationDeps,
  args: { novelId: string; chapterId: string },
): Promise<{ stage: TranslationStage; completed: boolean; hasReport: boolean; progress?: { chunksDone: number } }[]> {
  const { analysis } = await open(deps, args.novelId, args.chapterId);
  return Promise.all(
    TRANSLATION_STAGES.map(async (stage) => {
      const completed = isTranslationStageDone(analysis, stage);
      const inProgress = stage === "translate-text" && analysis?.translate && !completed;
      return {
        stage,
        completed,
        hasReport: (await deps.reports?.get(args.novelId, args.chapterId, stage)) !== undefined,
        ...(inProgress && analysis?.translate && { progress: { chunksDone: analysis.translate.chunksDone } }),
      };
    }),
  );
}
