import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsAnalysisStore } from "../adapters/analysis-store/fs";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import type { LlmInput } from "../ports/llm";
import { type LookupArgs, type MemoryParagraph, type WordLookup, type WordMemory, WordMemoryError } from "../ports/word-memory";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedHandler } from "../testing/scripted-model";
import { writeNovel } from "../testing/temp-novels";
import { StageFailedError, processChapter } from "./process-chapter";
import { type TranslationDeps, processTranslation } from "./translate-chapter";
import { type TranslationBatchDeps, processTranslationBatch } from "./batch-translation";
import { createFsBatchCheckpointStore } from "../adapters/batch-checkpoint-store/fs";

// 翻譯 → 檢查 → 修改。小塊上限 20 字 → 第 1 章的小塊是 [0,1] [2,3] [4] [5]。
const CHAPTER = [
  { title: "1화" },
  { paragraph: "나현이는 형님을 불렀다." },
  { paragraph: "형님은 대답하지 않았다." },
  { skip: "***" },
  { paragraph: "나현이는 다시 형님을 불렀다." },
  { paragraph: "상태창이 열렸다." },
];
const CHAPTER2 = [{ title: "2화" }, { paragraph: "형님이 웃었다." }];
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

/**
 * 假的前文記憶：只認得「형님」這個詞。前文（順序在 before 之前）裡有「형님」的段落都算出現過，越近的越像。
 * 記下每次登記和查詢的內容。
 */
function fakeMemory() {
  const stored = new Map<string, MemoryParagraph>();
  const remembered: MemoryParagraph[][] = [];
  const lookups: LookupArgs[] = [];
  let failLookup = false;
  const isBefore = (p: MemoryParagraph, before: LookupArgs["before"]) =>
    p.order[0] < before[0] || (p.order[0] === before[0] && p.order[1] < before[1]);
  const memory: WordMemory = {
    async remember(_novelId, paragraphs) {
      remembered.push([...paragraphs]);
      for (const p of paragraphs) stored.set(p.key, p);
    },
    async lookup(_novelId, args) {
      lookups.push(args);
      if (failLookup) throw new WordMemoryError("連不上", "unavailable");
      return args.sources.map((source): WordLookup[] => {
        if (!source.includes("형님") || args.excludeWords.includes("형님")) return [];
        const past = [...stored.values()].filter((p) => isBefore(p, args.before) && p.source.includes("형님")).reverse();
        return past.length > 0
          ? [{ word: "형님", hits: past.slice(0, args.top ?? 3).map((p, i) => ({ key: p.key, similarity: 0.9 - i * 0.1 })) }]
          : [];
      });
    },
  };
  return { memory, remembered, lookups, stored, fail: (on: boolean) => (failLookup = on) };
}

/** 假譯者：有「형」就譯成 大哥；第 2 段故意譯成 哥哥（跟前文不一致）。 */
function translateAnswer(input: LlmInput): unknown {
  const body = section(input.messages[0]?.content ?? "", "【要翻译的文本】\n");
  const lines = [...body.matchAll(/^\[(\d+)\] (.*)$/gm)].map((m) => {
    const brother = (m[2] ?? "").includes("형") ? (m[1] === "2" ? "哥哥" : "大哥") : "";
    return { index: Number(m[1]), text: `譯${m[1]}${brother}` };
  });
  return { lines };
}

/** 假校對：這一段的譯文有「哥哥」而前文有「大哥」，就回報。 */
function checkAnswer(input: LlmInput): unknown {
  const user = input.messages[0]?.content ?? "";
  const current = section(user, "【这一段】\n");
  const wordsSection = section(user, "【要检查的词，以及它在前文出现过的段落】\n");
  const m = /■ \[(\d+)\] 형/.exec(wordsSection);
  const flagged = current.includes("哥哥") && wordsSection.includes("大哥") && m !== null;
  return { issues: flagged ? [{ id: Number(m[1]), current: "哥哥", previous: "大哥", reason: "同一個人" }] : [] };
}

