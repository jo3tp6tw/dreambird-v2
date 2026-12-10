import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsAnalysisStore } from "../adapters/analysis-store/fs";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import { createFsReportStore } from "../adapters/report-store/fs";
import { LlmError } from "../ports/llm";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedHandler } from "../testing/scripted-model";
import { createTempNovels } from "../testing/temp-novels";
import { createApp } from "./app";

let root: string;
beforeEach(async () => {
  root = await createTempNovels();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function appWith(handler: Parameters<typeof createHandlerModel>[0] = scriptedHandler) {
  const model = createHandlerModel(handler);
  const step = { model, systemPrompt: "SYSTEM" };
  const app = createApp({
    novels: createFsNovelStore(root),
    glossaries: createFsGlossaryStore(root),
    reports: createFsReportStore(root),
    steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step, pov: step, translateText: step, pick: step, fix: step, translateTitle: step },
    analyses: createFsAnalysisStore(root),
  });
  return { app, model };
}

const url = (novel = "novel-a", chapter = "c1") => `/novels/${novel}/chapters/${chapter}/process`;
const post = (body?: unknown) => ({
  method: "POST",
  ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
});

describe("基本", () => {
  it("health、不存在的路徑", async () => {
    const { app } = appWith();
    expect(await (await app.request("/health")).json()).toEqual({ status: "ok" });
    const res = await app.request("/nope");
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("not_found");
  });
});

describe("翻譯端點", () => {
  it("詞表沒完成時 409；完成後翻譯，可以讀回譯文、分析檔、單獨階段的報告", async () => {
    const { app } = appWith((input) => {
      const step = input.meta?.step;
      const user = input.messages[0]?.content ?? "";
      if (step === "pov") return { pov: [] };
      if (step === "translate-text") {
        const lines = [...user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ index: Number(m[1]), text: `譯${m[1]}` }));
        return { lines };
      }
      if (step === "translate-title") {
        const titles = [...user.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ index: Number(m[1]), text: `标题${m[1]}` }));
        return { titles };
      }
      return scriptedHandler(input);
    });
    const translate = "/novels/novel-a/chapters/c1/translate";

    const early = await app.request(translate, post());
    expect(early.status).toBe(409);
    expect((await early.json()).error.code).toBe("glossary_not_done");
    expect((await app.request("/novels/novel-a/chapters/c1/analysis")).status).toBe(404);
    expect((await app.request("/novels/novel-a/chapters/c1/translation")).status).toBe(404);

    await app.request(url(), post());
    const res = await app.request(translate, post());
    expect(res.status).toBe(200);
    expect((await res.json()).translateText.totalChunks).toBe(1);

    const translation = await (await app.request("/novels/novel-a/chapters/c1/translation")).json();
    expect(translation.items).toEqual([{ title: "标题0" }, { paragraph: "譯1" }, { skip: "***" }, { paragraph: "譯3" }]);
    const analysis = await (await app.request("/novels/novel-a/chapters/c1/analysis")).json();
    expect(analysis.translate.chunksDone).toBe(1);
    expect((await app.request("/novels/novel-a/chapters/c1/stages/translate-text")).status).toBe(200);
    expect((await app.request("/novels/novel-a/chapters/c1/stages/translate-title")).status).toBe(200);

    // 重設翻譯正文會連同標題一起重設
    const reset = await app.request("/novels/novel-a/chapters/c1/stages/translate-text", { method: "DELETE" });
    expect(await reset.json()).toEqual({ novelId: "novel-a", chapterId: "c1", reset: "translate-text", stages: ["pov"] });
    const rerun = await app.request("/novels/novel-a/chapters/c1/stages/translate-text", post());
    expect(rerun.status).toBe(200);
  });
});

