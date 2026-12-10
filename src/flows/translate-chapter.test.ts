import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsAnalysisStore } from "../adapters/analysis-store/fs";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import { createFsReportStore } from "../adapters/report-store/fs";
import type { LlmInput } from "../ports/llm";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedHandler } from "../testing/scripted-model";
import { writeNovel } from "../testing/temp-novels";
import { processChapter } from "./process-chapter";
import { PipelineError, StageFailedError } from "./process-chapter";
import {
  type TranslationDeps,
  processTranslation,
  resetTranslationStage,
  runTranslationStage,
  translationStatus,
} from "./translate-chapter";

// 一章：小塊上限 20 字 → 小塊 [0,1] [2,3] [4] [5]
const CHAPTER = [
  { title: "1화" },
  { paragraph: "나현이는 형을 불렀다." },
  { paragraph: "형은 대답하지 않았다." },
  { skip: "***" },
  { paragraph: "나현이는 다시 형을 불렀다." },
  { paragraph: "상태창이 열렸다." },
];
// 第二章：標題整句出現在第 1 段
const CHAPTER2 = [
  { title: "형의 비밀" },
  { paragraph: "그날 나는 형의 비밀을 알았다." },
  { paragraph: "아무 일도 없었다." },
  { paragraph: "형은 비밀이 많았다." },
];
const LIMITS = { bigMaxChars: 10_000, smallMaxChars: 20 };

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "novels-"));
  await writeNovel(root, "novel-t", [CHAPTER, CHAPTER2]);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function section(text: string, marker: string): string {
  const at = text.indexOf(marker);
  if (at < 0) return "";
  const rest = text.slice(at + marker.length);
  const next = rest.indexOf("\n\n【");
  return next < 0 ? rest : rest.slice(0, next);
}

function povAnswer(input: LlmInput): unknown {
  const user = input.messages[0]?.content ?? "";
  const id = /\[(p\d+)\] 나현이/.exec(user)?.[1] ?? null;
  return { pov: [{ start: 1, person: "first", narrator: id }] };
}

/** 假譯者：每段譯成「譯[編號]」，有「형」就加上 大哥，有「나현이」就加上 娜賢。 */
function translateAnswer(input: LlmInput): unknown {
  const user = input.messages[0]?.content ?? "";
  const body = section(user, "【要翻译的文本】\n");
  const lines = [...body.matchAll(/^\[(\d+)\](?:\[标题\])? (.*)$/gm)].map((m) => ({
    index: Number(m[1]),
    text: `譯${m[1]}${(m[2] ?? "").includes("형") ? "大哥" : ""}${(m[2] ?? "").includes("나현이") ? "娜賢" : ""}`,
  }));
  return { lines };
}

/** 假譯者：標題譯成「題[編號]」。 */
function titleAnswer(input: LlmInput): unknown {
  const user = input.messages[0]?.content ?? "";
  const body = section(user, "【要翻译的标题】\n");
  return { titles: [...body.matchAll(/^\[(\d+)\] /gm)].map((m) => ({ index: Number(m[1]), text: `題${m[1]}` })) };
}

function setup(override?: (input: LlmInput) => unknown) {
  const model = createHandlerModel((input) => {
    const step = input.meta?.step;
    if (override) {
      const answer = override(input);
      if (answer !== undefined) return answer;
    }
    if (step === "pov") return povAnswer(input);
    if (step === "translate-text") return translateAnswer(input);
    if (step === "translate-title") return titleAnswer(input);
    return scriptedHandler(input);
  });
  const step = { model, systemPrompt: "SYSTEM" };
  const novels = createFsNovelStore(root);
  const glossaries = createFsGlossaryStore(root);
  const reports = createFsReportStore(root);
  const analyses = createFsAnalysisStore(root);
  const deps: TranslationDeps = {
    novels,
    glossaries,
    analyses,
    reports,
    steps: { pov: step, translateText: step, pick: step, fix: step, translateTitle: step },
    limits: LIMITS,
  };
  const glossaryStage = (chapterId = "c1") =>
    processChapter(
      { novels, glossaries, steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step }, limits: LIMITS },
      { novelId: "novel-t", chapterId },
    );
  const calls = (name: string) => model.calls.filter((c) => c.meta?.step === name);
  return { deps, model, calls, glossaryStage, analyses, novels, reports };
}

const args = { novelId: "novel-t", chapterId: "c1" };

