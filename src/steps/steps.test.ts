import { describe, expect, it } from "vitest";
import { parseChapter } from "../core/chapter";
import { type Glossary, addExtraction, emptyGlossary, mergeCharacters, setTranslation } from "../core/glossary";
import { LlmError } from "../ports/llm";
import { createFakeModel } from "../testing/fake-model";
import { classifyGroup, classifySchema, verifyClassification } from "./classify-characters";
import { buildExtractMessage, extractWords, verifyExtraction } from "./extract-glossary";
import { buildMergeMessage, charactersInChunk, judgeChunk, mergeSchema, verifyMerge } from "./merge-characters";
import { buildTranslateMessage, translateChunk, verifyTranslations, wordsToTranslate } from "./translate-words";

const items = parseChapter([
  { title: "1화 상태창" },
  { paragraph: "서하윤은 상태창을 열었다." },
  { skip: "***" },
  { paragraph: "그녀는 천둥 길드로 향했다." },
]);

function glossary(): Glossary {
  let g = addExtraction(emptyGlossary(), { terms: ["상태창", "천둥 길드"], characters: ["서하윤", "하윤", "이도현"] }, "1").glossary;
  g = mergeCharacters(g, ["p1", "p2"]).glossary; // 서하윤 + 하윤
  return g;
}

const deps = (model: ReturnType<typeof createFakeModel>) => ({ model, systemPrompt: "SYSTEM" });

describe("流程一 extract", () => {
  it("訊息：已收錄且出現的詞列在前面，標題加標記，skip 不送出", () => {
    const text = buildExtractMessage(glossary(), items);
    expect(text).toContain("【已收錄的詞（不要重複輸出）】");
    expect(text).toContain("術語：상태창、천둥 길드");
    expect(text).toContain("人名：서하윤、하윤");
    expect(text).not.toContain("이도현"); // 沒出現
    expect(text).toContain("[標題] 1화 상태창");
    expect(text).not.toContain("***");
  });

  it("沒有已收錄的詞時省略該段", () => {
    expect(buildExtractMessage(emptyGlossary(), items).startsWith("【文本】")).toBe(true);
  });

  it("出處檢查：沒出現的丟棄，去空白、去重", () => {
    const { kept, dropped } = verifyExtraction(
      { terms: [" 상태창 ", "상태창", "Status", ""], characters: ["서하윤", "Alice"] },
      "서하윤은 상태창을 열었다.",
    );
    expect(kept).toEqual({ terms: ["상태창"], characters: ["서하윤"] });
    expect(dropped.map((d) => `${d.kind}:${d.value}:${d.reason}`).sort()).toEqual(
      ["character:Alice:not-in-text", "term::empty", "term:Status:not-in-text"].sort(),
    );
  });

  it("呼叫模型並回傳通過檢查的結果；只有 skip 時不呼叫", async () => {
    const model = createFakeModel([JSON.stringify({ terms: ["상태창", "없는말"], characters: ["서하윤"] })]);
    const result = await extractWords(deps(model), { glossary: emptyGlossary(), items });
    expect(result?.extraction).toEqual({ terms: ["상태창"], characters: ["서하윤"] });
    expect(model.calls[0]?.system).toBe("SYSTEM");
    expect(model.calls[0]?.meta?.step).toBe("extract-glossary");

    const idle = createFakeModel(["{}"]);
    expect(await extractWords(deps(idle), { glossary: emptyGlossary(), items: parseChapter([{ skip: "x" }]) })).toBeUndefined();
    expect(idle.calls).toHaveLength(0);
  });
});

describe("流程二 classify", () => {
  const chars = glossary().characters;
  const passages = [{ chapterId: "1", text: "서하윤은 상태창을 열었다.\n그녀는 하윤이라고 불렸다." }];

  it("依據在參考文本裡才接受；id 不在候選內、不足兩個、依據找不到都丟棄", () => {
    const verified = verifyClassification(
      classifySchema.parse({
        same: [
          { ids: ["p1", "p3"], evidence: "그녀는 하윤이라고 불렸다." },
          { ids: ["p1", "p99"], evidence: "그녀는 하윤이라고 불렸다." },
          { ids: ["p1"], evidence: "그녀는 하윤이라고 불렸다." },
          { ids: ["p1", "p3"], evidence: "原文裡沒有的句子" },
        ],
      }),
      new Set(["p1", "p3"]),
      passages,
    );
    expect(verified.groups).toEqual([["p1", "p3"]]);
    expect(verified.groupEvidence).toEqual(["그녀는 하윤이라고 불렸다."]); // 通過的每一組附上它的依據
    expect(verified.rejected.map((r) => r.reason)).toEqual(["unknown-id", "too-few", "evidence-not-found"]);
  });

  it("呼叫模型時，候選角色附上叫法與已有的譯名", async () => {
    let g = glossary();
    g = setTranslation(g, "서하윤", "徐夏潤").glossary;
    const model = createFakeModel([JSON.stringify({ same: [] })]);
    const result = await classifyGroup(deps(model), { characters: g.characters, passages });
    expect(result.groups).toEqual([]);
    const sent = model.calls[0]?.messages[0]?.content ?? "";
    expect(sent).toContain("[p1] 서하윤（譯名：徐夏潤）、하윤");
    expect(sent).toContain("(1，第 1 章)");
  });
});

