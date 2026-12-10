import { randomUUID } from "node:crypto";
import { type ChapterAnalysis, type PovSegment, type ReviewProgress, type TranslatedLine, emptyAnalysis, startTranslate } from "../core/analysis";
import type { ChapterItem, TranslationItem } from "../core/chapter";
import { type ChunkLimits, DEFAULT_CHUNK_LIMITS, type IndexedItem, planChunks } from "../core/chunk";
import { type Glossary, allWords, isChapterDone } from "../core/glossary";
import { locateChapter } from "../core/novel";
import { TRANSLATION_STAGES, type TranslationStage } from "../core/stages";
import type { AnalysisStore } from "../ports/analysis-store";
import type { GlossaryStore } from "../ports/glossary-store";
import type { Usage } from "../ports/llm";
import { type NovelStore, NovelStoreError } from "../ports/novel-store";
import type { ReportStore } from "../ports/report-store";
import type { ParagraphOrder, WordLookup, WordMemory } from "../ports/word-memory";
import { type CheckWord, type Issue, type RejectedIssue, checkParagraph } from "../steps/check-consistency";
import { type ReviewLine, fixParagraph, pickDoubtful } from "../steps/review-text";
import { reviseParagraph } from "../steps/revise-text";
import type { StepDeps } from "../steps/step";
import { type PovNote, type RejectedPov, analyzePov, mergeAdjacent } from "../steps/pov";
import {
  type CandidateSelection,
  type Inconsistency,
  TRANSLATE_CHUNK_CHARS,
  type TranslateTextDeps,
  contextAfter,
  contextBefore,
  translateTextChunk,
} from "../steps/translate-text";
import { type BilingualLine, translateTitles } from "../steps/translate-title";
import { PipelineError, StageFailedError } from "./process-chapter";

// 翻譯流程（文檔 05）：視角 → 翻譯正文 → 複查 → 翻譯標題。
// 前提是這一章的詞表流程已經全部完成。翻譯只讀詞表，不寫詞表。
// 各階段的結果與進度都存在這一章的分析檔。

export interface TranslationDeps {
  novels: NovelStore;
  glossaries: GlossaryStore;
  analyses: AnalysisStore;
  reports?: ReportStore;
  steps: {
    pov: StepDeps;
    translateText: TranslateTextDeps;
    /** 複查：挑出可能翻錯的段落、逐段對照原文修改 */
    pick: StepDeps;
    fix: StepDeps;
    translateTitle: StepDeps;
    /** 檢查、修改：要跟前文記憶一起提供才會執行 */
    check?: StepDeps;
    revise?: StepDeps;
    /** 多章模式的用詞檢查：記錄譯法、初步判斷、逐段判斷（修改沿用 revise）；要跟前文記憶一起提供才會執行 */
    record?: StepDeps;
    decide?: StepDeps;
    judge?: StepDeps;
  };
  /** 前文記憶；有的話（而且有檢查、修改兩個步驟）翻譯後會檢查用詞是否跟前文一致，沒有就不檢查 */
  memory?: WordMemory;
  /**
   * 大小塊的字元數上限；未指定用預設值。
   * 視角、複查用大塊；翻譯正文用小塊，小塊沒指定時是 TRANSLATE_CHUNK_CHARS（比詞表流程的小塊小）。
   */
  limits?: Partial<ChunkLimits>;
}

export interface TranslationArgs {
  novelId: string;
  chapterId: string;
  signal?: AbortSignal;
  traceId?: string;
}

// ---------- 報告 ----------

export interface PovReport {
  chunks: {
    chunk: number;
    range: { from: number; to: number };
    skipped: boolean;
    pov: PovSegment[];
    povRejected: RejectedPov[];
    povNotes: PovNote[];
    /** 視角是空的而重問的次數 */
    retries: number;
  }[];
  /** 整章的視角（已合併相鄰相同的段落） */
  pov: PovSegment[];
}