/** 假記錄：譯文有「大哥」就記大哥，有「哥哥」就記哥哥。 */
function recordAnswer(input: LlmInput): unknown {
  const body = section(input.messages[0]?.content ?? "", "【段落】\n");
  const items = [...body.matchAll(/^\[(\d+)\]\n原文：.*\n译文：(.*)$/gm)].map((m) => ({
    id: Number(m[1]),
    renderings: ["大哥", "哥哥"].filter((r) => (m[2] ?? "").includes(r)),
    sense: "哥哥",
  }));
  return { items };
}

/** 假初步判斷：大哥和哥哥都出現就標出來，統一成大哥。 */
function decideAnswer(input: LlmInput): unknown {
  const user = input.messages[0]?.content ?? "";
  const id = (r: string) => Number(new RegExp(`■ \\[(\\d+)\\] 「${r}」`).exec(user)?.[1]);
  const a = id("大哥");
  const b = id("哥哥");
  return { groups: a && b ? [{ ids: [a, b], target: a, reason: "同一個人" }] : [] };
}

function reviseAnswer(input: LlmInput): unknown {
  const translation = section(input.messages[0]?.content ?? "", "【现在的译文】\n");
  return { text: translation.replace("哥哥", "大哥") };
}

function setup(options: { withMemory?: boolean; override?: (input: LlmInput) => unknown } = {}) {
  const fake = fakeMemory();
  const model = createHandlerModel((input) => {
    const answer = options.override?.(input);
    if (answer !== undefined) return answer;
    const step = input.meta?.step;
    if (step === "pov") return { pov: [{ start: 1, person: "third", viewpoint: null }] };
    if (step === "translate-text") return translateAnswer(input);
    if (step === "check-consistency") return checkAnswer(input);
    if (step === "record-renderings") return recordAnswer(input);
    if (step === "decide-renderings") return decideAnswer(input);
    if (step === "judge-rendering") return { change: true, reason: "同一個人" };
    if (step === "revise-text") return reviseAnswer(input);
    if (step === "translate-title") {
      const content = input.messages[0]?.content ?? "";
      const body = content.includes("【要翻译的标题】") ? section(content, "【要翻译的标题】\n") : content;
      return { titles: [...body.matchAll(/^\[(\d+)\] /gm)].map((m) => ({ index: Number(m[1]), text: `題${m[1]}` })) };
    }
    return scriptedHandler(input);
  });
  const step = { model, systemPrompt: "SYSTEM" };
  const novels = createFsNovelStore(root);
  const glossaries = createFsGlossaryStore(root);
  const analyses = createFsAnalysisStore(root);
  const deps: TranslationDeps = {
    novels,
    glossaries,
    analyses,
    steps: { pov: step, translateText: step, pick: step, fix: step, translateTitle: step, check: step, revise: step, record: step, decide: step, judge: step },
    limits: LIMITS,
    ...(options.withMemory !== false && { memory: fake.memory }),
  };
  const glossaryStage = (chapterId = "c1") =>
    processChapter(
      {
        novels,
        glossaries,
        steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step },
        limits: LIMITS,
      },
      { novelId: "novel-t", chapterId },
    );
  const calls = (name: string) => model.calls.filter((c) => c.meta?.step === name);
  return { deps, calls, glossaryStage, analyses, novels, ...fake };
}


const range = { novelId: "novel-t", from: "c1", to: "c2", concurrency: 4 };

