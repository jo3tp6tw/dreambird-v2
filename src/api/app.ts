import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { ChunkLimits } from "../core/chunk";
import { ALL_STAGES, type AnyStage, isAnyStage, isTranslationStage } from "../core/stages";
import {
  type TranslationDeps,
  processTranslation,
  resetTranslationStage,
  runTranslationStage,
  translationStatus,
} from "../flows/translate-chapter";
import { MAX_BATCH_CONCURRENCY, processGlossaryBatch } from "../flows/batch-glossary";
import { processTranslationBatch } from "../flows/batch-translation";
import type { AnalysisStore } from "../ports/analysis-store";
import type { BatchCheckpointStore } from "../ports/batch-checkpoint-store";
import {
  type PipelineDeps,
  PipelineError,
  type PipelineErrorKind,
  StageFailedError,
  processChapter,
  resetStage,
  runStage,
  stageStatus,
} from "../flows/process-chapter";
import type { GlossaryStore } from "../ports/glossary-store";
import { LlmError } from "../ports/llm";
import { type NovelStore, NovelStoreError } from "../ports/novel-store";
import type { ReportStore } from "../ports/report-store";
import type { TraceStore } from "../ports/trace-store";
import { type WordMemory, WordMemoryError } from "../ports/word-memory";

export interface ApiDeps {
  novels: NovelStore;
  glossaries: GlossaryStore;
  reports?: ReportStore;
  /** 有的話，多章詞表流程中途失敗後重跑時，可以取用已完成的模型呼叫結果 */
  checkpoints?: BatchCheckpointStore;
  /** 有的話，可以查看每次呼叫模型的送出內容與回應 */
  traces?: TraceStore;
  /** 每章的分析檔（翻譯流程用） */
  analyses: AnalysisStore;
  steps: PipelineDeps["steps"] & TranslationDeps["steps"];
  /** 前文記憶；有的話翻譯後會檢查用詞是否跟前文一致 */
  memory?: WordMemory;
  /** 大小塊上限的預設值；請求可以覆寫 */
  limits?: Partial<ChunkLimits>;
}

/** 請求錯誤（格式不對）。 */
class BadRequest extends Error {}

interface ErrorBody {
  error: { code: string; message: string; stage?: string; unit?: number; totalUnits?: number };
}

const limitsShape = {
  bigMaxChars: z.number().int().positive().optional(),
  smallMaxChars: z.number().int().positive().optional(),
};
const processBodySchema = z.object(limitsShape).strict();
/** check: false 時翻譯後不檢查用詞（不用前文記憶），直接採用初譯；預設會檢查 */
const translateBodySchema = z.object({ ...limitsShape, check: z.boolean().optional() }).strict();
const stageBodySchema = z.object({ ...limitsShape, rerun: z.boolean().optional() }).strict();
const batchBodySchema = z
  .object({
    ...limitsShape,
    from: z.string().min(1),
    to: z.string().min(1),
    concurrency: z.number().int().min(1).max(MAX_BATCH_CONCURRENCY).optional(),
    /** 最遠跑到哪個階段：merge（一到四，預設）或 translate-terms（一到六） */
    through: z.enum(["merge", "translate-terms"]).optional(),
  })
  .strict();

const translateBatchBodySchema = z
  .object({
    ...limitsShape,
    from: z.string().min(1),
    to: z.string().min(1),
    concurrency: z.number().int().min(1).max(MAX_BATCH_CONCURRENCY).optional(),
    check: z.boolean().optional(),
    /** 只重新檢查：範圍內已有譯文，拿現有譯文當初譯、不重翻，從第一段開始依序檢查 */
    recheck: z.boolean().optional(),
  })
  .strict();

const PIPELINE_CODES: Record<PipelineErrorKind, string> = {
  "previous-not-done": "previous_not_done",
  "already-done": "already_done",
  "stage-order": "stage_order",
  "later-stages-done": "later_stages_done",
  "later-chapters-processed": "later_chapters_processed",
  "glossary-not-done": "glossary_not_done",
  "batch-range": "batch_range",
};

async function readOptionalJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("請求本體不是合法的 JSON");
  }
}