/** 一個段落的檢查結果（只列出有查到前文的段落）。 */
export interface ParagraphCheck {
  index: number;
  /** 這一段裡在前文出現過的詞，以及拿來對照的前文段落 */
  words: { word: string; past: { key: string; similarity: number }[] }[];
  /** 通過程式確認的問題 */
  issues: Issue[];
  /** 模型回報、但沒有通過程式確認的 */
  rejected: RejectedIssue[];
  /** 有問題時的修改：修改前後的譯文、有沒有採用 */
  revision?: { before: string; after: string; changed: boolean; unresolved: string[]; rejected?: string };
}

export interface TranslateTextReport {
  /** 這次從第幾個小塊開始（續跑時不是 0） */
  resumedFrom: number;
  totalChunks: number;
  /** 有沒有做「跟前文對照用詞」的檢查（沒有設定前文記憶時是 disabled） */
  check: "enabled" | "disabled";
  chunks: {
    chunk: number;
    skipped: boolean;
    lines: number;
    /** 附了幾段前文、幾段後文 */
    context: { before: number; after: number };
    inconsistencies: Inconsistency[];
    retries: number;
    /** 翻多份再挑的紀錄（沒有設定 verifier 時沒有這個欄位） */
    selection?: CandidateSelection;
    /** 這個小塊裡有查到前文的段落（沒有檢查時沒有這個欄位） */
    checked?: ParagraphCheck[];
  }[];
}

export interface ReviewReport {
  /** 這次呼叫了幾次模型（續跑時不含之前的） */
  calls: number;
  /** 每個大塊挑出幾段 */
  chunks: { chunk: number; picked: number }[];
  /** 挑出來的段落：理由、修改前後的譯文 */
  paragraphs: (ReviewProgress["fixes"][number] & { source: string; reasons: string[] })[];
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
  pov?: PovReport;
  translateText?: TranslateTextReport;
  reviewText?: ReviewReport;
  translateTitle?: TranslateTitleReport;
  usage: Usage;
}

// ---------- 內部（多章翻譯流程 batch-translation.ts 共用） ----------

export interface Context {
  deps: TranslationDeps;
  novelId: string;
  chapterId: string;
  items: ChapterItem[];
  glossary: Glossary;
  /** 清單上的前一章（標題翻譯要用前一章的標題） */
  previousId: string | undefined;
  /** 這一章是清單上的第幾章（從 0 起），以及它之前的章節 */
  chapterIndex: number;
  earlierIds: string[];
  state: { analysis: ChapterAnalysis };
  usage: Usage;
  call: { signal?: AbortSignal; traceId?: string };
  runId: string;
}