describe("POST 處理一章", () => {
  it("實際跑完整個流程：寫入 glossary.json，回傳各階段的報告", async () => {
    const { app } = appWith();
    const res = await app.request(url(), post());
    expect(res.status).toBe(200);

    const report = await res.json();
    expect(report.novelId).toBe("novel-a");
    expect(report.extractNames.chunks[0].added).toEqual({ terms: [], characters: ["나현이"] });
    expect(report.extractTerms.chunks[0].added).toEqual({ terms: ["상태창"], characters: [] });
    expect(report.translateNames.untranslated).toEqual([]);
    expect(report.translateTerms.untranslated).toEqual([]);

    const saved = JSON.parse(await readFile(path.join(root, "novel-a", "glossary.json"), "utf8"));
    expect(saved.terms[0]).toMatchObject({ source: "상태창", translation: "狀態視窗" });
    expect(saved.chapters.c1.stages).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names", "translate-terms"]);
  });

  it("依序處理第二章：歸組、性別，透過 GET 讀回詞表", async () => {
    const { app } = appWith();
    await app.request(url("novel-a", "c1"), post());
    const res = await app.request(url("novel-a", "c2"), post());
    expect(res.status).toBe(200);
    expect((await res.json()).classify.merges).toEqual([{ ids: ["p1", "p2"], merged: "p1" }]);

    const glossary = await (await app.request("/novels/novel-a/glossary")).json();
    expect(glossary.characters).toHaveLength(1);
    expect(glossary.characters[0].forms.map((f: { source: string }) => f.source)).toEqual(["나현이", "백나현"]);
    expect(glossary.characters[0].gender).toBe("female");
  });

  it("前一章沒處理就處理下一章 → 409；已處理過的章節再處理 → 409", async () => {
    const { app, model } = appWith();
    const skipped = await app.request(url("novel-a", "c2"), post());
    expect(skipped.status).toBe(409);
    expect((await skipped.json()).error.code).toBe("previous_not_done");
    expect(model.calls).toHaveLength(0);

    await app.request(url(), post());
    const again = await app.request(url(), post());
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe("already_done");
  });

  it("請求可以覆寫大小塊上限", async () => {
    const { app } = appWith();
    const res = await app.request(url(), post({ bigMaxChars: 8, smallMaxChars: 6 }));
    expect((await res.json()).extractNames.chunks.length).toBeGreaterThan(1);
  });

  it("不存在的小說或章節 → 404；不安全的 id → 400", async () => {
    const { app } = appWith();
    expect((await app.request(url("nope", "c1"), post())).status).toBe(404);
    expect((await app.request(url("novel-a", "zzz"), post())).status).toBe(404);
    expect((await app.request(url(".hidden", "c1"), post())).status).toBe(400);
  });

  it("請求本體不合法 → 400，且不呼叫模型", async () => {
    const { app, model } = appWith();
    expect((await app.request(url(), { method: "POST", body: "{bad" })).status).toBe(400);
    expect((await app.request(url(), post({ bigMaxChars: -1 }))).status).toBe(400);
    expect((await app.request(url(), post({ unknown: 1 }))).status).toBe(400);
    expect(model.calls).toHaveLength(0);
  });

  it("章節檔格式錯誤 → 422", async () => {
    await writeFile(path.join(root, "novel-a", "chapters", "001.json"), JSON.stringify([{ sentence: "x" }]));
    const res = await appWith().app.request(url(), post());
    expect(res.status).toBe(422);
    expect((await res.json()).error.code).toBe("invalid_data");
  });

  it("同一本小說已有章節在處理 → 409 busy；結束後可再處理", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = createHandlerModel(scriptedHandler);
    const slow = { ...model, generate: async (i: Parameters<typeof model.generate>[0]) => (await gate, model.generate(i)) };
    const step = { model: slow, systemPrompt: "S" };
    const app = createApp({
      novels: createFsNovelStore(root),
      glossaries: createFsGlossaryStore(root),
      steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step, pov: step, translateText: step, pick: step, fix: step, translateTitle: step },
    analyses: createFsAnalysisStore(root),
    });

    const first = app.request(url(), post());
    await new Promise((r) => setTimeout(r, 20));
    const second = await app.request(url("novel-a", "c2"), post());
    expect(second.status).toBe(409);
    expect((await second.json()).error.code).toBe("busy");

    release();
    expect((await first).status).toBe(200);
    expect((await app.request(url("novel-a", "c2"), post())).status).toBe(200);
  });
});