describe("翻譯流程", () => {
  it("詞表流程沒完成時不能翻譯", async () => {
    const { deps } = setup();
    const error = await processTranslation(deps, args).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PipelineError);
    expect((error as PipelineError).kind).toBe("glossary-not-done");
  });

  it("視角 → 翻譯：視角存叫法、每個小塊附前文與後文、譯文對齊寫出", async () => {
    const { deps, calls, glossaryStage, analyses, novels, reports } = setup();
    await glossaryStage();
    const report = await processTranslation(deps, args);

    // 視角
    expect(report.pov?.pov).toEqual([{ start: 0, person: "first", narrator: "나현이" }]);
    expect(calls("pov")).toHaveLength(1);
    const povMessage = calls("pov")[0]?.messages[0]?.content ?? "";
    expect(povMessage).not.toContain("娜賢"); // 不附譯名
    expect(povMessage).not.toContain("术语");

    // 翻譯：4 個小塊依序
    const tt = calls("translate-text");
    expect(tt).toHaveLength(4);
    const first = tt[0]?.messages[0]?.content ?? "";
    expect(first).toContain("第一人称，「我」是 나현이（译名：娜賢");
    expect(first).not.toContain("1화"); // 标题不送給模型
    expect(first).not.toContain("【前文"); // 第一個小塊沒有前文
    // 後文：這個小塊之後的原文，不含 skip
    expect(section(first, "【后文（还没翻译，只供参考，不要翻译、不要输出）】\n")).toBe(
      "형은 대답하지 않았다.\n\n나현이는 다시 형을 불렀다.\n\n상태창이 열렸다.",
    );
    expect(first).not.toContain("本章");
    const second = tt[1]?.messages[0]?.content ?? "";
    expect(second).toContain("原文：나현이는 형을 불렀다.\n译文：譯1大哥娜賢"); // 前文
    expect(section(second, "【后文（还没翻译，只供参考，不要翻译、不要输出）】\n")).toBe("나현이는 다시 형을 불렀다.\n\n상태창이 열렸다.");
    const last = tt[3]?.messages[0]?.content ?? "";
    expect(last).not.toContain("【后文"); // 最後一個小塊沒有後文
    expect(section(last, "【前文（已翻译，只供参考，不要输出）】\n")).toContain("译文：譯4大哥娜賢");

    expect(report.translateText?.chunks.map((c) => c.lines)).toEqual([1, 1, 1, 1]); // 标题不翻
    expect(report.translateText?.chunks.map((c) => c.context)).toEqual([
      { before: 0, after: 3 },
      { before: 1, after: 2 },
      { before: 2, after: 1 },
      { before: 3, after: 0 },
    ]);
    // 狀態視窗沒被用到 → 一致性報告
    expect(report.translateText?.chunks[3]?.inconsistencies).toEqual([
      { source: "상태창", expected: "狀態視窗", kind: "glossary" },
    ]);

    expect(await novels.getTranslation("novel-t", "c1")).toEqual([
      { title: "題0" }, // 标题流程填上
      { paragraph: "譯1大哥娜賢" },
      { paragraph: "譯2大哥" },
      { skip: "***" },
      { paragraph: "譯4大哥娜賢" },
      { paragraph: "譯5" },
    ]);
    const analysis = await analyses.get("novel-t", "c1");
    expect(analysis?.translate?.completedAt).toBeDefined();
    expect(analysis?.translate?.chunksDone).toBe(4);
    expect(await reports.get("novel-t", "c1", "pov")).toBeDefined();
    expect(await reports.get("novel-t", "c1", "translate-text")).toBeDefined();

    const again = await processTranslation(deps, args).catch((e: unknown) => e);
    expect((again as PipelineError).kind).toBe("already-done");
  });

  it("標題：前一章標題要先翻；附前一章標題雙語、包含標題的內文排第一並標明、命中的詞", async () => {
    const { deps, calls, glossaryStage, novels } = setup();
    await glossaryStage("c1");
    await glossaryStage("c2");
    const c2 = { novelId: "novel-t", chapterId: "c2" };

    // 前一章的標題還沒翻：一開始就擋下來，不跑任何階段
    const blocked = await processTranslation(deps, c2).catch((e: unknown) => e);
    expect((blocked as PipelineError).kind).toBe("previous-not-done");
    expect(calls("pov")).toHaveLength(0);

    const first = await processTranslation(deps, args);
    expect(first.translateTitle).toMatchObject({ skipped: false, previousTitles: [], titles: [{ index: 0, source: "1화", translation: "題0" }] });

    const report = await processTranslation(deps, c2);
    expect(report.translateTitle?.previousTitles).toEqual(["1화"]);
    // 第 1 段包含整句標題排第一；第 3 段 BM25 有分數；第 2 段不相關不附
    expect(report.translateTitle?.related.map((r) => [r.index, r.containsQuery])).toEqual([
      [1, true],
      [3, false],
    ]);
    const message = calls("translate-title").at(-1)?.messages[0]?.content ?? "";
    expect(message).toContain("【前一章的标题】\n原文：1화\n译文：題0");
    expect(message).toContain("（这段内文出现和标题相同的句子，标题的译法要和这里一致）\n原文：그날 나는 형의 비밀을 알았다.");
    expect(message).not.toContain("아무 일도 없었다");
    expect(message).toContain("【要翻译的标题】\n[0] 형의 비밀");
    expect((await novels.getTranslation("novel-t", "c2"))?.[0]).toEqual({ title: "題0" });
  });

  it("翻譯中途失敗：已完成的小塊留著，再執行從斷掉的小塊繼續，前文來自存檔", async () => {
    let failOnce = true;
    const { deps, calls, glossaryStage, analyses } = setup((input) => {
      const user = input.messages[0]?.content ?? "";
      if (input.meta?.step === "translate-text" && failOnce && section(user, "【要翻译的文本】\n").includes("[4] ")) {
        failOnce = false;
        return new Error("連線中斷");
      }
      return undefined;
    });
    await glossaryStage();

    const error = await processTranslation(deps, args).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StageFailedError);
    expect((error as StageFailedError).stage).toBe("translate-text");
    expect((error as StageFailedError).unit).toEqual({ index: 2, total: 4 });
    expect((await analyses.get("novel-t", "c1"))?.translate?.chunksDone).toBe(2);
    expect(await translationStatus(deps, args)).toEqual([
      { stage: "pov", completed: true, hasReport: true },
      { stage: "translate-text", completed: false, hasReport: false, progress: { chunksDone: 2 } },
      { stage: "review-text", completed: false, hasReport: false },
      { stage: "translate-title", completed: false, hasReport: false },
    ]);

    const report = await processTranslation(deps, args);
    expect(report.alreadyCompleted).toEqual(["pov"]);
    expect(report.translateText?.resumedFrom).toBe(2);
    expect(report.translateText?.chunks.map((c) => c.chunk)).toEqual([2, 3]);
    expect(calls("pov")).toHaveLength(1);
    const resumed = calls("translate-text").at(-2)?.messages[0]?.content ?? "";
    expect(resumed).toContain("译文：譯1大哥娜賢"); // 前文來自存檔
    expect(resumed).toContain("译文：譯2大哥");
  });

  it("沒有指定上限時，翻譯的小塊是 500 字（詞表流程的小塊不受影響）", async () => {
    const { deps, glossaryStage, analyses } = setup();
    await glossaryStage();
    const { limits: _limits, ...withoutLimits } = deps;
    await processTranslation(withoutLimits, args);
    expect((await analyses.get("novel-t", "c1"))?.translate?.limits).toEqual({ bigMaxChars: 10_000, smallMaxChars: 500 });
  });

  it("單獨管理：順序、重跑、重設", async () => {
    const { deps, glossaryStage, analyses, calls } = setup();
    await glossaryStage();
    const stage = (s: "pov" | "translate-text" | "review-text" | "translate-title", rerun?: boolean) =>
      runTranslationStage(deps, { ...args, stage: s, ...(rerun !== undefined && { rerun }) }).catch((e: unknown) => e);

    expect(((await stage("translate-text")) as PipelineError).kind).toBe("stage-order");
    expect(((await stage("review-text")) as PipelineError).kind).toBe("stage-order");
    expect(((await stage("translate-title")) as PipelineError).kind).toBe("stage-order");
    await stage("pov");
    expect(((await stage("pov")) as PipelineError).kind).toBe("already-done");
    await stage("pov", true); // 翻譯還沒開始，可以重跑
    expect(calls("pov")).toHaveLength(2);

    await stage("translate-text");
    expect(((await stage("pov", true)) as PipelineError).kind).toBe("later-stages-done");

    // 完成後重跑翻譯：從頭翻
    await stage("translate-text", true);
    expect(calls("translate-text")).toHaveLength(8);

    // 複查：要先完成才能翻標題；完成後可以重跑；有進度時不能重跑正文
    expect(((await stage("translate-title")) as PipelineError).kind).toBe("stage-order");
    await stage("review-text");
    expect(((await stage("review-text")) as PipelineError).kind).toBe("already-done");
    await stage("review-text", true);
    expect(calls("pick-doubtful")).toHaveLength(4);
    expect(((await stage("translate-text", true)) as PipelineError).kind).toBe("later-stages-done");

    // 標題翻完後，要先重設標題才能重跑正文、複查
    await stage("translate-title");
    expect(((await stage("review-text", true)) as PipelineError).kind).toBe("later-stages-done");
    expect(((await stage("translate-text", true)) as PipelineError).kind).toBe("later-stages-done");
    expect(await resetTranslationStage(deps, { ...args, stage: "translate-title" })).toEqual({
      stages: ["pov", "translate-text", "review-text"],
    });
    await stage("translate-title");
    // 重設複查：連同標題一起清，譯文留著
    expect(await resetTranslationStage(deps, { ...args, stage: "review-text" })).toEqual({ stages: ["pov", "translate-text"] });
    expect((await analyses.get("novel-t", "c1"))?.title).toBeUndefined();
    await stage("review-text");
    await stage("translate-title");

    // 重設翻譯正文：連同標題一起清
    expect(await resetTranslationStage(deps, { ...args, stage: "translate-text" })).toEqual({ stages: ["pov"] });
    expect((await analyses.get("novel-t", "c1"))?.title).toBeUndefined();
    expect((await analyses.get("novel-t", "c1"))?.translate).toBeUndefined();
    expect((await analyses.get("novel-t", "c1"))?.review).toBeUndefined();
    // 重設分析：整個分析檔刪除
    expect(await resetTranslationStage(deps, { ...args, stage: "pov" })).toEqual({ stages: [] });
    expect(await analyses.get("novel-t", "c1")).toBeUndefined();
  });
});
