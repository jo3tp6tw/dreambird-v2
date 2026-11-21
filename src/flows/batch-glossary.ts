import { createHash, randomUUID } from "node:crypto";
import type { ChapterItem } from "../core/chapter";
import { mapLimit } from "../core/concurrency";
import { DEFAULT_FUZZY } from "../core/fuzzy";
import {
  type Glossary,
  STAGES,
  type Stage,
  type Word,
  allWords,
  candidateGroups,
  completedStages,
  markStage,
  demoteToTerm,
  setTranslation,
} from "../core/glossary";
import { locateChapter } from "../core/novel";
import type { AnyStage } from "../core/stages";
import type { BatchCheckpoint, BatchCheckpointStore } from "../ports/batch-checkpoint-store";
import type { Usage } from "../ports/llm";
import { NovelStoreError } from "../ports/novel-store";
import {
  DEFAULT_PACK_OPTIONS,
  batchPassages,
  containmentRounds,
  nameGroups,
  occurrenceMap,
  packBatches,
  paragraphIndex,
  renderBatchPassages,
  termGroups,
} from "../core/word-batches";
import { classifyGroup } from "../steps/classify-characters";
import { type TranslateResult, type WordKind, translateBatch } from "../steps/translate-words";
import {
  type ChapterReport,
  type ClassifyCallResult,
  type ClassifyReport,
  type Context,
  type ExtractCallResult,
  type ExtractKind,
  type ExtractReport,
  type MergeCallResult,
  type MergeReport,
  type Opened,
  type PipelineDeps,
  PipelineError,
  type TranslateReport,
  Redirect,
  addUsage,
  applyClassify,
  applyExtract,
  applyMergeChunk,
  assertNoLaterChapterProgress,
  assertPreviousDone,
  buildContext,
  callExtract,
  callFor,
  callMerge,
  classifyInput,
  guard,
  smallChunks,
} from "./process-chapter";

// 多章詞表流程（文檔 03 §8.5、§8.6）：一次處理一段連續章節的詞表階段。
// 階段一到四：每個階段內所有模型呼叫同時送出（最多 concurrency 個）；全部回來後照「章節 → 單位」的順序寫回詞表，
// 寫回用的函式與逐章流程完全相同。
// 階段五、六（選用，through: "translate-terms"）：不照小塊順序，而是把要一致的詞分群、把出現位置相近的詞打包，
// 每批附上作品各處的參考段落，同一輪的各批同時翻（人名一輪；術語依包含關係一到數輪）。
// 一個階段整段寫回、標記完成後才進下一個階段；沒跑的階段之後照原本逐章跑（processChapter 會從還沒完成的階段繼續）。

export const BATCH_STAGES = STAGES;
export type BatchStage = Stage;
/** 多章模式最遠跑到哪個階段：merge（階段一到四，預設）或 translate-terms（一到六） */
export type BatchThrough = "merge" | "translate-terms";

export const DEFAULT_BATCH_CONCURRENCY = 4;
export const MAX_BATCH_CONCURRENCY = 64;

export interface BatchDeps extends PipelineDeps {
  /** 有的話，每次模型呼叫的結果先存起來；中途失敗後重跑同一個範圍時不必再呼叫 */
  checkpoints?: BatchCheckpointStore;
}

export interface BatchArgs {
  novelId: string;
  /** 範圍的第一章與最後一章（含） */
  from: string;
  to: string;
  /** 同時送出的模型呼叫數上限 */
  concurrency?: number;
  /** 最遠跑到哪個階段；預設 merge */
  through?: BatchThrough;
  signal?: AbortSignal;
  traceId?: string;
}

/** 一個階段的執行紀錄（用來看並發的效果）。 */
export interface BatchStageRecord {
  stage: AnyStage;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** 其中同時送出模型呼叫的時間（不含寫回） */
  callPhaseMs: number;
  /** 這個階段的單位數（大塊、候選組或小塊，整個範圍合計） */
  units: number;
  /** 實際呼叫模型的次數（不含性別衝突的額外判斷） */
  modelCalls: number;
  /** 從暫存取用的次數 */
  reused: number;
  /** 不用呼叫的單位（沒有參考文本、沒有角色出現） */
  skipped: number;
  /** 同時進行中的呼叫數的最大值 */
  peakInFlight: number;
  /** 譯名階段：分幾輪（每輪內同時送出） */
  rounds?: number;
  /** 多章翻譯的用詞檢查：各步驟的數量（見 batch-translation.ts 的 ConsistencyStats） */
  consistency?: Record<string, number>;
  /** 這個階段的用量（含寫回時性別衝突的額外判斷） */
  usage: Usage;
}

