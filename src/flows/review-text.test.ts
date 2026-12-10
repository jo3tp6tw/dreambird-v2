import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsAnalysisStore } from "../adapters/analysis-store/fs";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import type { LlmInput } from "../ports/llm";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedHandler } from "../testing/scripted-model";
import { writeNovel } from "../testing/temp-novels";
import { processTranslationBatch } from "./batch-translation";
import { StageFailedError, processChapter } from "./process-chapter";
import { type TranslationDeps, processTranslation } from "./translate-chapter";

const CHAPTER = [
  { title: "1화" },
  { paragraph: "문이 열렸다." },
  { paragraph: "* * *" }, // 譯文跟原文一樣：不用複查
  { paragraph: "그는 웃었다." },
  { paragraph: "비가 왔다." },
  { paragraph: "밤이 되었다." },
];

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "novels-"));
  await writeNovel(root, "novel-r", [CHAPTER, CHAPTER]);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const content = (input: LlmInput | undefined) => input?.messages[0]?.content ?? "";
const targetOf = (input: LlmInput) => Number(/只改第 \[(\d+)\] 段/.exec(content(input))?.[1]);

/** 第一次挑 1、3，第二次挑 3、4（還有一個不存在的編號）。 */
const ROUNDS = [
  { recheck: [{ index: 3, why: "甲" }, { index: 1, why: "乙" }] },
  { recheck: [{ index: 3, why: "丙" }, { index: 4, why: "丁" }, { index: 99, why: "沒有這段" }] },
];

function setup(options: { fix?: (input: LlmInput) => unknown; bigMaxChars?: number } = {}) {
  let picks = 0;
  const model = createHandlerModel((input) => {
    const step = input.meta?.step;
    const user = content(input);
    if (step === "pov") return { pov: [{ start: 1, person: "third", viewpoint: null }] };
    if (step === "translate-text") {
      const body = user.slice(user.indexOf("【要翻译的文本】"));
      return {
        lines: [...body.matchAll(/^\[(\d+)\] (.*)$/gm)].map((m) => ({ index: Number(m[1]), text: m[2] === "* * *" ? "* * *" : `譯${m[1]}` })),
      };
    }
    if (step === "pick-doubtful") {
      const round = ROUNDS[picks++ % ROUNDS.length];
      return round;
    }
    if (step === "fix-translation") return options.fix?.(input) ?? { meaning: "意思", text: `改${targetOf(input)}` };
    if (step === "translate-title") return { titles: [...(user.split("【要翻译的标题】")[1] ?? user).matchAll(/^\[(\d+)\] /gm)].map((m) => ({ index: Number(m[1]), text: "題" })) };
    return scriptedHandler(input);
  });
  const step = { model, systemPrompt: "SYSTEM" };
  const novels = createFsNovelStore(root);
  const glossaries = createFsGlossaryStore(root);
  const analyses = createFsAnalysisStore(root);
  const limits = { bigMaxChars: options.bigMaxChars ?? 10_000, smallMaxChars: 20 };
  const deps: TranslationDeps = { novels, glossaries, analyses, steps: { pov: step, translateText: step, pick: step, fix: step, translateTitle: step }, limits };
  const glossaryStage = (chapterId = "c1") =>
    processChapter(
      { novels, glossaries, steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step }, limits },
      { novelId: "novel-r", chapterId },
    );
  return { deps, novels, analyses, glossaryStage, calls: (name: string) => model.calls.filter((c) => c.meta?.step === name) };
}

const args = { novelId: "novel-r", chapterId: "c1" };
const paragraphs = async (novels: TranslationDeps["novels"], id = "c1") =>
  (await novels.getTranslation("novel-r", id))?.map((i) => ("paragraph" in i ? i.paragraph : "title" in i ? i.title : null));