function parseBody<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`).join("; ");
    throw new BadRequest(`請求內容不合法：${detail}`);
  }
  return parsed.data;
}

function parseStage(value: string): AnyStage {
  if (!isAnyStage(value)) {
    throw new BadRequest(`沒有這個階段：${value}（可用：${ALL_STAGES.join("、")}）`);
  }
  return value;
}

/** 把任何錯誤轉成 HTTP 回應（狀態碼與穩定的錯誤代碼）。 */
export function describeError(error: unknown): {
  status: ContentfulStatusCode;
  body: ErrorBody;
  headers?: Record<string, string>;
} {
  let where: Pick<ErrorBody["error"], "stage" | "unit" | "totalUnits"> = {};
  let cause: unknown = error;

  if (error instanceof StageFailedError) {
    where = {
      stage: error.stage,
      ...(error.unit && { unit: error.unit.index, totalUnits: error.unit.total }),
    };
    cause = error.cause;
  }

  const make = (status: ContentfulStatusCode, code: string, message: string, headers?: Record<string, string>) => ({
    status,
    body: { error: { code, message, ...where } } satisfies ErrorBody,
    ...(headers && { headers }),
  });

  if (cause instanceof BadRequest) return make(400, "bad_request", cause.message);

  if (cause instanceof PipelineError) return make(409, PIPELINE_CODES[cause.kind], cause.message);

  if (cause instanceof NovelStoreError) {
    if (cause.kind === "not-found") return make(404, "not_found", cause.message);
    if (cause.kind === "unsafe-path") return make(400, "bad_request", cause.message);
    return make(422, "invalid_data", cause.message);
  }

  if (cause instanceof LlmError) {
    const code = `llm_${cause.kind}`;
    if (cause.kind === "rate_limit") {
      const retryAfter =
        cause.retryAfterMs !== undefined ? { "Retry-After": String(Math.ceil(cause.retryAfterMs / 1000)) } : undefined;
      return make(429, code, cause.message, retryAfter);
    }
    if (cause.kind === "timeout") return make(504, code, cause.message);
    if (cause.kind === "aborted") return make(499 as ContentfulStatusCode, code, cause.message);
    return make(502, code, cause.message);
  }

  if (cause instanceof WordMemoryError) return make(502, "word_memory_unavailable", cause.message);

  return make(500, "internal_error", "內部錯誤");
}

export function createApp(deps: ApiDeps): Hono {
  const app = new Hono();
  /** 同一本小說同時只允許一個會改動詞表的操作，避免互相覆蓋 */
  const running = new Set<string>();

  const pipeline = (limits?: Partial<ChunkLimits>): PipelineDeps => ({
    novels: deps.novels,
    glossaries: deps.glossaries,
    steps: deps.steps,
    ...(deps.reports && { reports: deps.reports }),
    limits: { ...deps.limits, ...stripUndefined(limits ?? {}) },
  });

  const translation = (limits?: Partial<ChunkLimits>, check = true): TranslationDeps => ({
    novels: deps.novels,
    glossaries: deps.glossaries,
    analyses: deps.analyses,
    steps: deps.steps,
    // 不檢查：不給前文記憶，翻譯流程就會略過檢查
    ...(check && deps.memory && { memory: deps.memory }),
    ...(deps.reports && { reports: deps.reports }),
    limits: { ...deps.limits, ...stripUndefined(limits ?? {}) },
  });

  /** 同一本小說同時只跑一個；已經有在跑時回 409 busy。 */
  async function exclusive<T>(novelId: string, work: () => Promise<T>): Promise<T | "busy"> {
    if (running.has(novelId)) return "busy";
    running.add(novelId);
    try {
      return await work();
    } finally {
      running.delete(novelId);
    }
  }

  const busy = (novelId: string): { error: ErrorBody["error"] } => ({
    error: { code: "busy", message: `小說 ${novelId} 已有操作正在進行` },
  });

  app.get("/health", (c) => c.json({ status: "ok" }));

  app.get("/novels/:novelId/glossary", async (c) => {
    return c.json(await deps.glossaries.get(c.req.param("novelId")));
  });

  // ---- 多章詞表流程（選用）：一段連續章節一起跑階段一到四，各階段內的模型呼叫同時送出 ----
  app.post("/novels/:novelId/glossary/batch", async (c) => {
    const { novelId } = c.req.param();
    const { from, to, concurrency, through, ...limits } = parseBody(batchBodySchema, await readOptionalJson(c.req.raw));
    const result = await exclusive<unknown>(novelId, () =>
      processGlossaryBatch(
        { ...pipeline(limits), ...(deps.checkpoints && { checkpoints: deps.checkpoints }) },
        {
          novelId,
          from,
          to,
          ...(concurrency !== undefined && { concurrency }),
          ...(through !== undefined && { through }),
          signal: c.req.raw.signal,
        },
      ),
    );
    return result === "busy" ? c.json(busy(novelId), 409) : c.json(result);
  });

  // ---- 多章翻譯流程（選用）：一段連續章節一起翻譯（視角、正文＋依序檢查、標題） ----
  app.post("/novels/:novelId/translate/batch", async (c) => {
    const { novelId } = c.req.param();
    const { from, to, concurrency, check, recheck, ...limits } = parseBody(translateBatchBodySchema, await readOptionalJson(c.req.raw));
    const result = await exclusive<unknown>(novelId, () =>
      processTranslationBatch(
        { ...translation(limits, check ?? true), ...(deps.checkpoints && { checkpoints: deps.checkpoints }) },
        { novelId, from, to, ...(concurrency !== undefined && { concurrency }), ...(recheck && { recheck }), signal: c.req.raw.signal },
      ),
    );
    return result === "busy" ? c.json(busy(novelId), 409) : c.json(result);
  });

  // ---- 整章：把還沒完成的階段依序跑完 ----
  app.post("/novels/:novelId/chapters/:chapterId/process", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const body = parseBody(processBodySchema, await readOptionalJson(c.req.raw));
    const result = await exclusive<unknown>(novelId, () =>
      processChapter(pipeline(body), { novelId, chapterId, signal: c.req.raw.signal }),
    );
    return result === "busy" ? c.json(busy(novelId), 409) : c.json(result);
  });

  // ---- 翻譯：把還沒完成的翻譯階段依序跑完（翻譯沒完成時從斷掉的小塊繼續） ----
  app.post("/novels/:novelId/chapters/:chapterId/translate", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const { check, ...limits } = parseBody(translateBodySchema, await readOptionalJson(c.req.raw));
    const result = await exclusive<unknown>(novelId, () =>
      processTranslation(translation(limits, check ?? true), { novelId, chapterId, signal: c.req.raw.signal }),
    );
    return result === "busy" ? c.json(busy(novelId), 409) : c.json(result);
  });

  app.get("/novels/:novelId/chapters/:chapterId/translation", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const items = await deps.novels.getTranslation(novelId, chapterId);
    if (!items) {
      return c.json<ErrorBody>({ error: { code: "not_found", message: `第 ${chapterId} 章還沒有譯文` } }, 404);
    }
    return c.json({ novelId, chapterId, items });
  });

  /** 分析檔：視角、暫時術語、翻譯進度與章節術語 */
  app.get("/novels/:novelId/chapters/:chapterId/analysis", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const analysis = await deps.analyses.get(novelId, chapterId);
    if (!analysis) {
      return c.json<ErrorBody>({ error: { code: "not_found", message: `第 ${chapterId} 章還沒有分析檔` } }, 404);
    }
    return c.json(analysis);
  });

  // ---- 單獨管理每個階段 ----
  app.get("/novels/:novelId/chapters/:chapterId/stages", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const stages = [
      ...(await stageStatus(pipeline(), { novelId, chapterId })),
      ...(await translationStatus(translation(), { novelId, chapterId })),
    ];
    return c.json({ novelId, chapterId, stages });
  });

  app.get("/novels/:novelId/chapters/:chapterId/stages/:stage", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const stage = parseStage(c.req.param("stage"));
    const record = await deps.reports?.get(novelId, chapterId, stage);
    if (!record) {
      return c.json<ErrorBody>({ error: { code: "not_found", message: `第 ${chapterId} 章的 ${stage} 還沒有報告` } }, 404);
    }
    return c.json(record);
  });

  /** 這個階段每一次呼叫模型的紀錄（送出的 system 與 messages、回應或錯誤，含重試的每一次嘗試） */
  app.get("/novels/:novelId/chapters/:chapterId/stages/:stage/trace", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const stage = parseStage(c.req.param("stage"));
    const entries = (await deps.traces?.read(novelId, chapterId, stage)) ?? [];
    return c.json({ novelId, chapterId, stage, count: entries.length, entries });
  });

  app.post("/novels/:novelId/chapters/:chapterId/stages/:stage", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const stage = parseStage(c.req.param("stage"));
    const { rerun, ...limits } = parseBody(stageBodySchema, await readOptionalJson(c.req.raw));
    const args = { novelId, chapterId, ...(rerun !== undefined && { rerun }), signal: c.req.raw.signal };
    const result = await exclusive<unknown>(novelId, () =>
      isTranslationStage(stage)
        ? runTranslationStage(translation(limits), { ...args, stage })
        : runStage(pipeline(limits), { ...args, stage }),
    );
    return result === "busy" ? c.json(busy(novelId), 409) : c.json(result);
  });

  app.delete("/novels/:novelId/chapters/:chapterId/stages/:stage", async (c) => {
    const { novelId, chapterId } = c.req.param();
    const stage = parseStage(c.req.param("stage"));
    const result = await exclusive<{ stages: AnyStage[] }>(novelId, () =>
      isTranslationStage(stage)
        ? resetTranslationStage(translation(), { novelId, chapterId, stage })
        : resetStage(pipeline(), { novelId, chapterId, stage }),
    );
    return result === "busy" ? c.json(busy(novelId), 409) : c.json({ novelId, chapterId, reset: stage, ...result });
  });

  app.notFound((c) =>
    c.json<ErrorBody>({ error: { code: "not_found", message: `沒有這個路徑：${c.req.method} ${c.req.path}` } }, 404),
  );

  app.onError((error, c) => {
    const { status, body, headers } = describeError(error);
    if (status === 500) console.error(error);
    return c.json(body, status, headers);
  });

  return app;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