export interface BatchReport {
  novelId: string;
  from: string;
  to: string;
  chapters: string[];
  /** 開始前範圍內各章已經完成的階段（各章相同） */
  alreadyCompleted: Stage[];
  /** 這次跑完的階段 */
  ran: BatchStage[];
  /** 各階段的執行紀錄（與 ran 同順序） */
  stages: BatchStageRecord[];
  concurrency: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  /** 每章的報告（與逐章流程的報告格式相同） */
  reports: ChapterReport[];
  /** 從暫存取用、沒有重新呼叫模型的次數 */
  reusedCalls: number;
  usage: Usage;
}

// ---------- 範圍檢查 ----------

/**
 * 範圍內各章的進度必須相同，而且是「依流程順序的前幾個階段」；回傳已完成的那幾個。
 * （多章流程中途失敗時，已經寫回的階段會在範圍內每一章都標記完成，所以重跑時仍然一致。）
 */
function commonProgress(glossary: Glossary, chapterIds: readonly string[]): Stage[] {
  const first = completedStages(glossary, chapterIds[0] as string);
  const key = (stages: readonly Stage[]) => [...stages].sort().join(",");
  const mismatch = chapterIds.find((id) => key(completedStages(glossary, id)) !== key(first));
  if (mismatch) {
    throw new PipelineError(
      `範圍內各章的進度不一致（${chapterIds[0]}：${first.join("、") || "無"}；${mismatch}：${completedStages(glossary, mismatch).join("、") || "無"}），不能一起處理`,
      "batch-range",
    );
  }
  const prefix = BATCH_STAGES.slice(0, first.length);
  if (first.length > BATCH_STAGES.length || key(prefix) !== key(first)) {
    throw new PipelineError(`範圍內的章節進度不連續（${first.join("、")}），不能用多章流程`, "batch-range");
  }
  return first;
}

// ---------- 暫存 ----------

function fingerprint(stage: BatchStage, glossary: Glossary, contexts: readonly Context[]): string {
  const hash = createHash("sha256");
  hash.update(JSON.stringify({ stage, glossary, chapters: contexts.map((c) => ({ id: c.chapterId, plan: c.plan })) }));
  return hash.digest("hex");
}

export interface Phase {
  checkpoint: BatchCheckpoint | undefined;
  reused: number;
  modelCalls: number;
  inFlight: number;
  peakInFlight: number;
  /** 模型呼叫全部回來的時間（之後是寫回） */
  callsDoneAt?: number;
}

/** 先查暫存，沒有才呼叫；新呼叫的結果存進暫存（undefined 存成 null）。fresh 表示這次真的呼叫了。 */
export function newPhase(checkpoint: BatchCheckpoint | undefined): Phase {
  return { checkpoint, reused: 0, modelCalls: 0, inFlight: 0, peakInFlight: 0 };
}

export function usageDiff(after: Usage, before: Usage): Usage {
  return {
    inputTokens: after.inputTokens - before.inputTokens,
    outputTokens: after.outputTokens - before.outputTokens,
    ...(after.cachedInputTokens !== undefined && {
      cachedInputTokens: after.cachedInputTokens - (before.cachedInputTokens ?? 0),
    }),
  };
}

export async function cached<R>(phase: Phase, key: string, call: () => Promise<R>): Promise<{ result: R; fresh: boolean }> {
  const hit = await phase.checkpoint?.get(key);
  if (hit !== undefined) {
    phase.reused++;
    return { result: (hit === null ? undefined : hit) as R, fresh: false };
  }
  phase.inFlight++;
  phase.peakInFlight = Math.max(phase.peakInFlight, phase.inFlight);
  let result: R;
  try {
    result = await call();
  } finally {
    phase.inFlight--;
  }
  // undefined 表示這個單位不用呼叫模型（例如小塊裡沒有角色）
  if (result !== undefined) phase.modelCalls++;
  await phase.checkpoint?.put(key, result ?? null);
  return { result, fresh: true };
}