describe("複查", () => {
  it("挑兩次合在一起，每段各改一次；附整個大塊，改完才套用到譯文", async () => {
    const { deps, novels, analyses, glossaryStage, calls } = setup();
    await glossaryStage();
    const report = await processTranslation(deps, args);

    // 挑：只給譯文，不給原文、標題、跟原文一樣的段落
    expect(calls("pick-doubtful")).toHaveLength(2);
    expect(content(calls("pick-doubtful")[0])).toBe("【译文】\n[1] 譯1\n[3] 譯3\n[4] 譯4\n[5] 譯5");

    // 改：1、3、4 各一次
    const fixes = calls("fix-translation");
    expect(fixes.map(targetOf)).toEqual([1, 3, 4]);
    const second = content(fixes[1]);
    expect(second).toContain("[1]\n原文：문이 열렸다.\n译文：譯1"); // 附的是複查前的譯文
    expect(second).toContain("[5]\n原文：밤이 되었다.\n译文：譯5");
    expect(second).toContain("只改第 [3] 段：\n原文：그는 웃었다.\n译文：譯3");
    expect(second).toContain("复查时觉得的问题：甲；丙");
    // 每次請求的開頭都一樣
    const head = (i: number) => content(fixes[i]).split("【要检查并修改的段落】")[0];
    expect(head(0)).toBe(head(2));

    expect(await paragraphs(novels)).toEqual(["題", "改1", "* * *", "改3", "改4", "譯5"]);
    expect((await analyses.get("novel-r", "c1"))?.translate?.lines.map((l) => l.text)).toEqual(["改1", "* * *", "改3", "改4", "譯5"]);
    expect(report.reviewText?.calls).toBe(5);
    expect(report.reviewText?.chunks).toEqual([{ chunk: 0, picked: 3 }]);
    expect(report.reviewText?.paragraphs[1]).toEqual({
      index: 3, source: "그는 웃었다.", reasons: ["甲", "丙"], before: "譯3", after: "改3", changed: true, meaning: "意思",
    });
  });

  it("沒翻錯的照原樣；空的、還是韓文的不採用", async () => {
    const { deps, novels, glossaryStage } = setup({
      fix: (input) => ({ meaning: "", text: { 1: "譯1", 3: " ", 4: "비가 왔다." }[targetOf(input)] }),
    });
    await glossaryStage();
    const report = await processTranslation(deps, args);
    expect(await paragraphs(novels)).toEqual(["題", "譯1", "* * *", "譯3", "譯4", "譯5"]);
    expect(report.reviewText?.paragraphs.map((p) => [p.changed, p.rejected])).toEqual([
      [false, undefined],
      [false, "empty"],
      [false, "untranslated"],
    ]);
  });

  it("中途失敗：譯文先不動；再執行時不重挑，接著改", async () => {
    let fail = true;
    const { deps, novels, glossaryStage, calls } = setup({
      fix: (input) => (fail && targetOf(input) === 3 ? new Error("連線中斷") : undefined),
    });
    await glossaryStage();
    const error = await processTranslation(deps, args).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StageFailedError);
    expect((error as StageFailedError).stage).toBe("review-text");
    expect((error as StageFailedError).unit).toEqual({ index: 1, total: 3 });
    expect((await paragraphs(novels))?.[1]).toBe("譯1");

    fail = false;
    const report = await processTranslation(deps, args);
    expect(calls("pick-doubtful")).toHaveLength(2);
    expect(calls("fix-translation").map(targetOf)).toEqual([1, 3, 3, 4]);
    expect(report.reviewText?.calls).toBe(2);
    expect(await paragraphs(novels)).toEqual(["題", "改1", "* * *", "改3", "改4", "譯5"]);
  });

  it("章節超過一個大塊：每個大塊各挑，改的時候只附那一段所在的大塊", async () => {
    const { deps, glossaryStage, calls } = setup({ bigMaxChars: 20 });
    await glossaryStage();
    await processTranslation(deps, args);
    const picks = calls("pick-doubtful").map(content);
    expect(picks.length).toBeGreaterThan(2);
    for (const fix of calls("fix-translation")) {
      const shown = [...content(fix).matchAll(/^\[(\d+)\]$/gm)].map((m) => Number(m[1]));
      expect(shown).toContain(targetOf(fix));
      expect(shown.length).toBeLessThan(4);
    }
  });

  it("多章模式也複查", async () => {
    const { deps, novels, glossaryStage, calls } = setup();
    await glossaryStage("c1");
    await glossaryStage("c2");
    const report = await processTranslationBatch(deps, { novelId: "novel-r", from: "c1", to: "c2", concurrency: 1 });
    expect(report.ran).toEqual(["pov", "translate-text", "review-text", "translate-title"]);
    expect(report.stages.find((s) => s.stage === "review-text")).toMatchObject({ modelCalls: 10, units: 10 });
    expect(calls("fix-translation")).toHaveLength(6);
    for (const id of ["c1", "c2"]) expect((await paragraphs(novels, id))?.slice(1)).toEqual(["改1", "* * *", "改3", "改4", "譯5"]);
  });
});
