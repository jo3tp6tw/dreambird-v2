import { readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsBatchCheckpointStore } from "../adapters/batch-checkpoint-store/fs";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import { createFsReportStore } from "../adapters/report-store/fs";
import { mapLimit } from "../core/concurrency";
import { parseGlossary } from "../core/glossary";
import { type LlmInput, LlmError } from "../ports/llm";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedHandler } from "../testing/scripted-model";
import { createTempNovels, writeNovel } from "../testing/temp-novels";
import { type BatchDeps, processGlossaryBatch } from "./batch-glossary";
import { PipelineError, processChapter, runStage } from "./process-chapter";

let root: string;
beforeEach(async () => {
  root = await createTempNovels();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(handler: (input: LlmInput) => unknown = scriptedHandler, dir = root) {
  const model = createHandlerModel(handler);
  const step = { model, systemPrompt: "SYSTEM" };
  const deps: BatchDeps = {
    novels: createFsNovelStore(dir),
    glossaries: createFsGlossaryStore(dir),
    reports: createFsReportStore(dir),
    checkpoints: createFsBatchCheckpointStore(dir),
    steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step },
  };
  const calls = (name: string) => model.calls.filter((c) => c.meta?.step === name);
  const glossaryOnDisk = async () =>
    parseGlossary(JSON.parse(await readFile(path.join(dir, "novel-a", "glossary.json"), "utf8")));
  return { deps, model, calls, glossaryOnDisk };
}

const batch = (deps: BatchDeps, from = "c1", to = "c3", concurrency = 4) =>
  processGlossaryBatch(deps, { novelId: "novel-a", from, to, concurrency });

describe("mapLimit", () => {
  it("同時最多 limit 個，結果順序與輸入相同", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
  });

  it("失敗時不再開始新的，等進行中的結束後丟出第一個錯誤", async () => {
    const started: number[] = [];
    await expect(
      mapLimit([0, 1, 2, 3, 4], 2, async (n) => {
        started.push(n);
        await new Promise((r) => setTimeout(r, 1));
        if (n === 0) throw new Error("壞了");
        return n;
      }),
    ).rejects.toThrow("壞了");
    expect(started.length).toBeLessThan(5);
  });
});