// ---------- 入口 ----------

export async function processGlossaryBatch(deps: BatchDeps, args: BatchArgs): Promise<BatchReport> {
  const { novelId, from, to } = args;
  const concurrency = args.concurrency ?? DEFAULT_BATCH_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_BATCH_CONCURRENCY) {
    throw new PipelineError(`concurrency 必須是 1～${MAX_BATCH_CONCURRENCY} 的整數：${concurrency}`, "batch-range");
  }

  const manifest = await deps.novels.getManifest(novelId);
  const start = locateChapter(manifest, from);
  const end = locateChapter(manifest, to);
  if (!start) throw new NovelStoreError(`清單中找不到章節: ${from}`, "not-found");
  if (!end) throw new NovelStoreError(`清單中找不到章節: ${to}`, "not-found");
  if (start.index > end.index) throw new PipelineError(`範圍不合法：${from} 在 ${to} 之後`, "batch-range");

  const glossary = await deps.glossaries.get(novelId);
  const refs = manifest.chapters.slice(start.index, end.index + 1);
  const chapterIds = refs.map((r) => r.id);
  const opened = (id: string): Opened => ({ manifest, position: locateChapter(manifest, id) as Opened["position"], glossary });

  assertPreviousDone(opened(from), from);
  assertNoLaterChapterProgress(opened(to), to);
  const through = args.through ?? "merge";
  const wanted = BATCH_STAGES.slice(0, BATCH_STAGES.indexOf(through) + 1);
  const done = commonProgress(glossary, chapterIds);
  if (wanted.every((s) => done.includes(s))) {
    throw new PipelineError(`第 ${from}～${to} 章的詞表階段（到 ${through}）已經完成`, "already-done");
  }

  const shared = { state: { glossary }, runId: randomUUID().slice(0, 8) };
  const contexts: Context[] = [];
  for (const id of chapterIds) {
    contexts.push(
      await buildContext(
        deps,
        { novelId, chapterId: id, ...(args.signal && { signal: args.signal }), ...(args.traceId && { traceId: args.traceId }) },
        opened(id),
        shared,
      ),
    );
  }

  const reports: ChapterReport[] = contexts.map((ctx) => ({
    novelId,
    chapterId: ctx.chapterId,
    alreadyCompleted: [...done],
    usage: ctx.usage,
  }));
  const report: BatchReport = {
    novelId,
    from,
    to,
    chapters: chapterIds,
    alreadyCompleted: [...done],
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

  for (const stage of wanted) {
    if (done.includes(stage)) continue;
    const started = Date.now();
    const usageBefore = totalUsage();
    const phase: Phase = {
      checkpoint: await deps.checkpoints?.open(novelId, stage, fingerprint(stage, shared.state.glossary, contexts)),
      reused: 0,
      modelCalls: 0,
      inFlight: 0,
      peakInFlight: 0,
    };
    let units = 0;
    let rounds: number | undefined;

    let results: unknown[];
    switch (stage) {
      case "extract-names":
        ({ reports: results, units } = await runExtractPhase(contexts, "names", concurrency, phase));
        break;
      case "extract-terms":
        ({ reports: results, units } = await runExtractPhase(contexts, "terms", concurrency, phase));
        break;
      case "classify":
        ({ reports: results, units } = await runClassifyPhase(deps, contexts, concurrency, phase));
        break;
      case "merge":
        ({ reports: results, units } = await runMergePhase(contexts, concurrency, phase));
        break;
      case "translate-names":
        ({ reports: results, units, rounds } = await runWordsPhase(contexts, "person", concurrency, phase));
        break;
      case "translate-terms":
        ({ reports: results, units, rounds } = await runWordsPhase(contexts, "term", concurrency, phase));
        break;
    }

    // 整個階段寫回後，範圍內每一章都標記完成，存一次詞表，再存各章的報告
    for (const ctx of contexts) shared.state.glossary = markStage(shared.state.glossary, ctx.chapterId, stage);
    await deps.glossaries.save(novelId, shared.state.glossary);
    const completedAt = new Date().toISOString();
    for (const [i, ctx] of contexts.entries()) {
      const chapterReport = reports[i] as ChapterReport;
      const result = results[i];
      if (stage === "extract-names") chapterReport.extractNames = result as ExtractReport;
      else if (stage === "extract-terms") chapterReport.extractTerms = result as ExtractReport;
      else if (stage === "classify") chapterReport.classify = result as ClassifyReport;
      else if (stage === "merge") chapterReport.merge = result as MergeReport;
      else if (stage === "translate-names") chapterReport.translateNames = result as TranslateReport;
      else chapterReport.translateTerms = result as TranslateReport;
      await deps.reports?.save(novelId, ctx.chapterId, {
        stage,
        chapterId: ctx.chapterId,
        completedAt,
        report: { ...(result as object), batch: { from, to, runId: shared.runId } },
      });
    }
    await deps.checkpoints?.clear(novelId, stage);
    report.ran.push(stage);
    report.reusedCalls += phase.reused;

    const finished = Date.now();
    const usageAfter = totalUsage();
    report.stages.push({
      stage,
      startedAt: new Date(started).toISOString(),
      finishedAt: new Date(finished).toISOString(),
      durationMs: finished - started,
      callPhaseMs: (phase.callsDoneAt ?? finished) - started,
      units,
      modelCalls: phase.modelCalls,
      reused: phase.reused,
      skipped: units - phase.modelCalls - phase.reused,
      peakInFlight: phase.peakInFlight,
      ...(rounds !== undefined && { rounds }),
      usage: {
        inputTokens: usageAfter.inputTokens - usageBefore.inputTokens,
        outputTokens: usageAfter.outputTokens - usageBefore.outputTokens,
        ...(usageAfter.cachedInputTokens !== undefined && {
          cachedInputTokens: usageAfter.cachedInputTokens - (usageBefore.cachedInputTokens ?? 0),
        }),
      },
    });
  }

  report.usage = totalUsage();
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - startedAll;
  return report;
}