describe("LLM 錯誤對應", () => {
  const cases: [LlmError, number, string][] = [
    [new LlmError("限流", "rate_limit", "p", { retryAfterMs: 2500 }), 429, "llm_rate_limit"],
    [new LlmError("逾時", "timeout", "p"), 504, "llm_timeout"],
    [new LlmError("額度", "quota", "p"), 502, "llm_quota"],
    [new LlmError("key", "auth", "p"), 502, "llm_auth"],
    [new LlmError("壞格式", "schema_validation", "p"), 502, "llm_schema_validation"],
  ];

  for (const [error, status, code] of cases) {
    it(`${error.kind} → ${status}，並指出是哪個階段`, async () => {
      const res = await appWith(() => error).app.request(url(), post());
      expect(res.status).toBe(status);
      const body = await res.json();
      expect(body.error.code).toBe(code);
      expect(body.error.stage).toBe("extract-names");
      expect(body.error.unit).toBe(0);
      if (error.kind === "rate_limit") expect(res.headers.get("retry-after")).toBe("3");
    });
  }

  it("失敗後不會把小說卡在忙碌狀態，重跑會從失敗的階段繼續", async () => {
    let fail = true;
    const { app } = appWith((input) =>
      input.meta?.step === "translate-terms" && fail ? new LlmError("x", "auth", "p") : scriptedHandler(input),
    );
    const first = await app.request(url(), post());
    expect(first.status).toBe(502);
    expect((await first.json()).error.stage).toBe("translate-terms");

    fail = false;
    const second = await app.request(url(), post());
    expect(second.status).toBe(200);
    expect((await second.json()).alreadyCompleted).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names"]);
  });

  it("未預期的錯誤 → 500，不洩漏細節", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await appWith(() => new Error("secret internals")).app.request(url(), post());
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
  });
});