describe("多章詞表流程（階段一到四）", () => {
  it("範圍內每章標記階段一到四完成，之後逐章跑階段五、六，最後的詞表與完全逐章處理相同", async () => {
    const { deps, glossaryOnDisk } = setup();
    const report = await batch(deps);
    expect(report.ran).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
    expect(report.chapters).toEqual(["c1", "c2", "c3"]);

    const afterBatch = await glossaryOnDisk();
    for (const id of ["c1", "c2", "c3"]) {
      expect(afterBatch.chapters[id]?.stages).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
    }
    // 分類把第 2 章的 백나현 併到第 1 章的 나현이；合併階段給了性別
    expect(afterBatch.characters).toHaveLength(1);
    expect(afterBatch.characters[0]).toMatchObject({ id: "p1", gender: "female" });
    expect(report.reports[1]?.classify?.merges).toEqual([{ ids: ["p1", "p2"], merged: "p1" }]);
    expect(report.reports[0]?.classify?.candidateGroups).toBe(0);

    // 階段五、六照原本逐章跑
    for (const id of ["c1", "c2", "c3"]) {
      const chapter = await processChapter(deps, { novelId: "novel-a", chapterId: id });
      expect(chapter.alreadyCompleted).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
    }
    const batched = await glossaryOnDisk();

    // 對照：另一份相同的小說完全逐章處理
    const other = await createTempNovels();
    try {
      const sequential = setup(scriptedHandler, other);
      for (const id of ["c1", "c2", "c3"]) await processChapter(sequential.deps, { novelId: "novel-a", chapterId: id });
      const expected = await sequential.glossaryOnDisk();
      expect(batched.characters).toEqual(expected.characters);
      expect(batched.terms).toEqual(expected.terms);
      expect(batched.chapters).toEqual(expected.chapters);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("各階段的報告存在每一章底下，註明是多章流程", async () => {
    const { deps } = setup();
    await batch(deps);
    const record = await deps.reports?.get("novel-a", "c2", "classify");
    expect(record?.report).toMatchObject({ candidateGroups: 1, batch: { from: "c1", to: "c3" } });
  });

  it("模型呼叫帶著各自的章節與單位；同一次執行共用 runId", async () => {
    const { deps, model } = setup();
    await batch(deps);
    const contexts = model.calls.map((c) => c.meta?.context);
    expect(new Set(contexts.map((c) => c?.runId)).size).toBe(1);
    expect(contexts.filter((c) => c?.stage === "extract-names").map((c) => c?.chapterId).sort()).toEqual(["c1", "c2", "c3"]);
    expect(contexts.find((c) => c?.stage === "classify")).toMatchObject({ chapterId: "c2", unitIndex: 0, unitTotal: 1 });
  });

  it("階段內的呼叫同時送出（不超過 concurrency）", async () => {
    await writeNovel(root, "novel-a", [
      [{ paragraph: "나현이는 앉아 있었다." }],
      [{ paragraph: "나현이는 걸었다." }],
      [{ paragraph: "나현이는 웃었다." }],
      [{ paragraph: "나현이는 잤다." }],
    ]);
    let running = 0;
    let peak = 0;
    const model = createHandlerModel(scriptedHandler);
    const original = model.generate.bind(model);
    model.generate = async (input) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await original(input);
      } finally {
        running--;
      }
    };
    const step = { model, systemPrompt: "SYSTEM" };
    const deps: BatchDeps = {
      novels: createFsNovelStore(root),
      glossaries: createFsGlossaryStore(root),
      steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step },
    };
    const report = await processGlossaryBatch(deps, { novelId: "novel-a", from: "c1", to: "c4", concurrency: 3 });
    expect(peak).toBe(3);
    // 各階段的執行紀錄
    expect(report.stages.map((s) => s.stage)).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
    const names = report.stages[0];
    expect(names).toMatchObject({ units: 4, modelCalls: 4, reused: 0, skipped: 0, peakInFlight: 3 });
    expect(names?.durationMs).toBeGreaterThanOrEqual(names?.callPhaseMs ?? 0);
    expect(names?.usage.inputTokens).toBeGreaterThan(0);
    expect(report.durationMs).toBeGreaterThan(0);
  });

  it("中途失敗：已寫回的階段保留；重跑時取用暫存，不再呼叫已經成功的那幾次", async () => {
    let failMerge = true;
    const { deps, calls, glossaryOnDisk } = setup((input) => {
      const ctx = input.meta?.context;
      if (input.meta?.step === "merge-characters" && failMerge && ctx?.chapterId === "c3") {
        return new LlmError("伺服器錯誤", "server", "p");
      }
      return scriptedHandler(input);
    });

    const error = await batch(deps).catch((e) => e);
    expect(error.stage).toBe("merge");
    const failed = await glossaryOnDisk();
    expect(failed.chapters.c1?.stages).toEqual(["extract-names", "extract-terms", "classify"]);
    const mergeCallsBefore = calls("merge-characters").length;
    const checkpointDir = path.join(root, "novel-a", "batch-checkpoints", "merge");
    expect((await readdir(checkpointDir)).filter((f) => f !== "meta.json").length).toBeGreaterThan(0);

    failMerge = false;
    const report = await batch(deps);
    expect(report.alreadyCompleted).toEqual(["extract-names", "extract-terms", "classify"]);
    expect(report.ran).toEqual(["merge"]);
    expect(report.reusedCalls).toBeGreaterThan(0);
    expect(report.stages[0]?.reused).toBe(report.reusedCalls);
    // 只有失敗的那章重新呼叫
    const rerun = calls("merge-characters").slice(mergeCallsBefore);
    expect(rerun.map((c) => c.meta?.context?.chapterId)).toEqual(["c3"]);
    expect((await glossaryOnDisk()).chapters.c3?.stages).toContain("merge");
    // 階段完成後暫存清掉
    await expect(readdir(checkpointDir)).rejects.toThrow();
  });

  it("前一章沒處理完不能開始", async () => {
    const { deps } = setup();
    const error = await batch(deps, "c2", "c3").catch((e) => e);
    expect(error).toBeInstanceOf(PipelineError);
    expect(error.kind).toBe("previous-not-done");
  });

  it("範圍內各章進度不一致時擋下", async () => {
    const { deps } = setup();
    await runStage(deps, { novelId: "novel-a", chapterId: "c1", stage: "extract-names" });
    const error = await batch(deps, "c1", "c2").catch((e) => e);
    expect(error.kind).toBe("batch-range");
  });

  it("範圍之後的章節已經開始處理時擋下；範圍顛倒時擋下", async () => {
    const { deps } = setup();
    await batch(deps);
    const later = await batch(deps, "c1", "c2").catch((e) => e);
    expect(later.kind).toBe("later-chapters-processed");
    const reversed = await batch(deps, "c3", "c2").catch((e) => e);
    expect(reversed.kind).toBe("batch-range");
  });

  it("選用：跑到階段六。相關的人名同一批翻、附參考段落；所有章節標記完成，之後逐章 process 不用再跑", async () => {
    const { deps, calls, glossaryOnDisk } = setup();
    const report = await processGlossaryBatch(deps, { novelId: "novel-a", from: "c1", to: "c3", through: "translate-terms" });
    expect(report.ran).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names", "translate-terms"]);

    // 나현이、백나현 有共同的字，同一批一次翻；附上作品各處的段落
    const names = calls("translate-names");
    expect(names).toHaveLength(1);
    const message = names[0]?.messages[0]?.content ?? "";
    expect(message).toContain("나현이（人名）");
    expect(message).toContain("백나현（人名）");
    expect(message).toContain("同一角色、这次一起翻的叫法");
    expect(message).toContain("作品各处出现的段落");
    expect(message).toContain("（第 c2 章）");
    expect(calls("translate-terms")).toHaveLength(1);

    const g = await glossaryOnDisk();
    expect(g.characters[0]?.forms.map((f) => f.translation)).toEqual(["娜賢", "白娜賢"]);
    expect(g.terms[0]?.translation).toBe("狀態視窗");
    for (const id of ["c1", "c2", "c3"]) expect(g.chapters[id]?.stages).toHaveLength(6);

    const names5 = report.stages.find((s) => s.stage === "translate-names");
    expect(names5).toMatchObject({ units: 1, modelCalls: 1, rounds: 1 });
    expect(report.reports[0]?.translateNames?.chunks[0]?.translated.map((t) => t.source).sort()).toEqual(["나현이", "백나현"]);

    const again = await processChapter(deps, { novelId: "novel-a", chapterId: "c1" }).catch((e) => e);
    expect(again.kind).toBe("already-done");
  });

  it("翻人名時判斷「不是人名」的詞：退回術語，由術語階段用意思翻；其他人名不受影響", async () => {
    const { deps, calls, glossaryOnDisk } = setup((input) => {
      const answer = scriptedHandler(input) as { translations?: { source: string; translation: string }[] };
      if (input.meta?.step === "translate-names") {
        return { translations: (answer.translations ?? []).map((t) => ({ ...t, is_name: t.source !== "백나현" })) };
      }
      return answer;
    });
    const report = await processGlossaryBatch(deps, { novelId: "novel-a", from: "c1", to: "c3", through: "translate-terms" });
    expect(report.reports[0]?.translateNames?.chunks[0]?.demoted).toEqual(["백나현"]);

    const g = await glossaryOnDisk();
    expect(g.characters.flatMap((c) => c.forms.map((f) => f.source))).toEqual(["나현이"]);
    expect(g.characters[0]?.forms[0]?.translation).toBe("娜賢");
    expect(g.terms.map((t) => t.source).sort()).toEqual(["백나현", "상태창"]);
    expect(g.terms.find((t) => t.source === "백나현")?.translation).toBe("白娜賢"); // 术语階段翻的
    const termCall = calls("translate-terms")[0]?.messages[0]?.content ?? "";
    expect(termCall).toContain("백나현（术语）");
  });

  it("先跑到階段四，之後再用多章模式接著跑五、六", async () => {
    const { deps, glossaryOnDisk } = setup();
    await batch(deps);
    const report = await processGlossaryBatch(deps, { novelId: "novel-a", from: "c1", to: "c3", through: "translate-terms" });
    expect(report.ran).toEqual(["translate-names", "translate-terms"]);
    expect((await glossaryOnDisk()).terms[0]?.translation).toBe("狀態視窗");
  });

  it("已經完成的範圍 → already-done", async () => {
    const { deps } = setup();
    await batch(deps);
    const error = await batch(deps).catch((e) => e);
    expect(error.kind).toBe("already-done");
  });
});