// ---------- 階段一、二：提取 ----------

/** 回傳各章的 ExtractReport（與 contexts 同順序）。 */
async function runExtractPhase(
  contexts: readonly Context[],
  kind: ExtractKind,
  concurrency: number,
  phase: Phase,
): Promise<{ reports: ExtractReport[]; units: number }> {
  // 給模型的「已收錄」提示用這個階段開始時的詞表；同一階段裡別的大塊新抽到的詞，寫回時會被略過
  const snapshot = contexts[0]?.state.glossary as Glossary;
  const units = contexts.flatMap((ctx) => ctx.plan.big.map((_, index) => ({ ctx, index })));

  const results = await mapLimit(units, concurrency, ({ ctx, index }) =>
    cached<ExtractCallResult>(phase, `${ctx.chapterId}.${index}`, () => callExtract(ctx, kind, snapshot, index)),
  );
  phase.callsDoneAt = Date.now();

  const reports = contexts.map((): ExtractReport => ({ chunks: [] }));
  for (const [u, { ctx, index }] of units.entries()) {
    const { result, fresh } = results[u] as { result: ExtractCallResult; fresh: boolean };
    (reports[contexts.indexOf(ctx)] as ExtractReport).chunks.push(applyExtract(ctx, index, result));
    if (result && fresh) addUsage(ctx.usage, result.usage);
  }
  return { reports, units: units.length };
}

// ---------- 階段三：分類 ----------

/**
 * 候選組用整個範圍的新角色來找（新角色＝所有叫法都首次出現在範圍內；範圍開始前就有的兩個舊角色之間不重新判斷）。
 * 每組算在「組裡新角色最晚首次出現的那一章」：逐章流程裡，這組最早也要到那一章才會被判斷。
 * 參考文本取到範圍的最後一章。
 */