describe("多章翻譯流程", () => {
  it("初譯全部完成後，以詞為單位檢查整個範圍：記錄譯法 → 初步判斷 → 逐段判斷 → 修改", async () => {
    const { deps, calls, glossaryStage, novels, lookups, remembered } = setup();
    await glossaryStage("c1");
    await glossaryStage("c2");
    const report = await processTranslationBatch(deps, range);
    expect(report.ran).toEqual(["pov", "translate-text", "review-text", "translate-title"]);

    // 前文記憶：範圍內的原文一次登記；查詢範圍設在最後一段之後，找出每個詞出現的所有段落
    expect(remembered).toHaveLength(1);
    expect(remembered[0]?.map((p) => p.key)).toEqual(["c1#1", "c1#2", "c1#4", "c1#5", "c2#1"]);
    expect(lookups.map((l) => l.before)).toEqual([[2, 0]]);

    // 「형님」出現在 4 段：一次記錄；大哥×3、哥哥×1 → 初步判斷標出、統一成大哥；哥哥那一段逐段判斷後修改
    const recordCalls = calls("record-renderings");
    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0]?.messages[0]?.content).toContain("译文：譯2哥哥");
    expect(calls("decide-renderings")).toHaveLength(1);
    const judge = calls("judge-rendering");
    expect(judge).toHaveLength(1);
    expect(judge[0]?.messages[0]?.content).toContain("【这一段】\n原文：형님은 대답하지 않았다.\n译文：譯2哥哥");
    expect(judge[0]?.messages[0]?.content).toContain("【统一用词】「大哥」");
    expect(calls("revise-text")).toHaveLength(1);
    expect(calls("check-consistency")).toHaveLength(0);

    const text = report.stages.find((s) => s.stage === "translate-text");
    expect(text?.consistency).toMatchObject({ words: 1, occurrences: 4, decided: 1, suspects: 1, judged: 1, marked: 1, revised: 1 });

    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2大哥" });
    expect(report.reports[0]?.translateText?.chunks[1]?.checked?.[0]?.revision).toMatchObject({ after: "譯2大哥", changed: true });

    // 初譯的前文用的是初譯（第 3 個小塊的前文有「譯2哥哥」）
    const third = calls("translate-text").find((c) => (c.messages[0]?.content ?? "").includes("【要翻译的文本】\n[4]"));
    expect(third?.messages[0]?.content).toContain("譯2哥哥");

    // 標題：兩章一次翻，各自寫回
    expect(calls("translate-title")).toHaveLength(1);
    expect((await novels.getTranslation("novel-t", "c1"))?.[0]).toEqual({ title: "題1" });
    expect((await novels.getTranslation("novel-t", "c2"))?.[0]).toEqual({ title: "題2" });

    // 之後逐章流程視為已完成
    const again = await processTranslation(deps, { novelId: "novel-t", chapterId: "c2" }).catch((e) => e);
    expect(again.kind).toBe("already-done");
  });

  it("找詞：只查兩個字以上的詞；段落用字串找，Kiwi 只在一處切出完整的詞也能找到全部", async () => {
    const { deps, calls, glossaryStage, memory } = setup();
    // 模擬切法不一致：只有第 1 章第 1 段切出「형님」，其他段落只切出單音節的「형」
    const lookup: typeof memory.lookup = async (_novelId, args) =>
      args.sources.map((source) => (source.startsWith("나현이는 형님을") ? [{ word: "형님", hits: [{ key: "x", similarity: 1 }] }] : source.includes("형님") ? [{ word: "형", hits: [{ key: "x", similarity: 1 }] }] : []));
    await glossaryStage("c1");
    await glossaryStage("c2");
    const report = await processTranslationBatch({ ...deps, memory: { ...memory, lookup } }, range);
    const recordCalls = calls("record-renderings");
    expect(recordCalls).toHaveLength(1);
    expect(recordCalls[0]?.messages[0]?.content).toContain("【要记录的词】\n형님");
    expect(report.stages.find((s) => s.stage === "translate-text")?.consistency).toMatchObject({ words: 1, occurrences: 4 });
  });

  it("逐段判斷說不用改的就不改；初步判斷沒標出的不逐段判斷", async () => {
    const { deps, calls, glossaryStage, novels } = setup({
      override: (input) => (input.meta?.step === "judge-rendering" ? { change: false, reason: "指不同的人" } : undefined),
    });
    await glossaryStage("c1");
    await glossaryStage("c2");
    await processTranslationBatch(deps, range);
    expect(calls("judge-rendering")).toHaveLength(1);
    expect(calls("revise-text")).toHaveLength(0);
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
  });

  it("修改沒有改成統一用詞就不採用", async () => {
    const { deps, glossaryStage, novels } = setup({
      override: (input) => (input.meta?.step === "revise-text" ? { text: "譯2二哥" } : undefined),
    });
    await glossaryStage("c1");
    await glossaryStage("c2");
    const report = await processTranslationBatch(deps, range);
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
    expect(report.stages.find((s) => s.stage === "translate-text")?.consistency).toMatchObject({ revised: 0, revisionRejected: 1 });
  });

  it("沒有前文記憶時不檢查：初譯就是最終譯文", async () => {
    const { deps, calls, glossaryStage, novels } = setup({ withMemory: false });
    await glossaryStage("c1");
    await glossaryStage("c2");
    await processTranslationBatch(deps, range);
    expect(calls("check-consistency")).toHaveLength(0);
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
  });

  it("中途失敗後重跑：已完成的初譯取用暫存", async () => {
    let failCheck = true;
    const { deps, calls, glossaryStage } = setup({
      override: (input) => (input.meta?.step === "record-renderings" && failCheck ? new Error("壞了") : undefined),
    });
    (deps as TranslationBatchDeps).checkpoints = createFsBatchCheckpointStore(root);
    await glossaryStage("c1");
    await glossaryStage("c2");
    const error = await processTranslationBatch(deps, range).catch((e) => e);
    expect(error.stage).toBe("translate-text");
    const drafted = calls("translate-text").length;

    failCheck = false;
    const report = await processTranslationBatch(deps, range);
    expect(report.ran).toEqual(["translate-text", "review-text", "translate-title"]);
    expect(calls("translate-text").length).toBe(drafted);
    expect(report.reusedCalls).toBeGreaterThan(0);
  });

  it("只重新檢查：拿現有譯文當初譯，不重翻、不動標題，檢查用詞並把修改存回", async () => {
    const { deps, calls, glossaryStage, novels, lookups, memory } = setup({ withMemory: false });
    await glossaryStage("c1");
    await glossaryStage("c2");
    await processTranslationBatch(deps, range); // 先不檢查地翻完
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
    const drafted = calls("translate-text").length;
    const titled = calls("translate-title").length;

    const withMemory = { ...deps, memory };
    const report = await processTranslationBatch(withMemory, { ...range, recheck: true });
    expect(report.ran).toEqual(["translate-text"]);
    expect(calls("translate-text")).toHaveLength(drafted); // 沒有重翻
    expect(calls("translate-title")).toHaveLength(titled); // 标题不動
    expect(lookups.map((l) => l.before)).toEqual([[2, 0]]);

    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2大哥" });
    expect((await novels.getTranslation("novel-t", "c1"))?.[0]).toEqual({ title: "題1" });
    expect((await novels.getTranslation("novel-t", "c2"))?.[0]).toEqual({ title: "題2" });
    expect((await novels.getTranslation("novel-t", "c1"))?.[3]).toEqual({ skip: "***" });
    expect(report.reports[0]?.translateText?.chunks[1]?.checked?.[0]?.revision).toMatchObject({ after: "譯2大哥", changed: true });
  });

  it("只重新檢查：還沒有譯文的章節擋下", async () => {
    const { deps, glossaryStage } = setup();
    await glossaryStage("c1");
    await glossaryStage("c2");
    expect((await processTranslationBatch(deps, { ...range, recheck: true }).catch((e) => e)).kind).toBe("batch-range");
  });

  it("詞表沒完成、範圍顛倒、已經翻完都擋下", async () => {
    const { deps, glossaryStage } = setup();
    expect((await processTranslationBatch(deps, range).catch((e) => e)).kind).toBe("glossary-not-done");
    await glossaryStage("c1");
    await glossaryStage("c2");
    expect((await processTranslationBatch(deps, { ...range, from: "c2", to: "c1" }).catch((e) => e)).kind).toBe("batch-range");
    await processTranslationBatch(deps, range);
    expect((await processTranslationBatch(deps, range).catch((e) => e)).kind).toBe("already-done");
  });
});