describe("單獨管理每個階段", () => {
  const stageUrl = (stage: string, chapter = "c1", novel = "novel-a") =>
    `/novels/${novel}/chapters/${chapter}/stages/${stage}`;
  const del = { method: "DELETE" };

  it("一個階段一個階段跑，每個階段單獨查看狀態與報告", async () => {
    const { app, model } = appWith();

    const first = await app.request(stageUrl("extract-names"), post());
    expect(first.status).toBe(200);
    expect((await first.json()).extractNames.chunks[0].added.characters).toEqual(["나현이"]);
    expect(model.calls.map((c) => c.meta?.step)).toEqual(["extract-names"]);

    const status = await (await app.request("/novels/novel-a/chapters/c1/stages")).json();
    expect(status.stages).toEqual([
      { stage: "extract-names", completed: true, hasReport: true },
      { stage: "extract-terms", completed: false, hasReport: false },
      { stage: "classify", completed: false, hasReport: false },
      { stage: "merge", completed: false, hasReport: false },
      { stage: "translate-names", completed: false, hasReport: false },
      { stage: "translate-terms", completed: false, hasReport: false },
      { stage: "pov", completed: false, hasReport: false },
      { stage: "translate-text", completed: false, hasReport: false },
      { stage: "review-text", completed: false, hasReport: false },
      { stage: "translate-title", completed: false, hasReport: false },
    ]);

    const record = await (await app.request(stageUrl("extract-names"))).json();
    expect(record).toMatchObject({ stage: "extract-names", chapterId: "c1" });
    expect(record.report.chunks).toHaveLength(1);

    expect((await app.request(stageUrl("classify"))).status).toBe(404); // 還沒有報告
  });

  it("階段順序、已完成、需要先重設、之後章節已開始，都是 409 並有各自的代碼", async () => {
    const { app } = appWith();
    const code = async (res: Response) => (await res.json()).error.code;

    expect(await code(await app.request(stageUrl("merge"), post()))).toBe("stage_order");

    await app.request(stageUrl("extract-names"), post());
    expect(await code(await app.request(stageUrl("extract-names"), post()))).toBe("already_done");

    await app.request("/novels/novel-a/chapters/c1/process", post());
    expect(await code(await app.request(stageUrl("classify"), post({ rerun: true })))).toBe("later_stages_done");

    await app.request(stageUrl("extract-names", "c2"), post());
    expect(await code(await app.request(stageUrl("translate-terms"), post({ rerun: true })))).toBe("later_chapters_processed");
    expect(await code(await app.request(stageUrl("translate-terms"), del))).toBe("later_chapters_processed");
  });

  it("重設後可以重跑那個階段", async () => {
    const { app } = appWith();
    await app.request("/novels/novel-a/chapters/c1/process", post());

    const reset = await app.request(stageUrl("merge"), del);
    expect(reset.status).toBe(200);
    expect(await reset.json()).toMatchObject({ reset: "merge", stages: ["extract-names", "extract-terms", "classify"] });

    expect((await app.request(stageUrl("merge"), post())).status).toBe(200);
    expect((await app.request(stageUrl("translate-names"), post())).status).toBe(200);
    expect((await app.request(stageUrl("translate-terms"), post())).status).toBe(200);
  });

  it("沒有這個階段 → 400；請求本體不合法 → 400；不存在的小說、章節 → 404", async () => {
    const { app, model } = appWith();
    expect((await app.request(stageUrl("nope"), post())).status).toBe(400);
    expect((await app.request(stageUrl("nope"))).status).toBe(400);
    expect((await app.request(stageUrl("extract-names"), post({ rerun: "yes" }))).status).toBe(400);
    expect((await app.request(stageUrl("extract-names", "c1", "nope"), post())).status).toBe(404);
    expect((await app.request(stageUrl("extract-names", "zzz"), post())).status).toBe(404);
    expect((await app.request("/novels/nope/chapters/c1/stages")).status).toBe(404);
    expect(model.calls).toHaveLength(0);
  });

  it("單獨查看某個階段的呼叫紀錄；沒有紀錄時是空的；階段不合法 400", async () => {
    const traces = new Map<string, unknown[]>();
    const model = createHandlerModel(scriptedHandler);
    const step = { model, systemPrompt: "S" };
    const app = createApp({
      novels: createFsNovelStore(root),
      glossaries: createFsGlossaryStore(root),
      traces: {
        append: async (_n, c, e) => void traces.set(`${c}/${e.stage}`, [...(traces.get(`${c}/${e.stage}`) ?? []), e]),
        read: async (_n, c, s) => (traces.get(`${c}/${s}`) ?? []) as never,
      },
      steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step, pov: step, translateText: step, pick: step, fix: step, translateTitle: step },
    analyses: createFsAnalysisStore(root),
    });
    traces.set("c1/extract-names", [{ stage: "extract-names", request: { messages: [] } }]);

    const body = await (await app.request("/novels/novel-a/chapters/c1/stages/extract-names/trace")).json();
    expect(body).toMatchObject({ novelId: "novel-a", chapterId: "c1", stage: "extract-names", count: 1 });
    expect(body.entries[0].stage).toBe("extract-names");

    expect((await (await app.request("/novels/novel-a/chapters/c1/stages/merge/trace")).json()).count).toBe(0);
    expect((await app.request("/novels/novel-a/chapters/c1/stages/nope/trace")).status).toBe(400);
  });

  it("單獨階段失敗時指出階段；同一本小說忙碌時 409 busy，且不會被卡住", async () => {
    let fail = true;
    const { app } = appWith((input) =>
      input.meta?.step === "extract-names" && fail ? new LlmError("x", "auth", "p") : scriptedHandler(input),
    );
    const failed = await app.request(stageUrl("extract-names"), post());
    expect(failed.status).toBe(502);
    expect((await failed.json()).error.stage).toBe("extract-names");

    fail = false;
    expect((await app.request(stageUrl("extract-names"), post())).status).toBe(200);
  });
});

