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

// 翻譯 → 檢查 → 修改。小塊上限 20 字 → 第 1 章的小塊是 [0,1] [2,3] [4] [5]。
const CHAPTER = [
  { title: "1화" },
  { paragraph: "나현이는 형을 불렀다." },
  { paragraph: "형은 대답하지 않았다." },
  { skip: "***" },
  { paragraph: "나현이는 다시 형을 불렀다." },
  { paragraph: "상태창이 열렸다." },
];
const CHAPTER2 = [{ title: "2화" }, { paragraph: "형이 웃었다." }];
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
 * 假的前文記憶：只認得「형」這個詞。前文（順序在 before 之前）裡有「형」的段落都算出現過，越近的越像。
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
        if (!source.includes("형") || args.excludeWords.includes("형")) return [];
        const past = [...stored.values()].filter((p) => isBefore(p, args.before) && p.source.includes("형")).reverse();
        return past.length > 0
          ? [{ word: "형", hits: past.slice(0, args.top ?? 3).map((p, i) => ({ key: p.key, similarity: 0.9 - i * 0.1 })) }]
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
    if (step === "revise-text") return reviseAnswer(input);
    if (step === "translate-title") {
      const body = section(input.messages[0]?.content ?? "", "【要翻译的标题】\n");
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
    steps: { pov: step, translateText: step, pick: step, fix: step, translateTitle: step, check: step, revise: step },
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

const args = { novelId: "novel-t", chapterId: "c1" };

describe("翻譯之後的檢查與修改", () => {
  it("每個小塊翻完就對照前文：不一致的段落整句重寫，改好的譯文成為後面的前文", async () => {
    const { deps, calls, glossaryStage, novels, lookups, remembered } = setup();
    await glossaryStage();
    const report = await processTranslation(deps, args);

    expect(report.translateText?.check).toBe("enabled");

    // 查前文：每個小塊一次，只查這個小塊的段落，位置是小塊的第一段；詞表裡的詞要扣掉
    expect(lookups.map((l) => [l.sources, l.before])).toEqual([
      [["나현이는 형을 불렀다."], [0, 1]],
      [["형은 대답하지 않았다."], [0, 2]],
      [["나현이는 다시 형을 불렀다."], [0, 4]],
      [["상태창이 열렸다."], [0, 5]],
    ]);
    expect([...(lookups[0]?.excludeWords ?? [])].sort()).toEqual(["나현이", "상태창"]);
    expect(lookups[0]?.top).toBe(3);

    // 第一個小塊：前文沒有這個詞，不問模型（第一次出現沒有東西可以對照）
    expect(report.translateText?.chunks[0]?.checked).toEqual([]);
    // 沒有名詞查到前文的段落（第 5 段）也不問
    expect(report.translateText?.chunks[3]?.checked).toEqual([]);
    expect(calls("check-consistency")).toHaveLength(2);

    // 第二個小塊：「哥哥」跟前文的「大哥」不一致 → 修改
    const checkMessage = calls("check-consistency")[0]?.messages[0]?.content ?? "";
    expect(checkMessage).toContain("原文：형은 대답하지 않았다.\n译文：譯2哥哥");
    expect(checkMessage).toContain("■ [1] 형\n  - 原文：나현이는 형을 불렀다.\n    译文：譯1大哥");
    expect(report.translateText?.chunks[1]?.checked).toEqual([
      {
        index: 2,
        words: [{ word: "형", past: [{ key: "c1#1", similarity: 0.9 }] }],
        issues: [{ source: "형", current: "哥哥", previous: "大哥", reason: "同一個人" }],
        rejected: [],
        revision: { before: "譯2哥哥", after: "譯2大哥", changed: true, unresolved: [] },
      },
    ]);
    expect(calls("revise-text")).toHaveLength(1);

    // 第三個小塊：對照的前文是修改後的譯文，沒有問題就不修改
    const third = calls("check-consistency")[1]?.messages[0]?.content ?? "";
    expect(third).toContain("原文：형은 대답하지 않았다.\n    译文：譯2大哥");
    expect(third).not.toContain("哥哥");
    expect(report.translateText?.chunks[2]?.checked).toMatchObject([{ index: 4, issues: [] }]);
    expect(report.translateText?.chunks[2]?.checked?.[0]).not.toHaveProperty("revision");
    // 翻譯的前文也是修改後的
    expect(calls("translate-text")[2]?.messages[0]?.content).toContain("译文：譯2大哥");

    // 寫出的譯文是修改後的
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2大哥" });

    // 登記：開始時沒有前文；每個小塊做完登記那一塊的原文（不送譯文）
    expect(remembered.map((batch) => batch.map((p) => [p.key, p.order]))).toEqual([
      [],
      [["c1#1", [0, 1]]],
      [["c1#2", [0, 2]]],
      [["c1#4", [0, 4]]],
      [["c1#5", [0, 5]]],
    ]);
    expect(Object.keys(remembered[1]?.[0] ?? {}).sort()).toEqual(["key", "order", "source"]);
    // 呼叫紀錄的情境：檢查和修改都記在 translate-text 階段、同一個小塊
    expect(calls("revise-text")[0]?.meta?.context).toMatchObject({ stage: "translate-text", unitIndex: 1, unitTotal: 4 });
  });

  it("下一章開始時，把之前章節已翻好的段落（修改後的譯文）當作前文", async () => {
    const { deps, calls, glossaryStage, remembered, lookups } = setup();
    await glossaryStage("c1");
    await glossaryStage("c2");
    await processTranslation(deps, args);
    const before = remembered.length;
    await processTranslation(deps, { novelId: "novel-t", chapterId: "c2" });

    // 第 2 章開始：登記第 1 章的全部正文段落（標題、skip 不算）
    expect(remembered[before]?.map((p) => p.key)).toEqual(["c1#1", "c1#2", "c1#4", "c1#5"]);
    expect(lookups.at(-1)?.before).toEqual([1, 1]);
    const message = calls("check-consistency").at(-1)?.messages[0]?.content ?? "";
    expect(message).toContain("原文：형이 웃었다.\n译文：譯1大哥");
    // 最近的三段，最像的在前；用的是第 1 章修改後的譯文
    expect(section(message, "【要检查的词，以及它在前文出现过的段落】\n")).toBe(
      [
        "■ [1] 형",
        "  - 原文：나현이는 다시 형을 불렀다.\n    译文：譯4大哥",
        "  - 原文：형은 대답하지 않았다.\n    译文：譯2大哥",
        "  - 原文：나현이는 형을 불렀다.\n    译文：譯1大哥",
      ].join("\n"),
    );
  });

  it("模型回報的問題沒有通過程式確認時不修改，只記下來", async () => {
    const { deps, calls, glossaryStage, novels } = setup({
      override: (input) =>
        input.meta?.step === "check-consistency"
          ? { issues: [{ id: 1, current: "哥哥", previous: "兄長", reason: "模型自己想的譯法" }] }
          : undefined,
    });
    await glossaryStage();
    const report = await processTranslation(deps, args);
    expect(report.translateText?.chunks[1]?.checked).toMatchObject([
      { index: 2, issues: [], rejected: [{ source: "형", reason: "previous-not-in-past" }] },
    ]);
    expect(calls("revise-text")).toHaveLength(0);
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
  });

  it("修改沒有改到指出的詞時，維持原本的譯文", async () => {
    const { deps, glossaryStage, novels } = setup({
      override: (input) => (input.meta?.step === "revise-text" ? { text: "整句亂改" } : undefined),
    });
    await glossaryStage();
    const report = await processTranslation(deps, args);
    expect(report.translateText?.chunks[1]?.checked?.[0]?.revision).toEqual({
      before: "譯2哥哥",
      after: "譯2哥哥",
      changed: false,
      unresolved: ["형"],
      rejected: "nothing-resolved",
    });
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
  });

  it("前文記憶出錯：這個小塊不算完成；再執行時從那個小塊重做，並重新登記已完成的段落", async () => {
    const { deps, calls, glossaryStage, analyses, fail, remembered } = setup();
    await glossaryStage();
    let translated = 0;
    const original = deps.steps.translateText.model;
    deps.steps.translateText = {
      ...deps.steps.translateText,
      model: {
        ...original,
        generate: async (input) => {
          if (input.meta?.step === "translate-text" && ++translated === 2) fail(true);
          return original.generate(input);
        },
      },
    };

    const error = await processTranslation(deps, args).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StageFailedError);
    expect((error as StageFailedError).stage).toBe("translate-text");
    expect((error as StageFailedError).unit).toEqual({ index: 1, total: 4 });
    expect((error as StageFailedError).cause).toBeInstanceOf(WordMemoryError);
    expect((await analyses.get("novel-t", "c1"))?.translate?.chunksDone).toBe(1); // 第二個小塊沒有存

    fail(false);
    const before = remembered.length;
    const report = await processTranslation(deps, args);
    expect(report.translateText?.resumedFrom).toBe(1);
    expect(remembered[before]?.map((p) => p.key)).toEqual(["c1#1"]); // 續跑：這一章已完成的段落重新登記
    expect(calls("translate-text")).toHaveLength(5); // 第二個小塊翻了兩次
    expect(report.translateText?.chunks[0]?.checked?.[0]?.revision?.changed).toBe(true);
  });

  it("沒有前文記憶時不檢查，流程照常", async () => {
    const { deps, calls, glossaryStage, novels, lookups } = setup({ withMemory: false });
    await glossaryStage();
    const report = await processTranslation(deps, args);
    expect(report.translateText?.check).toBe("disabled");
    expect(report.translateText?.chunks[1]).not.toHaveProperty("checked");
    expect(calls("check-consistency")).toHaveLength(0);
    expect(lookups).toHaveLength(0);
    expect((await novels.getTranslation("novel-t", "c1"))?.[2]).toEqual({ paragraph: "譯2哥哥" });
  });
});