export function callFor(ctx: Context, stage: TranslationStage, index: number, total: number) {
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

export function addUsage(total: Usage, u: Usage): void {
  total.inputTokens += u.inputTokens;
  total.outputTokens += u.outputTokens;
  if (u.cachedInputTokens !== undefined) total.cachedInputTokens = (total.cachedInputTokens ?? 0) + u.cachedInputTokens;
}

export async function guard<T>(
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

export async function persist(ctx: Context): Promise<void> {
  await ctx.deps.analyses.save(ctx.novelId, ctx.state.analysis);
}

function limitsOf(deps: TranslationDeps): ChunkLimits {
  return { ...DEFAULT_CHUNK_LIMITS, ...deps.limits };
}

/** 翻譯正文用的上限：小塊沒指定時用翻譯自己的預設值。 */
export function translateLimitsOf(deps: TranslationDeps): ChunkLimits {
  const limits = limitsOf(deps);
  return { ...limits, smallMaxChars: deps.limits?.smallMaxChars ?? Math.min(TRANSLATE_CHUNK_CHARS, limits.bigMaxChars) };
}

export function isTranslationStageDone(analysis: ChapterAnalysis | undefined, stage: TranslationStage): boolean {
  if (!analysis) return false;
  if (stage === "pov") return analysis.pov !== undefined;
  if (stage === "translate-text") return analysis.translate?.completedAt !== undefined;
  if (stage === "review-text") return analysis.review?.completedAt !== undefined;
  return analysis.title !== undefined;
}

export function completedTranslationStages(analysis: ChapterAnalysis | undefined): TranslationStage[] {
  return TRANSLATION_STAGES.filter((s) => isTranslationStageDone(analysis, s));
}

// ---------- 視角（大塊） ----------

export async function runPov(ctx: Context): Promise<PovReport> {
  const plan = planChunks(ctx.items, limitsOf(ctx.deps));
  const report: PovReport = { chunks: [], pov: [] };
  const segments: PovSegment[] = [];

  for (const [index, big] of plan.big.entries()) {
    const range = { from: big.items[0]?.index ?? 0, to: big.items[big.items.length - 1]?.index ?? 0 };
    const previousPov = segments[segments.length - 1];
    const result = await guard("pov", { index, total: plan.big.length }, () =>
      analyzePov(ctx.deps.steps.pov, {
        glossary: ctx.glossary,
        entries: big.items,
        ...(previousPov && { previousPov }),
        ...callFor(ctx, "pov", index, plan.big.length),
      }),
    );
    if (!result) {
      report.chunks.push({ chunk: index, range, skipped: true, pov: [], povRejected: [], povNotes: [], retries: 0 });
      continue;
    }
    addUsage(ctx.usage, result.usage);
    segments.push(...result.segments);
    report.chunks.push({
      chunk: index,
      range,
      skipped: false,
      pov: result.segments,
      povRejected: result.povRejected,
      povNotes: result.povNotes,
      retries: result.retries,
    });
  }

  report.pov = mergeAdjacent(segments);
  ctx.state.analysis = {
    ...ctx.state.analysis,
    pov: { completedAt: new Date().toISOString(), segments: report.pov },
  };
  await persist(ctx);
  return report;
}

// ---------- 翻譯正文（小塊，依序） ----------

/** 標題不在這個流程翻譯，留 null 給之後的標題流程；skip 原樣複製。 */
export function toTranslatedItem(item: ChapterItem, text: string | undefined, index: number): TranslationItem {
  if ("skip" in item) return item;
  if ("title" in item) return { title: null };
  if (text === undefined) throw new Error(`第 ${index} 段沒有譯文`);
  return { paragraph: text };
}

/** 這一章的正文段落（原文），依段落編號排序。 */
export function sourceParagraphs(items: readonly ChapterItem[]): { index: number; source: string }[] {
  return items.flatMap((item, index) => ("paragraph" in item ? [{ index, source: item.paragraph }] : []));
}

// ---------- 檢查與修改（翻完一個小塊之後） ----------

/** 每個詞最多對照幾段前文。 */
export const CHECK_TOP = 3;

export const paragraphKey = (chapterId: string, index: number): string => `${chapterId}#${index}`;

export interface Checker {
  memory: WordMemory;
  check: StepDeps;
  revise: StepDeps;
  /** 詞表裡的人名與術語：它們有固定譯名，不用對照前文 */
  excludeWords: string[];
  /** 已登記的前文：key → 原文與譯文（譯文只在這裡，不交給前文記憶） */
  texts: Map<string, { source: string; translation: string }>;
}

/**
 * 準備檢查：把前文（之前的章節已翻好的段落、這一章已完成的段落）登記到前文記憶。
 * 沒有設定前文記憶或檢查、修改步驟時回傳 undefined（不檢查）。
 */
async function startChecker(ctx: Context, done: readonly TranslatedLine[]): Promise<Checker | undefined> {
  const { memory, steps } = ctx.deps;
  if (!memory || !steps.check || !steps.revise) return undefined;

  const texts: Checker["texts"] = new Map();
  const paragraphs: { key: string; order: ParagraphOrder; source: string }[] = [];
  const add = (chapterId: string, chapterIndex: number, index: number, source: string, translation: string) => {
    const key = paragraphKey(chapterId, index);
    texts.set(key, { source, translation });
    paragraphs.push({ key, order: [chapterIndex, index], source });
  };

  for (const [chapterIndex, id] of ctx.earlierIds.entries()) {
    const translation = await ctx.deps.novels.getTranslation(ctx.novelId, id);
    if (!translation) continue; // 還沒翻譯的章節不是前文
    const source = await ctx.deps.novels.getSource(ctx.novelId, id);
    source.forEach((item, index) => {
      const translated = translation[index];
      if ("paragraph" in item && translated && "paragraph" in translated) add(id, chapterIndex, index, item.paragraph, translated.paragraph);
    });
  }
  for (const line of done) {
    const item = ctx.items[line.index];
    if (item && "paragraph" in item) add(ctx.chapterId, ctx.chapterIndex, line.index, item.paragraph, line.text);
  }

  await memory.remember(ctx.novelId, paragraphs);
  return { memory, check: steps.check, revise: steps.revise, excludeWords: allWords(ctx.glossary).map((w) => w.source), texts };
}

/**
 * 檢查一個剛翻好的小塊：每一段各查一次前文、各問一次模型，有問題的段落整句重寫。
 * 回傳（可能修改過的）譯文與檢查紀錄。對照的前文只到這個小塊開始之前。
 */
async function checkChunk(
  ctx: Context,
  checker: Checker,
  lines: readonly TranslatedLine[],
  unit: { index: number; total: number },
): Promise<{ lines: TranslatedLine[]; checked: ParagraphCheck[] }> {
  const paragraphs = lines.flatMap((line) => {
    const item = ctx.items[line.index];
    return item && "paragraph" in item ? [{ index: line.index, source: item.paragraph, translation: line.text }] : [];
  });
  const first = paragraphs[0];
  if (!first) return { lines: [...lines], checked: [] };

  const lookups = await checker.memory.lookup(ctx.novelId, {
    sources: paragraphs.map((p) => p.source),
    before: [ctx.chapterIndex, first.index],
    excludeWords: checker.excludeWords,
    top: CHECK_TOP,
  });

  const call = callFor(ctx, "translate-text", unit.index, unit.total);
  const revised = new Map<number, string>();
  const checked: ParagraphCheck[] = [];

  for (const [i, paragraph] of paragraphs.entries()) {
    const words = checkWords(checker, lookups[i] ?? []);
    if (words.length === 0) continue;
    const outcome = await checkOne(checker, paragraph, words, call);
    if (!outcome) continue;
    addUsage(ctx.usage, outcome.usage);
    if (outcome.entry.revision?.changed) revised.set(paragraph.index, outcome.entry.revision.after);
    checked.push(outcome.entry);
  }

  return { lines: lines.map((line) => ({ index: line.index, text: revised.get(line.index) ?? line.text })), checked };
}

/** 前文記憶查到的段落換成「原文＋譯文」（譯文取 checker.texts 目前的版本）；沒有譯文的前文略過。 */
export function checkWords(checker: Pick<Checker, "texts">, lookups: readonly WordLookup[]): CheckWord[] {
  return lookups.flatMap((lookup) => {
    const past = lookup.hits.flatMap((hit) => {
      const text = checker.texts.get(hit.key);
      return text ? [{ key: hit.key, ...text, similarity: hit.similarity }] : [];
    });
    return past.length > 0 ? [{ word: lookup.word, past }] : [];
  });
}

/** 檢查一段：問一次模型，有問題就整句重寫。回傳檢查紀錄與用量；模型沒有回應時是 undefined。 */
export async function checkOne(
  checker: Pick<Checker, "check" | "revise">,
  paragraph: { index: number; source: string; translation: string },
  words: CheckWord[],
  call: ReturnType<typeof callFor>,
): Promise<{ entry: ParagraphCheck; usage: Usage } | undefined> {
  const result = await checkParagraph(checker.check, { source: paragraph.source, translation: paragraph.translation, words, ...call });
  if (!result) return undefined;
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  addUsage(usage, result.usage);
  const entry: ParagraphCheck = {
    index: paragraph.index,
    words: words.map((w) => ({ word: w.word, past: w.past.map((p) => ({ key: p.key, similarity: p.similarity })) })),
    issues: result.issues,
    rejected: result.rejected,
  };
  const revision = await reviseParagraph(checker.revise, {
    source: paragraph.source,
    translation: paragraph.translation,
    issues: result.issues,
    ...call,
  });
  if (revision) {
    addUsage(usage, revision.usage);
    entry.revision = {
      before: paragraph.translation,
      after: revision.text,
      changed: revision.changed,
      unresolved: revision.unresolved,
      ...(revision.rejected && { rejected: revision.rejected }),
    };
  }
  return { entry, usage };
}

/** 這個小塊做完之後，它就成為後面小塊的前文。 */
async function rememberChunk(ctx: Context, checker: Checker, lines: readonly TranslatedLine[]): Promise<void> {
  const paragraphs = lines.flatMap((line) => {
    const item = ctx.items[line.index];
    if (!item || !("paragraph" in item)) return [];
    const key = paragraphKey(ctx.chapterId, line.index);
    checker.texts.set(key, { source: item.paragraph, translation: line.text });
    return [{ key, order: [ctx.chapterIndex, line.index] as const, source: item.paragraph }];
  });
  await checker.memory.remember(ctx.novelId, paragraphs);
}

async function runTranslateText(ctx: Context): Promise<TranslateTextReport> {
  const analysis = ctx.state.analysis;
  const pov = analysis.pov;
  if (!pov) throw new PipelineError("要先完成 pov，才能執行 translate-text", "stage-order");

  // 續跑時沿用第一次開始時的上限，小塊邊界才會一樣
  const progress = analysis.translate ?? startTranslate(translateLimitsOf(ctx.deps));
  ctx.state.analysis = { ...analysis, translate: progress };
  const plan = planChunks(ctx.items, progress.limits);
  const chunks: IndexedItem[][] = plan.big.flatMap((big) => big.small);
  const paragraphs = sourceParagraphs(ctx.items);

  // 檢查用的前文：之前的章節，加上這一章已經完成的小塊（續跑時）
  const checker = await guard("translate-text", { index: progress.chunksDone, total: chunks.length }, () =>
    startChecker(ctx, progress.lines),
  );
  const report: TranslateTextReport = {
    resumedFrom: progress.chunksDone,
    totalChunks: chunks.length,
    check: checker ? "enabled" : "disabled",
    chunks: [],
  };

  for (let index = progress.chunksDone; index < chunks.length; index++) {
    const entries = chunks[index] as IndexedItem[];
    const first = entries[0]?.index ?? 0;
    const last = entries[entries.length - 1]?.index ?? first;

    // 前文：這個小塊之前、這一章已經翻好的段落；後文：這個小塊之後的原文
    const done = new Map(progress.lines.map((l) => [l.index, l.text]));
    const previous = contextBefore(
      paragraphs.flatMap((p) => {
        const translation = done.get(p.index);
        return p.index < first && translation !== undefined ? [{ source: p.source, translation }] : [];
      }),
    );
    const following = contextAfter(paragraphs.filter((p) => p.index > last).map((p) => p.source));

    const result = await guard("translate-text", { index, total: chunks.length }, () =>
      translateTextChunk(ctx.deps.steps.translateText, {
        glossary: ctx.glossary,
        entries,
        pov: pov.segments,
        previous,
        following,
        ...callFor(ctx, "translate-text", index, chunks.length),
      }),
    );

    if (!result) {
      progress.chunksDone = index + 1;
      await persist(ctx);
      report.chunks.push({ chunk: index, skipped: true, lines: 0, context: { before: 0, after: 0 }, inconsistencies: [], retries: 0 });
      continue;
    }
    addUsage(ctx.usage, result.usage);

    // 翻譯 → 檢查 → 修改，三步都做完這個小塊才算完成（中斷的話整個小塊重做）
    const unit = { index, total: chunks.length };
    const outcome = checker
      ? await guard("translate-text", unit, () => checkChunk(ctx, checker, result.lines, unit))
      : undefined;
    const lines = outcome?.lines ?? result.lines;

    progress.lines.push(...lines);
    progress.chunksDone = index + 1;
    await persist(ctx);
    if (checker) await guard("translate-text", unit, () => rememberChunk(ctx, checker, lines));

    report.chunks.push({
      chunk: index,
      skipped: false,
      lines: lines.length,
      context: { before: previous.length, after: following.length },
      inconsistencies: result.inconsistencies,
      retries: result.retries,
      ...(result.selection && { selection: result.selection }),
      ...(outcome && { checked: outcome.checked }),
    });
  }

  // 全部完成：組成完整譯文（對齊檢查在 saveTranslation 裡）
  const byIndex = new Map(progress.lines.map((l) => [l.index, l.text]));
  const translated = ctx.items.map((item, i) => toTranslatedItem(item, byIndex.get(i), i));
  await ctx.deps.novels.saveTranslation(ctx.novelId, ctx.chapterId, translated);
  progress.completedAt = new Date().toISOString();
  await persist(ctx);
  return report;
}

// ---------- 複查（大塊） ----------

/**
 * 挑：每個大塊只看譯文，挑出可能翻錯的段落。改：挑出來的每段各問一次，附它所在的大塊。
 * 每次呼叫後都存進度，中斷後接著做。改的過程中附的都是複查前的譯文，全部改完才一次套用。
 */
export async function runReviewText(ctx: Context): Promise<ReviewReport> {
  const translate = ctx.state.analysis.translate;
  if (!translate?.completedAt) throw new PipelineError("要先完成：translate-text，才能執行 review-text", "stage-order");

  const byIndex = new Map(translate.lines.map((l) => [l.index, l.text]));
  // 沿用翻譯時的大塊上限，續跑時大塊邊界才會一樣。譯文跟原文一樣的（分隔符號、圖片）不用看
  const chunks = planChunks(ctx.items, translate.limits).big.map((big) =>
    big.items.flatMap(({ index, item }): ReviewLine[] => {
      const translation = byIndex.get(index);
      return "paragraph" in item && translation !== undefined && translation.trim() !== item.paragraph.trim()
        ? [{ index, source: item.paragraph, translation }]
        : [];
    }),
  );

  const progress: ReviewProgress = ctx.state.analysis.review ?? { chunksPicked: 0, picks: [], fixes: [] };
  ctx.state.analysis = { ...ctx.state.analysis, review: progress };

  let calls = 0;

  for (let index = progress.chunksPicked; index < chunks.length; index++) {
    const result = await guard("review-text", { index, total: chunks.length }, () =>
      pickDoubtful(ctx.deps.steps.pick, { lines: chunks[index] as ReviewLine[], ...callFor(ctx, "review-text", index, chunks.length) }),
    );
    for (const usage of result?.usage ?? []) addUsage(ctx.usage, usage);
    calls += result?.usage.length ?? 0;
    progress.picks.push(...(result?.picks ?? []));
    progress.chunksPicked = index + 1;
    await persist(ctx);
  }

  const total = progress.picks.length;
  for (let index = progress.fixes.length; index < total; index++) {
    const pick = progress.picks[index] as ReviewProgress["picks"][number];
    const lines = chunks.find((c) => c.some((l) => l.index === pick.index)) ?? [];
    const target = lines.find((l) => l.index === pick.index);
    if (!target) throw new Error(`複查挑出的第 ${pick.index} 段沒有譯文`);
    const { usage, ...fix } = await guard("review-text", { index, total }, () =>
      fixParagraph(ctx.deps.steps.fix, { lines, target, reasons: pick.reasons, ...callFor(ctx, "review-text", index, total) }),
    );
    addUsage(ctx.usage, usage);
    calls++;
    progress.fixes.push({
      index: pick.index,
      before: target.translation,
      after: fix.text,
      changed: fix.changed,
      meaning: fix.meaning,
      ...(fix.rejected && { rejected: fix.rejected }),
    });
    await persist(ctx);
  }

  // 套用：譯文檔與分析檔裡的譯文一起換
  const changed = new Map(progress.fixes.filter((f) => f.changed).map((f) => [f.index, f.after]));
  if (changed.size > 0) {
    const current = await ctx.deps.novels.getTranslation(ctx.novelId, ctx.chapterId);
    if (!current) throw new Error(`第 ${ctx.chapterId} 章還沒有譯文檔`);
    await ctx.deps.novels.saveTranslation(
      ctx.novelId,
      ctx.chapterId,
      current.map((item, i) => (changed.has(i) ? { paragraph: changed.get(i) as string } : item)),
    );
  }
  ctx.state.analysis = {
    ...ctx.state.analysis,
    translate: { ...translate, lines: translate.lines.map((l) => ({ index: l.index, text: changed.get(l.index) ?? l.text })) },
    review: { ...progress, completedAt: new Date().toISOString() },
  };
  await persist(ctx);

  return {
    calls,
    chunks: chunks.map((lines, chunk) => ({ chunk, picked: progress.picks.filter((p) => lines.some((l) => l.index === p.index)).length })),
    paragraphs: progress.fixes.map((fix, i) => {
      const item = ctx.items[fix.index];
      return { ...fix, source: item && "paragraph" in item ? item.paragraph : "", reasons: progress.picks[i]?.reasons ?? [] };
    }),
  };
}

// ---------- 翻譯標題（一章一次） ----------

/**
 * 前一章標題的原文與譯文。前一章有標題卻還沒翻譯時擋下來（第一章、前一章沒有標題時回傳空陣列）。
 */
export async function previousTitles(deps: TranslationDeps, novelId: string, previousId: string | undefined): Promise<BilingualLine[]> {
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
  const progress = analysis.translate;
  if (!analysis.pov || !progress?.completedAt) {
    throw new PipelineError("要先完成：translate-text，才能執行 translate-title", "stage-order");
  }
  if (!analysis.review?.completedAt) throw new PipelineError("要先完成：review-text，才能執行 translate-title", "stage-order");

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

export interface Opened {
  glossary: Glossary;
  analysis: ChapterAnalysis | undefined;
  previousId: string | undefined;
  chapterIndex: number;
  earlierIds: string[];
}

export async function open(deps: TranslationDeps, novelId: string, chapterId: string): Promise<Opened> {
  const manifest = await deps.novels.getManifest(novelId);
  const position = locateChapter(manifest, chapterId);
  if (!position) throw new NovelStoreError(`清單中找不到章節: ${chapterId}`, "not-found");
  const glossary = await deps.glossaries.get(novelId);
  const analysis = await deps.analyses.get(novelId, chapterId);
  return {
    glossary,
    analysis,
    previousId: position.previous?.id,
    chapterIndex: position.index,
    earlierIds: manifest.chapters.slice(0, position.index).map((c) => c.id),
  };
}

export function assertGlossaryDone(glossary: Glossary, chapterId: string): void {
  if (!isChapterDone(glossary, chapterId)) {
    throw new PipelineError(`第 ${chapterId} 章的詞表流程（提取、分類、合併、譯名）還沒完成，不能翻譯`, "glossary-not-done");
  }
}

export async function buildContext(
  deps: TranslationDeps,
  args: TranslationArgs,
  opened: Opened,
  shared?: { runId: string },
): Promise<Context> {
  const items = await deps.novels.getSource(args.novelId, args.chapterId);
  return {
    deps,
    novelId: args.novelId,
    chapterId: args.chapterId,
    items,
    glossary: opened.glossary,
    previousId: opened.previousId,
    chapterIndex: opened.chapterIndex,
    earlierIds: opened.earlierIds,
    state: { analysis: opened.analysis ?? emptyAnalysis(args.chapterId) },
    usage: { inputTokens: 0, outputTokens: 0 },
    call: { ...(args.signal && { signal: args.signal }), ...(args.traceId && { traceId: args.traceId }) },
    runId: shared?.runId ?? randomUUID().slice(0, 8),
  };
}

async function executeStage(ctx: Context, stage: TranslationStage, report: TranslationReport): Promise<void> {
  let result: unknown;
  if (stage === "pov") result = report.pov = await runPov(ctx);
  else if (stage === "translate-text") result = report.translateText = await runTranslateText(ctx);
  else if (stage === "review-text") result = report.reviewText = await runReviewText(ctx);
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
 * - 這一章的詞表流程要先完成；translate-text 要先完成 pov；review-text 要先完成 translate-text；translate-title 要先完成 review-text，
 *   而且前一章的標題要已經翻譯。
 * - 已完成的要明確指定 rerun，且之後的階段不能有進度（要先重設）。
 * - translate-text 沒完成時再執行，就是從斷掉的小塊繼續；完成後重跑會從頭翻。
 * - review-text 沒完成時再執行，就是接著挑、接著改；完成後重跑是拿現在的譯文再複查一次。
 */
export async function runTranslationStage(
  deps: TranslationDeps,
  args: RunTranslationStageArgs,
): Promise<TranslationReport> {
  const { chapterId, stage } = args;
  const opened = await open(deps, args.novelId, chapterId);
  assertGlossaryDone(opened.glossary, chapterId);

  if (stage === "translate-text" && !isTranslationStageDone(opened.analysis, "pov")) {
    throw new PipelineError("要先完成：pov，才能執行 translate-text", "stage-order");
  }
  if (stage === "review-text" && !isTranslationStageDone(opened.analysis, "translate-text")) {
    throw new PipelineError("要先完成：translate-text，才能執行 review-text", "stage-order");
  }
  if (stage === "translate-title" && !isTranslationStageDone(opened.analysis, "review-text")) {
    throw new PipelineError("要先完成：review-text，才能執行 translate-title", "stage-order");
  }
  if (isTranslationStageDone(opened.analysis, stage)) {
    if (!args.rerun) {
      throw new PipelineError(`第 ${chapterId} 章的 ${stage} 已經完成；要重跑請明確指定 rerun`, "already-done");
    }
    if (stage === "pov" && opened.analysis?.translate) {
      throw new PipelineError("translate-text 已經有進度；要先重設它，才能重跑 pov", "later-stages-done");
    }
    if (stage === "translate-text" && opened.analysis?.review) {
      throw new PipelineError("review-text 已經有進度；要先重設它，才能重跑 translate-text", "later-stages-done");
    }
    if ((stage === "translate-text" || stage === "review-text") && opened.analysis?.title) {
      throw new PipelineError(`translate-title 已經完成；要先重設它，才能重跑 ${stage}`, "later-stages-done");
    }
  }
  if (stage === "translate-title") await previousTitles(deps, args.novelId, opened.previousId);

  const ctx = await buildContext(deps, args, opened);
  if (stage === "translate-text" && isTranslationStageDone(opened.analysis, stage)) {
    // 完成後重跑：從頭翻
    const { translate: _old, ...rest } = ctx.state.analysis;
    ctx.state.analysis = rest;
  }
  if (stage === "review-text" && isTranslationStageDone(opened.analysis, stage)) {
    // 完成後重跑：拿現在的譯文重新挑
    const { review: _old, ...rest } = ctx.state.analysis;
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
 * 重設：這個階段和之後的階段一起清掉。pov 刪除整個分析檔；translate-text 清翻譯進度、複查與標題翻譯；
 * review-text 清複查紀錄與標題翻譯（已經改過的譯文留著）；
 * translate-title 只清標題翻譯。已寫出的譯文檔不刪除，下次完成時覆蓋。
 */
export async function resetTranslationStage(
  deps: TranslationDeps,
  args: { novelId: string; chapterId: string; stage: TranslationStage },
): Promise<{ stages: TranslationStage[] }> {
  const { analysis } = await open(deps, args.novelId, args.chapterId);
  if (!analysis) return { stages: [] };
  if (args.stage === "pov") {
    await deps.analyses.remove(args.novelId, args.chapterId);
    return { stages: [] };
  }
  const { translate, review, title: _title, ...rest } = analysis;
  const next = {
    ...rest,
    ...(args.stage !== "translate-text" && translate && { translate }),
    ...(args.stage === "translate-title" && review && { review }),
  };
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