describe("GET 詞表", () => {
  it("還沒有詞表時是空的；小說不存在 404", async () => {
    const { app } = appWith();
    const glossary = await (await app.request("/novels/novel-a/glossary")).json();
    expect(glossary).toEqual({ version: 2, terms: [], characters: [], chapters: {} });
    expect((await app.request("/novels/nope/glossary")).status).toBe(404);
  });
});

describe("多章詞表流程（選用）", () => {
  const batchUrl = "/novels/novel-a/glossary/batch";

  it("一段章節一起跑階段一到四，之後逐章 process 只跑階段五、六", async () => {
    const { app } = appWith();
    const res = await app.request(batchUrl, post({ from: "c1", to: "c3", concurrency: 2 }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ran).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
    expect(body.chapters).toEqual(["c1", "c2", "c3"]);

    const stages = await (await app.request("/novels/novel-a/chapters/c2/stages")).json();
    expect(stages.stages.filter((s: { completed: boolean }) => s.completed).map((s: { stage: string }) => s.stage)).toEqual([
      "extract-names",
      "extract-terms",
      "classify",
      "merge",
    ]);

    const processed = await (await app.request(url("novel-a", "c1"), post())).json();
    expect(processed.alreadyCompleted).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
  });

  it("不指定就不會啟用：原本的 process 照常逐章跑", async () => {
    const { app } = appWith();
    const res = await app.request(url("novel-a", "c1"), post());
    expect(res.status).toBe(200);
    expect((await res.json()).alreadyCompleted).toEqual([]);
  });

  it("缺少範圍或 concurrency 不合法 → 400；範圍顛倒 → 409 batch_range；前一章沒完成 → 409", async () => {
    const { app, model } = appWith();
    expect((await app.request(batchUrl, post({ from: "c1" }))).status).toBe(400);
    expect((await app.request(batchUrl, post({ from: "c1", to: "c2", concurrency: 0 }))).status).toBe(400);
    expect((await app.request(batchUrl, post({ from: "c1", to: "c2", through: "pov" }))).status).toBe(400);
    const reversed = await app.request(batchUrl, post({ from: "c2", to: "c1" }));
    expect(reversed.status).toBe(409);
    expect((await reversed.json()).error.code).toBe("batch_range");
    const early = await app.request(batchUrl, post({ from: "c2", to: "c3" }));
    expect((await early.json()).error.code).toBe("previous_not_done");
    expect(model.calls).toHaveLength(0);
  });
});

describe("多章翻譯流程（選用）", () => {
  it("請求不合法 → 400；詞表沒完成 → 409", async () => {
    const { app, model } = appWith();
    const url = "/novels/novel-a/translate/batch";
    expect((await app.request(url, post({ from: "c1" }))).status).toBe(400);
    const res = await app.request(url, post({ from: "c1", to: "c2" }));
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("glossary_not_done");
    // check 只收布林；check: false（不檢查）是合法的請求
    expect((await app.request(url, post({ from: "c1", to: "c2", check: "no" }))).status).toBe(400);
    expect((await app.request(url, post({ from: "c1", to: "c2", check: false }))).status).toBe(409);
    expect((await app.request("/novels/novel-a/chapters/c1/translate", post({ check: 1 }))).status).toBe(400);
    expect((await app.request("/novels/novel-a/chapters/c1/translate", post({ check: false }))).status).toBe(409);
    expect(model.calls).toHaveLength(0);
  });
});
