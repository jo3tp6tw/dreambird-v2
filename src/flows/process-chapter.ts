import { randomUUID } from "node:crypto";
import type { ChapterItem } from "../core/chapter";
import { type ChunkLimits, type ChunkPlan, DEFAULT_CHUNK_LIMITS, planChunks } from "../core/chunk";
import { DEFAULT_FUZZY, type FuzzyOptions } from "../core/fuzzy";
import {
  type AddedWords,
  type Glossary,
  type MergeRefusal,
  STAGES,
  type Stage,
  addExtraction,
  addGenderVote,
  applyGenderJudgment,
  candidateGroups,
  completedStages,
  findCharacter,
  hasProgress,
  isChapterDone,
  isStageDone,
  markStage,
  mergeCharacters,
  resetStages,
  setTranslation,
  stagesAfter,
  stagesBefore,
} from "../core/glossary";
import { locateChapter } from "../core/novel";
import type { AnyStage } from "../core/stages";
import { type PassageSource, collectPassages } from "../core/passages";
import { itemsText } from "../core/text";
import type { GlossaryStore } from "../ports/glossary-store";
import type { Usage } from "../ports/llm";
import { type NovelStore, NovelStoreError } from "../ports/novel-store";
import type { ReportStore } from "../ports/report-store";
import { classifyGroup } from "../steps/classify-characters";
import { type Dropped, extractNames } from "../steps/extract-names";
import { extractTerms } from "../steps/extract-terms";
import { type JudgeGenderResult, hasGenderConflictAmong, judgeGender } from "../steps/judge-gender";
import { judgeChunk } from "../steps/merge-characters";
import type { StepDeps } from "../steps/step";
import { type WordKind, translateChunk } from "../steps/translate-words";

// 一章的完整流程（文檔 03）：提取人名 → 提取術語 → 分類 → 合併與定性別 → 人名譯名 → 術語譯名。
// 一章跑完才能進下一章。每個階段完成會記在詞表的進度裡，失敗後重跑會從失敗的階段繼續。

export interface PipelineDeps {
  novels: NovelStore;
  glossaries: GlossaryStore;
  /** 有的話，每個階段完成時把報告存下來，可以事後單獨查看 */
  reports?: ReportStore;
  /** gender：性別證據衝突時的額外判斷；沒有提供就不判斷（維持「不明」） */
  steps: {
    extractNames: StepDeps;
    extractTerms: StepDeps;
    classify: StepDeps;
    merge: StepDeps;
    translateNames: StepDeps;
    translateTerms: StepDeps;
    gender?: StepDeps;
  };
  /** 大小塊的字元數上限；未指定用預設值（文檔 02） */
  limits?: Partial<ChunkLimits>;
  fuzzy?: FuzzyOptions;
}

export interface ProcessArgs {
  novelId: string;
  chapterId: string;
  signal?: AbortSignal;
  traceId?: string;
}

export type PipelineErrorKind =
  | "previous-not-done" // 前一章還沒處理完
  | "already-done" // 這一章（或這個階段）已經完成
  | "stage-order" // 這個階段之前的階段還沒完成
  | "later-stages-done" // 要重跑的階段之後的階段已經完成（要先重設）
  | "later-chapters-processed" // 之後的章節已經開始處理，不能再動這一章
  | "glossary-not-done"; // 這一章的詞表流程（一到四）還沒完成，不能翻譯

export class PipelineError extends Error {
  constructor(
    message: string,
    readonly kind: PipelineErrorKind,
  ) {
    super(message);
    this.name = "PipelineError";
  }
}

