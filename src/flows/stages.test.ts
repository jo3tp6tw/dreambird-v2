import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import { createFsReportStore } from "../adapters/report-store/fs";
import { STAGES, parseGlossary } from "../core/glossary";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedHandler } from "../testing/scripted-model";
import { createTempNovels } from "../testing/temp-novels";
import { PipelineError, type PipelineDeps, processChapter, resetStage, runStage, stageStatus } from "./process-chapter";

let root: string;
beforeEach(async () => {
  root = await createTempNovels();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup() {
  const model = createHandlerModel(scriptedHandler);
  const step = { model, systemPrompt: "SYSTEM" };
  const deps: PipelineDeps = {
    novels: createFsNovelStore(root),
    glossaries: createFsGlossaryStore(root),
    reports: createFsReportStore(root),
    steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step },
  };
  const calls = (name: string) => model.calls.filter((c) => c.meta?.step === name);
  const glossary = async () =>
    parseGlossary(JSON.parse(await readFile(path.join(root, "novel-a", "glossary.json"), "utf8")));
  return { deps, model, calls, glossary };
}

const base = { novelId: "novel-a" };

describe("單獨執行一個階段", () => {
  it("可以一個階段一個階段跑，每個階段只做自己的事並存下報告", async () => {
    const { deps, calls, glossary } = setup();

    const extract = await runStage(deps, { ...base, chapterId: "c1", stage: "extract-names" });
    expect(extract.extractNames?.chunks[0]?.added.characters).toEqual(["나현이"]);
    expect(extract.extractTerms).toBeUndefined();
    expect(calls("extract-terms")).toHaveLength(0);
    expect((await glossary()).terms).toEqual([]); // 术语還沒抽
    expect((await glossary()).chapters.c1?.stages).toEqual(["extract-names"]);

    const terms = await runStage(deps, { ...base, chapterId: "c1", stage: "extract-terms" });
    expect(terms.extractTerms?.chunks[0]?.added.terms).toEqual(["상태창"]);
    expect(calls("merge-characters")).toHaveLength(0);

    await runStage(deps, { ...base, chapterId: "c1", stage: "classify" });
    await runStage(deps, { ...base, chapterId: "c1", stage: "merge" });
    expect(calls("translate-names")).toHaveLength(0);

    await runStage(deps, { ...base, chapterId: "c1", stage: "translate-names" });
    expect((await glossary()).characters[0]?.forms[0]?.translation).toBe("娜賢");
    expect((await glossary()).terms[0]?.translation).toBeUndefined(); // 术语譯名還沒跑
    expect(calls("translate-terms")).toHaveLength(0);

    await runStage(deps, { ...base, chapterId: "c1", stage: "translate-terms" });
    const g = await glossary();
    expect(g.terms[0]?.translation).toBe("狀態視窗");
    expect(g.chapters.c1?.stages).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names", "translate-terms"]);

    // 每個階段的報告都存下來了
    const record = await deps.reports?.get("novel-a", "c1", "extract-names");
    expect(record?.stage).toBe("extract-names");
    expect((record?.report as { chunks: unknown[] }).chunks).toHaveLength(1);
    expect(await deps.reports?.get("novel-a", "c1", "translate-terms")).toBeDefined();
  });

  it("階段順序：前面的階段沒完成就不能跑後面的；前一章沒完成就不能跑下一章", async () => {
    const { deps, model } = setup();
    const skipOrder = await runStage(deps, { ...base, chapterId: "c1", stage: "merge" }).catch((e) => e);
    expect(skipOrder).toBeInstanceOf(PipelineError);
    expect(skipOrder.kind).toBe("stage-order");
    expect(skipOrder.message).toContain("extract-names、extract-terms、classify");

    const skipChapter = await runStage(deps, { ...base, chapterId: "c2", stage: "extract-names" }).catch((e) => e);
    expect(skipChapter.kind).toBe("previous-not-done");
    expect(model.calls).toHaveLength(0);
  });

  it("已完成的階段：沒指定 rerun 不能重跑", async () => {
    const { deps } = setup();
    await runStage(deps, { ...base, chapterId: "c1", stage: "extract-names" });
    const error = await runStage(deps, { ...base, chapterId: "c1", stage: "extract-names" }).catch((e) => e);
    expect(error.kind).toBe("already-done");
  });

  it("重跑最後完成的階段是安全的：提取不會重複加詞、合併不會重複計票", async () => {
    const { deps, glossary } = setup();
    await processChapter(deps, { ...base, chapterId: "c1" });
    await processChapter(deps, { ...base, chapterId: "c2" });
    const before = await glossary();
    expect(before.characters[0]?.genderVotes).toEqual({ male: 0, female: 1 });

    // 這時 c2 已完成、之後的 c3 還沒開始：可以重設後重跑 c2 的合併
    await resetStage(deps, { ...base, chapterId: "c2", stage: "merge" });
    await runStage(deps, { ...base, chapterId: "c2", stage: "merge" });
    const after = await glossary();
    expect(after.characters[0]?.genderVotes).toEqual({ male: 0, female: 1 }); // 沒有重複計票
    expect(after.characters[0]?.genderEvidence).toHaveLength(1);
  });

  it("要重跑的階段之後還有完成的階段 → 擋下，要先重設", async () => {
    const { deps } = setup();
    await processChapter(deps, { ...base, chapterId: "c1" });
    const error = await runStage(deps, { ...base, chapterId: "c1", stage: "classify", rerun: true }).catch((e) => e);
    expect(error.kind).toBe("later-stages-done");
    expect(error.message).toContain("merge、translate-names、translate-terms");
  });

  it("之後的章節已經開始處理 → 不能重跑或重設這一章", async () => {
    const { deps } = setup();
    await processChapter(deps, { ...base, chapterId: "c1" });
    await runStage(deps, { ...base, chapterId: "c2", stage: "extract-names" });

    const rerun = await runStage(deps, { ...base, chapterId: "c1", stage: "translate-terms", rerun: true }).catch((e) => e);
    expect(rerun.kind).toBe("later-chapters-processed");
    const reset = await resetStage(deps, { ...base, chapterId: "c1", stage: "translate-terms" }).catch((e) => e);
    expect(reset.kind).toBe("later-chapters-processed");
  });
});

describe("重設與狀態", () => {
  it("重設只動進度，不回復資料；已給的譯名仍然固定", async () => {
    const { deps, glossary } = setup();
    await processChapter(deps, { ...base, chapterId: "c1" });

    const result = await resetStage(deps, { ...base, chapterId: "c1", stage: "classify" });
    expect(result.stages).toEqual(["extract-names", "extract-terms"]);
    const g = await glossary();
    expect(g.terms[0]?.translation).toBe("狀態視窗"); // 資料還在

    // 重跑翻譯階段時，已有譯名的詞不會再被翻
    await runStage(deps, { ...base, chapterId: "c1", stage: "classify" });
    await runStage(deps, { ...base, chapterId: "c1", stage: "merge" });
    const names = await runStage(deps, { ...base, chapterId: "c1", stage: "translate-names" });
    expect(names.translateNames?.chunks.every((c) => c.skipped || c.translated.length === 0)).toBe(true);
    const report = await runStage(deps, { ...base, chapterId: "c1", stage: "translate-terms" });
    expect(report.translateTerms?.chunks.every((c) => c.skipped || c.translated.length === 0)).toBe(true);
  });

  it("stageStatus 列出每個階段是否完成、有沒有報告", async () => {
    const { deps } = setup();
    expect(await stageStatus(deps, { ...base, chapterId: "c1" })).toEqual([
      { stage: "extract-names", completed: false, hasReport: false },
      { stage: "extract-terms", completed: false, hasReport: false },
      { stage: "classify", completed: false, hasReport: false },
      { stage: "merge", completed: false, hasReport: false },
      { stage: "translate-names", completed: false, hasReport: false },
      { stage: "translate-terms", completed: false, hasReport: false },
    ]);
    await runStage(deps, { ...base, chapterId: "c1", stage: "extract-names" });
    const status = await stageStatus(deps, { ...base, chapterId: "c1" });
    expect(status[0]).toEqual({ stage: "extract-names", completed: true, hasReport: true });
    expect(status[1]).toEqual({ stage: "extract-terms", completed: false, hasReport: false });
  });

  it("整章處理也會存下每個階段的報告", async () => {
    const { deps } = setup();
    await processChapter(deps, { ...base, chapterId: "c1" });
    for (const stage of STAGES) {
      expect(await deps.reports?.get("novel-a", "c1", stage), stage).toBeDefined();
    }
  });
});