async function runClassifyPhase(
  deps: BatchDeps,
  contexts: readonly Context[],
  concurrency: number,
  phase: Phase,
): Promise<{ reports: ClassifyReport[]; units: number }> {
  const last = contexts[contexts.length - 1] as Context;
  const glossary = last.state.glossary;
  const order = new Map(contexts.map((ctx, i) => [ctx.chapterId, i]));
  const newIds = new Set(
    glossary.characters.filter((c) => c.forms.every((f) => order.has(f.firstChapter))).map((c) => c.id),
  );
  const groups = candidateGroups(glossary, newIds, deps.fuzzy ?? DEFAULT_FUZZY);

  const owner = (ids: readonly string[]): number =>
    Math.max(
      ...glossary.characters
        .filter((c) => ids.includes(c.id) && newIds.has(c.id))
        .flatMap((c) => c.forms.map((f) => order.get(f.firstChapter) ?? 0)),
    );
  const byChapter = contexts.map((): string[][] => []);
  for (const ids of groups) byChapter[owner(ids)]?.push(ids);

  const chapters = await last.loadChapters();
  const units = contexts.flatMap((ctx, c) =>
    (byChapter[c] as string[][]).map((ids, index) => ({
      ctx,
      index,
      total: (byChapter[c] as string[][]).length,
      ...classifyInput(glossary, chapters, ids),
    })),
  );

  const results = await mapLimit(units, concurrency, (u) =>
    u.passages.length === 0
      ? Promise.resolve({ result: undefined, fresh: false })
      : cached<ClassifyCallResult | undefined>(phase, `${u.ctx.chapterId}.${u.index}`, () =>
          guard("classify", { index: u.index, total: u.total }, () =>
            classifyGroup(u.ctx.deps.steps.classify, {
              characters: u.characters,
              passages: u.passages,
              ...callFor(u.ctx, "classify", u.index, u.total),
            }),
          ),
        ),
  );
  phase.callsDoneAt = Date.now();

  const reports = contexts.map((_, c): ClassifyReport => ({
    candidateGroups: (byChapter[c] as string[][]).length,
    merges: [],
    rejected: [],
  }));
  const redirect = new Redirect();
  for (const [i, u] of units.entries()) {
    const { result, fresh } = results[i] as { result: ClassifyCallResult | undefined; fresh: boolean };
    if (!result) continue;
    if (fresh) addUsage(u.ctx.usage, result.usage);
    applyClassify(u.ctx, redirect, reports[contexts.indexOf(u.ctx)] as ClassifyReport, result);
  }
  return { reports, units: units.length };
}

// ---------- 階段四：合併與定性別 ----------

/** 所有小塊用分類寫回後的詞表當快照同時判斷；寫回時共用一個 Redirect，後面的小塊回報的舊編號會轉到合併後的角色。 */
async function runMergePhase(
  contexts: readonly Context[],
  concurrency: number,
  phase: Phase,
): Promise<{ reports: MergeReport[]; units: number }> {
  const snapshot = contexts[0]?.state.glossary as Glossary;
  const units = contexts.flatMap((ctx) => {
    const chunks = smallChunks(ctx.plan);
    return chunks.map((items: ChapterItem[], index) => ({ ctx, items, index, total: chunks.length }));
  });

  const results = await mapLimit(units, concurrency, (u) =>
    cached<MergeCallResult>(phase, `${u.ctx.chapterId}.${u.index}`, () =>
      callMerge(u.ctx, snapshot, u.items, u.index, u.total),
    ),
  );
  phase.callsDoneAt = Date.now();

  const reports = contexts.map((): MergeReport => ({ chunks: [] }));
  const redirect = new Redirect();
  for (const [i, u] of units.entries()) {
    const { result, fresh } = results[i] as { result: MergeCallResult; fresh: boolean };
    if (result && fresh) addUsage(u.ctx.usage, result.usage);
    (reports[contexts.indexOf(u.ctx)] as MergeReport).chunks.push(
      applyMergeChunk(u.ctx, redirect, u.index, result),
    );
  }
  return { reports, units: units.length };
}

// ---------- 階段五、六：譯名（分群、打包、分輪） ----------

/**
 * 要翻的詞：還沒有譯名、而且出現在範圍內的詞（跟逐章流程一樣，之前章節漏翻的詞在這裡出現時也會翻）。
 * 分群（人名看字面、術語看包含關係），太大的群依包含關係分輪；同一輪裡把出現位置相近的單位打包成批，各批同時翻。
 * 每一輪全部回來後才寫回（給了就固定），下一輪的參考資訊才看得到這一輪的譯名。
 */