export class StageFailedError extends Error {
  constructor(
    readonly stage: AnyStage,
    readonly unit: { index: number; total: number } | undefined,
    cause: unknown,
  ) {
    super(
      `${stage} 階段失敗${unit ? `（第 ${unit.index + 1}/${unit.total} 個）` : ""}：${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "StageFailedError";
  }
}

// ---------- 報告 ----------

export interface ExtractReport {
  chunks: { chunk: number; range: { from: number; to: number }; skipped: boolean; added: AddedWords; dropped: Dropped[] }[];
}

/** 一次合併的結果。合併的當下兩邊性別一男一女時，genderCheck 是額外判斷的結果。 */
export interface MergeEntry {
  ids: string[];
  merged?: string;
  refused?: MergeRefusal;
  genderCheck?: { same: string; gender: string; note: string };
}

export interface ClassifyReport {
  /** 模糊配對找到的候選組數 */
  candidateGroups: number;
  merges: MergeEntry[];
  rejected: { ids: string[]; reason: string }[];
}

export interface MergeReport {
  chunks: {
    chunk: number;
    skipped: boolean;
    merges: MergeEntry[];
    genders: { id: string; gender: "male" | "female" }[];
    rejected: { kind: string; ids: string[]; reason: string }[];
  }[];
}

export interface TranslateReport {
  chunks: {
    chunk: number;
    skipped: boolean;
    translated: { source: string; translation: string }[];
    rejected: { source: string; reason: string }[];
  }[];
  /** 這章新出現的詞裡，仍然沒有譯名的（會在之後出現時再有機會被翻譯） */
  untranslated: string[];
}

export interface ChapterReport {
  novelId: string;
  chapterId: string;
  /** 之前已經完成、這次略過的階段 */
  alreadyCompleted: Stage[];
  extractNames?: ExtractReport;
  extractTerms?: ExtractReport;
  classify?: ClassifyReport;
  merge?: MergeReport;
  translateNames?: TranslateReport;
  translateTerms?: TranslateReport;
  usage: Usage;
}

// ---------- 內部 ----------

interface Context {
  deps: PipelineDeps;
  novelId: string;
  chapterId: string;
  chapterIndex: number;
  items: ChapterItem[];
  plan: ChunkPlan;
  state: { glossary: Glossary };
  usage: Usage;
  persist: () => Promise<void>;
  loadChapters: () => Promise<PassageSource[]>;
  call: { signal?: AbortSignal; traceId?: string };
  /** 同一次執行共用的代碼，寫在呼叫紀錄裡，重跑時可以分辨 */
  runId: string;
}

/** 呼叫模型時帶的選項：取消訊號、追蹤代碼，以及記錄用的情境（哪一章、哪個階段、第幾個單位）。 */
function callFor(ctx: Context, stage: Stage, index: number, total: number) {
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

async function guard<T>(stage: Stage, unit: { index: number; total: number } | undefined, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new StageFailedError(stage, unit, error);
  }
}

/** 合併後，被併掉的角色 id 要能對應到留下來的那個。 */
class Redirect {
  private map = new Map<string, string>();
  resolve(id: string): string {
    let current = id;
    while (this.map.has(current)) current = this.map.get(current) as string;
    return current;
  }
  merge(ids: readonly string[], kept: string): void {
    for (const id of ids) {
      const root = this.resolve(id);
      if (root !== kept) this.map.set(root, kept);
    }
  }
}

/**
 * 合併一組角色。合併的當下，如果要併的各邊性別一邊是男、一邊是女，就拿這次合併的原文依據多問一次：
 * - 是同一個人：照常合併，合併後的性別用判斷的結果（附一句說明給譯者）；
 * - 不是同一個人：不合併；
 * - 看不出來：照常合併（依據原本就通過檢查了），性別維持票數算出來的結果。
 * 沒有提供 gender 步驟、或沒有依據時不判斷。
 */
async function applyMerge(
  ctx: Context,
  redirect: Redirect,
  ids: readonly string[],
  evidence: string | undefined,
  stage: "classify" | "merge",
  unit: { index: number; total: number },
): Promise<MergeEntry> {
  const resolved = [...new Set(ids.map((id) => redirect.resolve(id)))];

  const genderStep = ctx.deps.steps.gender;
  const sides = resolved.map((id) => findCharacter(ctx.state.glossary, id)).filter((c) => c !== undefined);
  let check: JudgeGenderResult | undefined;
  if (genderStep && evidence && sides.length === resolved.length && hasGenderConflictAmong(sides)) {
    check = await guard(stage, unit, () =>
      judgeGender(genderStep, { sides, evidence, ...callFor(ctx, stage, unit.index, unit.total) }),
    );
    addUsage(ctx.usage, check.usage);
  }
  const genderCheck = check && { same: check.same, gender: check.gender, note: check.note };
  if (check?.same === "no") return { ids: resolved, refused: "different-person", ...(genderCheck && { genderCheck }) };

  const result = mergeCharacters(ctx.state.glossary, resolved);
  if (result.merged) {
    ctx.state.glossary = result.glossary;
    redirect.merge(resolved, result.merged);
    if (check?.same === "yes") {
      ctx.state.glossary = applyGenderJudgment(ctx.state.glossary, result.merged, { gender: check.gender, note: check.note });
    }
    return { ids: resolved, merged: result.merged, ...(genderCheck && { genderCheck }) };
  }
  return { ids: resolved, ...(result.refused && { refused: result.refused }) };
}

function smallChunks(plan: ChunkPlan): ChapterItem[][] {
  return plan.big.flatMap((big) => big.small.map((chunk) => chunk.map((entry) => entry.item)));
}

// ---------- 流程一、二：提取（大塊；先人名、後術語） ----------

async function runExtract(ctx: Context, kind: "names" | "terms"): Promise<ExtractReport> {
  const { deps, plan } = ctx;
  const stage = kind === "names" ? "extract-names" : "extract-terms";
  const report: ExtractReport = { chunks: [] };

  for (const [index, big] of plan.big.entries()) {
    const first = big.items[0];
    const last = big.items[big.items.length - 1];
    const range = { from: first?.index ?? 0, to: last?.index ?? 0 };
    const args = {
      glossary: ctx.state.glossary,
      items: big.items.map((e) => e.item),
      ...callFor(ctx, stage, index, plan.big.length),
    };
    const result = await guard(stage, { index, total: plan.big.length }, async () => {
      if (kind === "names") {
        const names = await extractNames(deps.steps.extractNames, args);
        return names && { extraction: { characters: names.characters, terms: [] }, dropped: names.dropped, usage: names.usage };
      }
      const terms = await extractTerms(deps.steps.extractTerms, args);
      return terms && { extraction: { characters: [], terms: terms.terms }, dropped: terms.dropped, usage: terms.usage };
    });
    if (!result) {
      report.chunks.push({ chunk: index, range, skipped: true, added: { terms: [], characters: [] }, dropped: [] });
      continue;
    }
    const merged = addExtraction(ctx.state.glossary, result.extraction, ctx.chapterId);
    ctx.state.glossary = merged.glossary;
    await ctx.persist();
    addUsage(ctx.usage, result.usage);
    report.chunks.push({ chunk: index, range, skipped: false, added: merged.added, dropped: result.dropped });
  }
  return report;
}

// ---------- 流程二：分類（模糊配對的候選組 + 出現位置的參考文本） ----------

async function runClassify(ctx: Context): Promise<ClassifyReport> {
  const { deps } = ctx;
  const fuzzy = deps.fuzzy ?? DEFAULT_FUZZY;
  const newIds = new Set(
    ctx.state.glossary.characters.filter((c) => c.forms.every((f) => f.firstChapter === ctx.chapterId)).map((c) => c.id),
  );
  const groups = candidateGroups(ctx.state.glossary, newIds, fuzzy);
  const report: ClassifyReport = { candidateGroups: groups.length, merges: [], rejected: [] };
  if (groups.length === 0) return report;

  const chapters = await ctx.loadChapters();
  const redirect = new Redirect();

  for (const [index, ids] of groups.entries()) {
    const characters = ids.map((id) => findCharacter(ctx.state.glossary, id)).filter((c) => c !== undefined);
    const passages = collectPassages(
      chapters,
      characters.map((c) => ({ id: c.id, forms: c.forms.map((f) => f.source) })),
    );
    if (passages.length === 0) continue;

    const result = await guard("classify", { index, total: groups.length }, () =>
      classifyGroup(deps.steps.classify, { characters, passages, ...callFor(ctx, "classify", index, groups.length) }),
    );
    addUsage(ctx.usage, result.usage);
    report.rejected.push(...result.rejected.map((r) => ({ ids: r.ids, reason: r.reason })));
    const passageText = passages.map((p) => p.text).join("\n\n");
    for (const accepted of result.groups) {
      report.merges.push(
        await applyMerge(ctx, redirect, accepted, passageText, "classify", { index, total: groups.length }),
      );
    }
  }
  return report;
}

// ---------- 流程三：合併與定性別（小塊的前後文） ----------

async function runMerge(ctx: Context): Promise<MergeReport> {
  const { deps } = ctx;
  const chunks = smallChunks(ctx.plan);
  const redirect = new Redirect();
  const report: MergeReport = { chunks: [] };

  for (const [index, items] of chunks.entries()) {
    const result = await guard("merge", { index, total: chunks.length }, () =>
      judgeChunk(deps.steps.merge, { glossary: ctx.state.glossary, items, ...callFor(ctx, "merge", index, chunks.length) }),
    );
    if (!result) {
      report.chunks.push({ chunk: index, skipped: true, merges: [], genders: [], rejected: [] });
      continue;
    }
    addUsage(ctx.usage, result.usage);

    const merges: MergeEntry[] = [];
    const chunkText = itemsText(items);
    for (const ids of result.groups) {
      merges.push(await applyMerge(ctx, redirect, ids, chunkText, "merge", { index, total: chunks.length }));
    }
    const genders: { id: string; gender: "male" | "female" }[] = [];
    for (const vote of result.genders) {
      const id = redirect.resolve(vote.id);
      ctx.state.glossary = addGenderVote(ctx.state.glossary, id, vote.gender, {
        chapter: ctx.chapterId,
        quote: `chunk:${index}`,
      });
      genders.push({ id, gender: vote.gender });
    }
    report.chunks.push({
      chunk: index,
      skipped: false,
      merges,
      genders,
      rejected: result.rejected.map((r) => ({ kind: r.kind, ids: r.ids, reason: r.reason })),
    });
  }
  return report;
}

// ---------- 流程五、六：給譯名（小塊，依序，先翻的先算；先人名、後術語） ----------

async function runTranslate(ctx: Context, kind: WordKind): Promise<TranslateReport> {
  const { deps } = ctx;
  const stage = kind === "person" ? "translate-names" : "translate-terms";
  const step = kind === "person" ? deps.steps.translateNames : deps.steps.translateTerms;
  const chunks = smallChunks(ctx.plan);
  const report: TranslateReport = { chunks: [], untranslated: [] };

  for (const [index, items] of chunks.entries()) {
    const result = await guard(stage, { index, total: chunks.length }, () =>
      translateChunk(step, {
        glossary: ctx.state.glossary,
        items,
        kind,
        ...callFor(ctx, stage, index, chunks.length),
      }),
    );
    if (!result) {
      report.chunks.push({ chunk: index, skipped: true, translated: [], rejected: [] });
      continue;
    }
    addUsage(ctx.usage, result.usage);
    const translated: { source: string; translation: string }[] = [];
    for (const t of result.translations) {
      const applied = setTranslation(ctx.state.glossary, t.source, t.translation);
      if (applied.applied) {
        ctx.state.glossary = applied.glossary;
        translated.push(t);
      }
    }
    await ctx.persist();
    report.chunks.push({ chunk: index, skipped: false, translated, rejected: result.rejected });
  }

  const g = ctx.state.glossary;
  report.untranslated =
    kind === "term"
      ? g.terms.filter((t) => t.firstChapter === ctx.chapterId && !t.translation).map((t) => t.source)
      : g.characters.flatMap((c) =>
          c.forms.filter((f) => f.firstChapter === ctx.chapterId && !f.translation).map((f) => f.source),
        );
  return report;
}

// ---------- 入口 ----------

interface Opened {
  manifest: Awaited<ReturnType<NovelStore["getManifest"]>>;
  position: NonNullable<ReturnType<typeof locateChapter>>;
  glossary: Glossary;
}

async function openChapter(deps: PipelineDeps, novelId: string, chapterId: string): Promise<Opened> {
  const manifest = await deps.novels.getManifest(novelId);
  const position = locateChapter(manifest, chapterId);
  if (!position) throw new NovelStoreError(`清單中找不到章節: ${chapterId}`, "not-found");
  const glossary = await deps.glossaries.get(novelId);
  return { manifest, position, glossary };
}

function assertPreviousDone({ position, glossary }: Opened, chapterId: string): void {
  if (position.previous && !isChapterDone(glossary, position.previous.id)) {
    throw new PipelineError(`前一章（${position.previous.id}）還沒處理完，不能先處理 ${chapterId}`, "previous-not-done");
  }
}

/** 之後的章節只要有任何階段完成過，就不能再動這一章（之後的章節已經用了這一章的結果）。 */
function assertNoLaterChapterProgress({ manifest, position, glossary }: Opened, chapterId: string): void {
  const later = manifest.chapters.slice(position.index + 1).find((ref) => hasProgress(glossary, ref.id));
  if (later) {
    throw new PipelineError(
      `之後的章節（${later.id}）已經開始處理，不能再動第 ${chapterId} 章；要先重設之後的章節`,
      "later-chapters-processed",
    );
  }
}

async function buildContext(deps: PipelineDeps, args: ProcessArgs, opened: Opened): Promise<Context> {
  const { novelId, chapterId } = args;
  const { manifest, position, glossary } = opened;
  const items = await deps.novels.getSource(novelId, chapterId);
  const plan = planChunks(items, { ...DEFAULT_CHUNK_LIMITS, ...deps.limits });
  const state = { glossary };

  let chapterCache: PassageSource[] | undefined;
  return {
    deps,
    novelId,
    chapterId,
    chapterIndex: position.index,
    items,
    plan,
    state,
    usage: { inputTokens: 0, outputTokens: 0 },
    persist: () => deps.glossaries.save(novelId, state.glossary),
    call: { ...(args.signal && { signal: args.signal }), ...(args.traceId && { traceId: args.traceId }) },
    runId: randomUUID().slice(0, 8),
    loadChapters: async () => {
      if (chapterCache) return chapterCache;
      const loaded: PassageSource[] = [];
      for (const ref of manifest.chapters.slice(0, position.index + 1)) {
        loaded.push({ id: ref.id, items: ref.id === chapterId ? items : await deps.novels.getSource(novelId, ref.id) });
      }
      chapterCache = loaded;
      return loaded;
    },
  };
}

/** 跑一個階段：結果與完成標記一起寫入（分類、合併是整個階段才寫，失敗時不留下一半的結果），並存下報告。 */
async function executeStage(ctx: Context, stage: Stage, report: ChapterReport): Promise<void> {
  let result: unknown;
  switch (stage) {
    case "extract-names":
      result = report.extractNames = await runExtract(ctx, "names");
      break;
    case "extract-terms":
      result = report.extractTerms = await runExtract(ctx, "terms");
      break;
    case "classify":
      result = report.classify = await runClassify(ctx);
      break;
    case "merge":
      result = report.merge = await runMerge(ctx);
      break;
    case "translate-names":
      result = report.translateNames = await runTranslate(ctx, "person");
      break;
    case "translate-terms":
      result = report.translateTerms = await runTranslate(ctx, "term");
      break;
  }
  ctx.state.glossary = markStage(ctx.state.glossary, ctx.chapterId, stage);
  await ctx.persist();
  await ctx.deps.reports?.save(ctx.novelId, ctx.chapterId, {
    stage,
    chapterId: ctx.chapterId,
    completedAt: new Date().toISOString(),
    report: result,
  });
}

/** 把這一章還沒完成的階段依序跑完。 */
export async function processChapter(deps: PipelineDeps, args: ProcessArgs): Promise<ChapterReport> {
  const { novelId, chapterId } = args;
  const opened = await openChapter(deps, novelId, chapterId);
  assertPreviousDone(opened, chapterId);
  if (isChapterDone(opened.glossary, chapterId)) {
    throw new PipelineError(`第 ${chapterId} 章已經處理完成`, "already-done");
  }

  const ctx = await buildContext(deps, args, opened);
  const done = completedStages(opened.glossary, chapterId);
  const report: ChapterReport = { novelId, chapterId, alreadyCompleted: [...done], usage: ctx.usage };

  for (const stage of STAGES) {
    if (done.includes(stage)) continue;
    await executeStage(ctx, stage, report);
  }
  return report;
}

export interface RunStageArgs extends ProcessArgs {
  stage: Stage;
  /** 這個階段已經完成過時，要明確表示重跑 */
  rerun?: boolean;
}

/**
 * 單獨跑一個階段。
 * - 前一章要先處理完；這個階段之前的階段要先完成。
 * - 已完成的階段要重跑，必須明確指定 rerun，且之後的階段不能是完成狀態（要先重設）、之後的章節不能已經開始處理。
 * - 重跑是安全的：提取會略過已有的詞，分類只重試還沒歸組的新角色，合併的性別票以依據去重，
 *   譯名只翻還沒有譯名的詞。
 */
export async function runStage(deps: PipelineDeps, args: RunStageArgs): Promise<ChapterReport> {
  const { novelId, chapterId, stage } = args;
  const opened = await openChapter(deps, novelId, chapterId);
  assertPreviousDone(opened, chapterId);

  const missing = stagesBefore(stage).filter((s) => !isStageDone(opened.glossary, chapterId, s));
  if (missing.length > 0) {
    throw new PipelineError(`要先完成：${missing.join("、")}，才能執行 ${stage}`, "stage-order");
  }

  if (isStageDone(opened.glossary, chapterId, stage)) {
    if (!args.rerun) throw new PipelineError(`第 ${chapterId} 章的 ${stage} 已經完成；要重跑請明確指定 rerun`, "already-done");
    const later = stagesAfter(stage).filter((s) => isStageDone(opened.glossary, chapterId, s));
    if (later.length > 0) {
      throw new PipelineError(`之後的階段（${later.join("、")}）已經完成；要先重設它們，才能重跑 ${stage}`, "later-stages-done");
    }
    assertNoLaterChapterProgress(opened, chapterId);
  }

  const ctx = await buildContext(deps, args, opened);
  const report: ChapterReport = {
    novelId,
    chapterId,
    alreadyCompleted: completedStages(opened.glossary, chapterId).filter((s) => s !== stage),
    usage: ctx.usage,
  };
  await executeStage(ctx, stage, report);
  return report;
}

/**
 * 重設：把這個階段和之後所有階段改回「未完成」。只動進度，不回復已寫入的資料；已給的譯名仍然固定。
 * 之後的章節已經開始處理時不能重設。
 */
export async function resetStage(
  deps: PipelineDeps,
  args: { novelId: string; chapterId: string; stage: Stage },
): Promise<{ stages: Stage[] }> {
  const { novelId, chapterId, stage } = args;
  const opened = await openChapter(deps, novelId, chapterId);
  assertNoLaterChapterProgress(opened, chapterId);
  const next = resetStages(opened.glossary, chapterId, stage);
  await deps.glossaries.save(novelId, next);
  return { stages: completedStages(next, chapterId) };
}

/** 各階段目前的狀態（是否完成、有沒有存下報告）。 */
export async function stageStatus(
  deps: PipelineDeps,
  args: { novelId: string; chapterId: string },
): Promise<{ stage: Stage; completed: boolean; hasReport: boolean }[]> {
  const { glossary } = await openChapter(deps, args.novelId, args.chapterId);
  return Promise.all(
    STAGES.map(async (stage) => ({
      stage,
      completed: isStageDone(glossary, args.chapterId, stage),
      hasReport: (await deps.reports?.get(args.novelId, args.chapterId, stage)) !== undefined,
    })),
  );
}