describe("流程三 merge", () => {
  it("只列出這段文本裡出現的角色，並標出這段出現的叫法與目前性別", () => {
    const present = charactersInChunk(glossary(), items);
    expect(present.map((p) => p.character.id)).toEqual(["p1"]); // 이도현 沒出現
    const text = buildMergeMessage(present, items);
    expect(text).toContain("[p1] 叫法：서하윤、하윤｜這段出現：서하윤、하윤｜目前性別：不明");
    expect(text).toContain("[標題] 1화 상태창");
  });

  it("verifyMerge：依據必須在這段文本裡；id 必須在清單內", () => {
    const text = "서하윤은 상태창을 열었다.\n그녀는 천둥 길드로 향했다.";
    const result = verifyMerge(
      mergeSchema.parse({
        same: [{ ids: ["p1", "p2"], evidence: "그녀는 천둥 길드로 향했다." }, { ids: ["p1", "p2"], evidence: "沒有" }],
        genders: [
          { id: "p1", gender: "female", evidence: "그녀는 천둥 길드로 향했다." },
          { id: "p1", gender: "male", evidence: "沒有" },
          { id: "p9", gender: "male", evidence: "그녀는 천둥 길드로 향했다." },
        ],
      }),
      new Set(["p1", "p2"]),
      text,
    );
    expect(result.groups).toEqual([["p1", "p2"]]);
    expect(result.groupEvidence).toEqual(["그녀는 천둥 길드로 향했다."]);
    expect(result.genders.map((g) => [g.id, g.gender])).toEqual([["p1", "female"]]);
    expect(result.rejected.map((r) => `${r.kind}:${r.reason}`)).toEqual([
      "same:evidence-not-found",
      "gender:evidence-not-found",
      "gender:unknown-id",
    ]);
  });

  it("沒有角色出現時不呼叫模型", async () => {
    const model = createFakeModel(["{}"]);
    const only = parseChapter([{ paragraph: "아무도 없다." }]);
    expect(await judgeChunk(deps(model), { glossary: glossary(), items: only })).toBeUndefined();
    expect(model.calls).toHaveLength(0);
  });

  it("呼叫模型並回傳驗證後的結果", async () => {
    const model = createFakeModel([
      JSON.stringify({ same: [], genders: [{ id: "p1", gender: "female", evidence: "그녀는 천둥 길드로 향했다." }] }),
    ]);
    const result = await judgeChunk(deps(model), { glossary: glossary(), items });
    expect(result?.genders).toHaveLength(1);
    expect(model.calls[0]?.meta?.step).toBe("merge-characters");
  });
});

describe("流程四 translate", () => {
  it("只挑這個小塊裡出現、還沒有譯名的詞", () => {
    let g = glossary();
    g = setTranslation(g, "상태창", "狀態視窗").glossary;
    expect(wordsToTranslate(g, items).map((w) => w.source)).toEqual(["천둥 길드", "서하윤", "하윤"]);
  });

  it("訊息：人名附性別、同角色已有譯名的其他叫法、看起來相關的已翻譯詞", () => {
    let g = glossary();
    g = setTranslation(g, "서하윤", "徐夏潤").glossary;
    g = setTranslation(g, "상태창", "狀態視窗").glossary;
    const text = buildTranslateMessage(g, wordsToTranslate(g, items), items);
    expect(text).toContain("하윤（人名）｜性別：不明｜同一角色的其他叫法：서하윤→徐夏潤");
    expect(text).toContain("천둥 길드（術語）");
    expect(text).not.toContain("상태창（術語）"); // 已有譯名，不用再翻
    expect(text).toContain("【文本】");
  });

  it("verifyTranslations：只收清單裡的詞、非空、不重複", () => {
    const result = verifyTranslations(
      { translations: [{ source: "상태창", translation: " 狀態視窗 " }, { source: "상태창", translation: "別的" }, { source: "없는말", translation: "x" }, { source: "하윤", translation: " " }] },
      new Set(["상태창", "하윤"]),
    );
    expect(result.translations).toEqual([{ source: "상태창", translation: "狀態視窗" }]);
    expect(result.rejected.map((r) => r.reason)).toEqual(["duplicate", "not-requested", "empty"]);
  });

  it("沒有要翻譯的詞時不呼叫模型；模型錯誤原樣丟出", async () => {
    const model = createFakeModel(["{}"]);
    const none = parseChapter([{ paragraph: "아무도 없다." }]);
    expect(await translateChunk(deps(model), { glossary: glossary(), items: none })).toBeUndefined();

    const broken = createFakeModel([new LlmError("壞了", "auth", "p")]);
    await expect(translateChunk(deps(broken), { glossary: glossary(), items })).rejects.toThrow("壞了");
  });
});