async function runWordsPhase(
  contexts: readonly Context[],
  kind: WordKind,
  concurrency: number,
  phase: Phase,
): Promise<{ reports: TranslateReport[]; units: number; rounds: number }> {
  const first = contexts[0] as Context;
  const last = contexts[contexts.length - 1] as Context;
  const state = first.state;
  const stage = kind === "person" ? "translate-names" : "translate-terms";
  const step = kind === "person" ? first.deps.steps.translateNames : first.deps.steps.translateTerms;
  const { maxWords } = DEFAULT_PACK_OPTIONS;

  // 參考段落取自範圍的最後一章之前（含）的所有章節
  const chapters = await last.loadChapters();
  const paragraphs = paragraphIndex(chapters);
  const rangeStart = chapters.findIndex((c) => c.id === first.chapterId);
  const owners = new Map(contexts.map((ctx, i) => [ctx.chapterId, i]));

  const pending = allWords(state.glossary).filter((w) => w.kind === kind && w.translation === undefined);
  const occ = occurrenceMap(paragraphs, pending);
  const words = pending.filter((w) => (occ.get(w.source) ?? []).some((i) => (paragraphs[i]?.chapterOrder ?? -1) >= rangeStart));

  // 分群與分輪：小群整群一個單位；太大的群依包含關係分輪，每個詞自己一個單位
  const rounds: Word[][][] = [];
  for (const group of kind === "person" ? nameGroups(words) : termGroups(words)) {
    if (group.length <= maxWords) (rounds[0] ??= []).push(group);
    else containmentRounds(group).forEach((ws, r) => (rounds[r] ??= []).push(...ws.map((w) => [w])));
  }

  const reports = contexts.map((): TranslateReport => ({ chunks: [], untranslated: [] }));
  let units = 0;
  for (const [r, roundUnits] of rounds.entries()) {
    if (!roundUnits || roundUnits.length === 0) continue;
    const batches = packBatches(roundUnits, occ);
    units += batches.length;
    // 每批記在「這批的詞最早在範圍內出現的那一章」（呼叫紀錄與報告都放那裡）
    const ownerOf = (batch: readonly Word[]): Context => {
      const at = Math.min(
        ...batch.flatMap((w) => (occ.get(w.source) ?? []).filter((i) => (paragraphs[i]?.chapterOrder ?? -1) >= rangeStart)),
      );
      return contexts[owners.get(paragraphs[at]?.chapterId ?? "") ?? 0] as Context;
    };

    const results = await mapLimit(batches, concurrency, (batch, b) => {
      const ctx = ownerOf(batch);
      const passagesText = renderBatchPassages(batchPassages(batch, occ, paragraphs));
      return cached<TranslateResult>(phase, `r${r}.${b}`, () =>
        guard(stage, { index: b, total: batches.length }, () =>
          translateBatch(step, {
            glossary: state.glossary,
            words: batch,
            passagesText,
            ...callFor(ctx, stage, b, batches.length),
          }),
        ),
      );
    });

    for (const [b, batch] of batches.entries()) {
      const ctx = ownerOf(batch);
      const { result, fresh } = results[b] as { result: TranslateResult; fresh: boolean };
      if (fresh) addUsage(ctx.usage, result.usage);
      const translated: { source: string; translation: string }[] = [];
      for (const t of result.translations) {
        const applied = setTranslation(state.glossary, t.source, t.translation);
        if (applied.applied) {
          state.glossary = applied.glossary;
          translated.push(t);
        }
      }
      const demoted: string[] = [];
      for (const source of result.notNames ?? []) {
        const moved = demoteToTerm(state.glossary, source);
        if (moved.applied) {
          state.glossary = moved.glossary;
          demoted.push(source);
        }
      }
      (reports[contexts.indexOf(ctx)] as TranslateReport).chunks.push({
        chunk: units - batches.length + b,
        skipped: false,
        translated,
        rejected: result.rejected,
        ...(demoted.length > 0 && { demoted }),
      });
    }
  }
  phase.callsDoneAt = Date.now();

  const g = state.glossary;
  for (const [i, ctx] of contexts.entries()) {
    (reports[i] as TranslateReport).untranslated =
      kind === "term"
        ? g.terms.filter((t) => t.firstChapter === ctx.chapterId && !t.translation).map((t) => t.source)
        : g.characters.flatMap((c) => c.forms.filter((f) => f.firstChapter === ctx.chapterId && !f.translation).map((f) => f.source));
  }
  return { reports, units, rounds: rounds.filter((r) => r && r.length > 0).length };
}
