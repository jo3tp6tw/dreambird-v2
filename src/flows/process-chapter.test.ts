import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import { parseGlossary } from "../core/glossary";
import { LlmError } from "../ports/llm";
import { createHandlerModel } from "../testing/fake-model";
import { scriptedAnswer, scriptedHandler } from "../testing/scripted-model";
import { createTempNovels, writeNovel } from "../testing/temp-novels";
import { PipelineError, type PipelineDeps, StageFailedError, processChapter } from "./process-chapter";

let root: string;
beforeEach(async () => {
  root = await createTempNovels();
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function setup(handler: (input: Parameters<typeof scriptedHandler>[0]) => unknown = scriptedHandler) {
  const model = createHandlerModel(handler);
  const step = { model, systemPrompt: "SYSTEM" };
  const deps: PipelineDeps = {
    novels: createFsNovelStore(root),
    glossaries: createFsGlossaryStore(root),
    steps: { extractNames: step, extractTerms: step, classify: step, merge: step, translateNames: step, translateTerms: step },
  };
  const calls = (name: string) => model.calls.filter((c) => c.meta?.step === name);
  const glossaryOnDisk = async () =>
    parseGlossary(JSON.parse(await readFile(path.join(root, "novel-a", "glossary.json"), "utf8")));
  return { deps, model, calls, glossaryOnDisk };
}

const run = (deps: PipelineDeps, chapterId: string) => processChapter(deps, { novelId: "novel-a", chapterId });

describe("一章的完整流程", () => {
  it("第 1 章：六個階段依序完成，詞表存檔，進度記錄", async () => {
    const { deps, glossaryOnDisk } = setup();
    const report = await run(deps, "c1");

    expect(report.alreadyCompleted).toEqual([]);
    expect(report.extractNames?.chunks[0]?.added).toEqual({ terms: [], characters: ["나현이"] });
    expect(report.extractTerms?.chunks[0]?.added).toEqual({ terms: ["상태창"], characters: [] });
    expect(report.classify?.candidateGroups).toBe(0);
    expect(report.translateNames?.chunks.flatMap((c) => c.translated.map((t) => t.source))).toEqual(["나현이"]);
    expect(report.translateTerms?.chunks.flatMap((c) => c.translated.map((t) => t.source))).toEqual(["상태창"]);
    expect(report.translateNames?.untranslated).toEqual([]);
    expect(report.translateTerms?.untranslated).toEqual([]);
    expect(report.usage.inputTokens).toBeGreaterThan(0);

    const g = await glossaryOnDisk();
    expect(g.terms).toEqual([{ source: "상태창", translation: "狀態視窗", firstChapter: "c1" }]);
    expect(g.characters[0]?.forms).toEqual([{ source: "나현이", translation: "娜賢", firstChapter: "c1" }]);
    expect(g.chapters.c1?.stages).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names", "translate-terms"]);
  });

  it("第 2 章：新出現的 백나현 被歸到第 1 章的 나현이 底下，譯名參考同角色的叫法，性別有依據", async () => {
    const { deps, calls, glossaryOnDisk } = setup();
    await run(deps, "c1");
    const report = await run(deps, "c2");

    // 流程二：模糊配對找到候選組，AI 確認後合併
    expect(report.classify?.candidateGroups).toBe(1);
    expect(report.classify?.merges).toEqual([{ ids: ["p1", "p2"], merged: "p1" }]);
    const classifyMessage = calls("classify-characters")[0]?.messages[0]?.content ?? "";
    expect(classifyMessage).toContain("[p1] 나현이（譯名：娜賢）");
    expect(classifyMessage).toContain("[p2] 백나현");
    expect(classifyMessage).toContain("第 c1 章"); // 參考文本來自之前的章節
    expect(classifyMessage).toContain("第 c2 章");

    // 流程三：性別
    expect(report.merge?.chunks[0]?.genders).toEqual([{ id: "p1", gender: "female" }]);

    // 人名譯名：백나현 的翻譯請求裡帶有同角色 나현이 的譯名
    const translateMessage = calls("translate-names").at(-1)?.messages[0]?.content ?? "";
    expect(translateMessage).toContain("백나현（人名）｜性別：女（推測）｜同一角色的其他叫法：나현이→娜賢");

    const g = await glossaryOnDisk();
    expect(g.characters).toHaveLength(1);
    expect(g.characters[0]).toMatchObject({
      id: "p1",
      gender: "female",
      forms: [
        { source: "나현이", translation: "娜賢" },
        { source: "백나현", translation: "白娜賢" },
      ],
    });
  });

  it("第 3 章：已經歸好的角色不會再被重新判斷，已翻譯的詞不會再翻", async () => {
    const { deps, calls } = setup();
    await run(deps, "c1");
    await run(deps, "c2");
    const before = calls("classify-characters").length;
    const report = await run(deps, "c3");

    expect(calls("classify-characters")).toHaveLength(before);
    expect(report.classify?.candidateGroups).toBe(0);
    expect(report.extractNames?.chunks[0]?.added).toEqual({ terms: [], characters: [] }); // 백나현 已收錄
    expect(report.translateNames?.chunks.every((c) => c.skipped)).toBe(true);
    expect(report.translateTerms?.chunks.every((c) => c.skipped)).toBe(true);
  });
});

describe("已經有譯名的角色也能合併", () => {
  it("證據晚一點才出現：前兩章各自翻譯完才在第 3 章判斷是同一個人，譯名保留、性別票併在一起", async () => {
    await writeNovel(root, "novel-a", [
      [{ title: "1화" }, { paragraph: "나현이는 창가에 앉아 있었다." }],
      [{ title: "2화" }, { paragraph: "마지막으로 백나현. 이쪽은 1학년이었다." }, { paragraph: "그녀는 상태창을 닫았다." }],
      [{ title: "3화" }, { paragraph: "나현이라고 불리던 백나현이 웃었다." }],
    ]);
    const { deps, glossaryOnDisk } = setup((input) => {
      if (input.meta?.step === "classify-characters") return { same: [] }; // 第 2 章時證據還不夠，不歸組
      if (input.meta?.step === "merge-characters" && input.meta.context?.chapterId === "c3") {
        const user = input.messages[0]?.content ?? "";
        const ids = [...user.slice(0, user.indexOf("【文本】")).matchAll(/\[(p\d+)\]/g)].map((m) => m[1]);
        return { same: [{ ids, evidence: "나현이라고 불리던 백나현이 웃었다." }], genders: [] };
      }
      return scriptedHandler(input);
    });

    await run(deps, "c1");
    await run(deps, "c2");
    const before = await glossaryOnDisk();
    expect(before.characters).toHaveLength(2); // 還是兩個角色，而且兩邊都已經有譯名
    expect(before.characters.every((c) => c.forms.every((f) => f.translation))).toBe(true);

    const report = await run(deps, "c3");
    expect(report.merge?.chunks[0]?.merges).toEqual([{ ids: ["p1", "p2"], merged: "p1" }]);

    const after = await glossaryOnDisk();
    expect(after.characters).toHaveLength(1);
    expect(after.characters[0]?.forms.map((f) => [f.source, f.translation])).toEqual([
      ["나현이", "娜賢"],
      ["백나현", "白娜賢"],
    ]);
    expect(after.characters[0]?.genderVotes).toEqual({ male: 0, female: 1 });
  });
});

describe("呼叫紀錄的情境", () => {
  it("每次呼叫模型都帶著哪本小說、哪一章、哪個階段、第幾個單位，同一次執行共用 runId", async () => {
    const { deps, model } = setup();
    await run(deps, "c1");

    const contexts = model.calls.map((c) => c.meta?.context);
    expect(contexts.every((c) => c?.novelId === "novel-a" && c?.chapterId === "c1")).toBe(true);
    expect(new Set(contexts.map((c) => c?.runId)).size).toBe(1);
    expect(contexts.map((c) => c?.stage)).toEqual(["extract-names", "extract-terms", "merge", "translate-names", "translate-terms"]);
    expect(contexts[0]).toMatchObject({ unitIndex: 0, unitTotal: 1 });
  });

  it("不同次執行的 runId 不同（重跑時可以分辨）", async () => {
    const { deps, model } = setup();
    await run(deps, "c1");
    await run(deps, "c2");
    const ids = new Set(model.calls.map((c) => c.meta?.context?.runId));
    expect(ids.size).toBe(2);
  });
});

describe("順序與狀態", () => {
  it("前一章沒處理完就不能處理下一章", async () => {
    const { deps, model } = setup();
    const error = await run(deps, "c2").catch((e) => e);
    expect(error).toBeInstanceOf(PipelineError);
    expect(error.kind).toBe("previous-not-done");
    expect(model.calls).toHaveLength(0);
  });

  it("已經處理完的章節不能重跑", async () => {
    const { deps } = setup();
    await run(deps, "c1");
    const error = await run(deps, "c1").catch((e) => e);
    expect(error).toBeInstanceOf(PipelineError);
    expect(error.kind).toBe("already-done");
  });

  it("找不到章節 → not-found", async () => {
    const { deps } = setup();
    await expect(run(deps, "zzz")).rejects.toMatchObject({ kind: "not-found" });
  });

  it("某個階段失敗：前面的階段保留，錯誤指出是哪個階段；重跑從失敗的階段繼續", async () => {
    let failTranslate = true;
    const { deps, calls, glossaryOnDisk } = setup((input) => {
      if (input.meta?.step === "translate-terms" && failTranslate) return new LlmError("額度不足", "quota", "p");
      return scriptedHandler(input);
    });

    const error = await run(deps, "c1").catch((e) => e);
    expect(error).toBeInstanceOf(StageFailedError);
    expect(error.stage).toBe("translate-terms");
    expect(error.cause).toBeInstanceOf(LlmError);

    const partial = await glossaryOnDisk();
    expect(partial.chapters.c1?.stages).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names"]);
    expect(partial.terms[0]?.translation).toBeUndefined();

    failTranslate = false;
    const extractCalls = calls("extract-names").length;
    const report = await run(deps, "c1");
    expect(report.alreadyCompleted).toEqual(["extract-names", "extract-terms", "classify", "merge", "translate-names"]);
    expect(report.extractNames).toBeUndefined();
    expect(calls("extract-names")).toHaveLength(extractCalls); // 沒有重跑
    expect((await glossaryOnDisk()).chapters.c1?.stages).toHaveLength(6);
  });

  it("模型沒有給某個詞的譯名時，報告列出來，之後出現時仍有機會被翻", async () => {
    const { deps, glossaryOnDisk } = setup((input) => {
      const answer = scriptedAnswer(input.meta?.step as never, input) as { translations?: { source: string }[] };
      if (input.meta?.step === "translate-names") {
        return { translations: (answer.translations ?? []).filter((t) => t.source !== "나현이") };
      }
      return answer;
    });
    const report = await run(deps, "c1");
    expect(report.translateNames?.untranslated).toEqual(["나현이"]);
    expect(report.translateTerms?.untranslated).toEqual([]);
    expect((await glossaryOnDisk()).chapters.c1?.stages).toHaveLength(6);
  });
});

describe("證據檢查", () => {
  it("模型捏造的依據與詞會被丟棄，不會進詞表", async () => {
    const { deps, glossaryOnDisk } = setup((input) => {
      const step = input.meta?.step;
      if (step === "extract-names") return { characters: ["나현이"] };
      if (step === "extract-terms") return { terms: ["없는 용어", "나현이"] };
      if (step === "merge-characters") return { same: [], genders: [{ id: "p1", gender: "male", evidence: "문장이 아니다" }] };
      return scriptedHandler(input);
    });
    const report = await run(deps, "c1");
    expect(report.extractTerms?.chunks[0]?.dropped).toEqual([
      { kind: "term", value: "없는 용어", reason: "not-in-text" },
      { kind: "term", value: "나현이", reason: "is-name" }, // 人名提取已經收了，術語提取不能再收
    ]);
    expect(report.merge?.chunks[0]?.rejected).toEqual([{ kind: "gender", ids: ["p1"], reason: "evidence-not-found" }]);
    const g = await glossaryOnDisk();
    expect(g.terms).toEqual([]);
    expect(g.characters[0]?.gender).toBe("unknown");
  });
});

describe("合併的當下性別一男一女", () => {
  const novel = [
    [{ title: "1화" }, { paragraph: "나현이는 창가에 앉아 있었다." }],
    [{ title: "2화" }, { paragraph: "마지막으로 백나현. 이쪽은 1학년이었다." }, { paragraph: "그녀는 상태창을 닫았다." }],
    [{ title: "3화" }, { paragraph: "나현이라고 불리던 백나현이 웃었다." }],
  ];
  const evidence = "나현이라고 불리던 백나현이 웃었다.";

  /**
   * 第 1 章 나현이 投男票、第 2 章 백나현 投女票（劇本），第 3 章提議把兩邊合併。
   * judge 是性別判斷對「是不是同一個人」的回答；maleVote 是 false 時第 1 章不投男票（兩邊就沒有衝突）。
   */
  async function scenario(judge: unknown, maleVote = true) {
    await writeNovel(root, "novel-a", novel);
    const { deps, calls, glossaryOnDisk } = setup((input) => {
      const step = input.meta?.step;
      if (step === "judge-gender") return judge;
      if (step === "classify-characters") return { same: [] };
      if (step === "merge-characters" && input.meta?.context?.chapterId === "c1") {
        const genders = maleVote ? [{ id: "p1", gender: "male", evidence: "나현이는 창가에 앉아 있었다." }] : [];
        return { same: [], genders };
      }
      if (step === "merge-characters" && input.meta?.context?.chapterId === "c3") {
        const user = input.messages[0]?.content ?? "";
        const ids = [...user.slice(0, user.indexOf("【文本】")).matchAll(/\[(p\d+)\]/g)].map((m) => m[1]);
        return { same: [{ ids, evidence }], genders: [] };
      }
      return scriptedHandler(input);
    });
    deps.steps.gender = deps.steps.extractNames;
    await run(deps, "c1");
    await run(deps, "c2");
    const report = await run(deps, "c3");
    return { report, calls, glossary: await glossaryOnDisk() };
  }

  it("判斷是同一個人：照常合併，性別用判斷的結果，說明留給譯者；判斷看得到兩邊的性別與那句依據", async () => {
    const { report, calls, glossary } = await scenario({ same: "yes", gender: "female", note: "原本是男性，第 3 章起是女性" });

    expect(report.merge?.chunks[0]?.merges).toEqual([
      { ids: ["p1", "p2"], merged: "p1", genderCheck: { same: "yes", gender: "female", note: "原本是男性，第 3 章起是女性" } },
    ]);
    expect(glossary.characters).toHaveLength(1);
    expect(glossary.characters[0]).toMatchObject({
      gender: "female",
      genderVotes: { male: 1, female: 1 },
      genderJudgment: { gender: "female", note: "原本是男性，第 3 章起是女性" },
    });

    expect(calls("judge-gender")).toHaveLength(1);
    const message = calls("judge-gender")[0]?.messages[0]?.content ?? "";
    expect(message).toContain("[p1] 性別：男");
    expect(message).toContain("[p2] 性別：女");
    expect(message).toContain(evidence);
  });

  it("判斷是不同的人：不合併，兩個角色各自保留", async () => {
    const { report, glossary } = await scenario({ same: "no", gender: "unknown", note: "只是名字相近" });

    expect(report.merge?.chunks[0]?.merges).toEqual([
      { ids: ["p1", "p2"], refused: "different-person", genderCheck: { same: "no", gender: "unknown", note: "只是名字相近" } },
    ]);
    expect(glossary.characters.map((c) => [c.id, c.gender])).toEqual([
      ["p1", "male"],
      ["p2", "female"],
    ]);
  });

  it("看不出來：照常合併，性別維持票數算出來的結果（不明），沒有判斷說明", async () => {
    const { report, glossary } = await scenario({ same: "unclear", gender: "unknown", note: "" });

    expect(report.merge?.chunks[0]?.merges[0]).toMatchObject({ ids: ["p1", "p2"], merged: "p1", genderCheck: { same: "unclear" } });
    expect(glossary.characters).toHaveLength(1);
    expect(glossary.characters[0]?.gender).toBe("unknown");
    expect(glossary.characters[0]?.genderJudgment).toBeUndefined();
  });

  it("兩邊性別沒有衝突（只有一邊有票）時不判斷，照常合併", async () => {
    const { report, calls, glossary } = await scenario({ same: "no", gender: "unknown", note: "不該被呼叫" }, false);

    expect(calls("judge-gender")).toHaveLength(0);
    expect(report.merge?.chunks[0]?.merges).toEqual([{ ids: ["p1", "p2"], merged: "p1" }]);
    expect(glossary.characters).toHaveLength(1);
  });
});
