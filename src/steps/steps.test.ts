import { describe, expect, it } from "vitest";
import { parseChapter } from "../core/chapter";
import { type Glossary, addExtraction, emptyGlossary, mergeCharacters, setTranslation } from "../core/glossary";
import { LlmError } from "../ports/llm";
import { createFakeModel } from "../testing/fake-model";
import { classifyGroup, classifySchema, verifyClassification } from "./classify-characters";
import { buildExtractNamesMessage, extractNames, verifyWords } from "./extract-names";
import { buildExtractTermsMessage, dropNames, extractTerms } from "./extract-terms";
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

describe("流程一 extract-names", () => {
  it("訊息：已收錄且出現的人名列在前面，標題加標記，skip 不送出；不提術語", () => {
    const text = buildExtractNamesMessage(glossary(), items);
    expect(text).toContain("【已收錄的人名（不要重複輸出）】\n서하윤、하윤");
    expect(text).not.toContain("이도현"); // 沒出現
    expect(text).not.toContain("術語");
    expect(text).toContain("[標題] 1화 상태창");
    expect(text).not.toContain("***");
  });

  it("沒有已收錄的人名時省略該段", () => {
    expect(buildExtractNamesMessage(emptyGlossary(), items).startsWith("【文本】")).toBe(true);
  });

  it("出處檢查：沒出現的丟棄，去空白、去重", () => {
    const { kept, dropped } = verifyWords("term", [" 상태창 ", "상태창", "Status", ""], "서하윤은 상태창을 열었다.");
    expect(kept).toEqual(["상태창"]);
    expect(dropped.map((d) => `${d.kind}:${d.value}:${d.reason}`).sort()).toEqual(["term::empty", "term:Status:not-in-text"].sort());
  });

  it("呼叫模型並回傳通過檢查的人名；只有 skip 時不呼叫", async () => {
    const model = createFakeModel([JSON.stringify({ characters: ["서하윤", "Alice"] })]);
    const result = await extractNames(deps(model), { glossary: emptyGlossary(), items });
    expect(result?.characters).toEqual(["서하윤"]);
    expect(result?.dropped.map((d) => d.value)).toEqual(["Alice"]);
    expect(model.calls[0]?.system).toBe("SYSTEM");
    expect(model.calls[0]?.meta?.step).toBe("extract-names");

    const idle = createFakeModel(["{}"]);
    expect(await extractNames(deps(idle), { glossary: emptyGlossary(), items: parseChapter([{ skip: "x" }]) })).toBeUndefined();
    expect(idle.calls).toHaveLength(0);
  });
});

describe("流程二 extract-terms", () => {
  it("訊息：這段文字裡的人名（不要收）、已收錄的術語、文本", () => {
    const text = buildExtractTermsMessage(glossary(), items);
    expect(text).toContain("【這段文字裡的人名（不是術語，不要收）】\n서하윤、하윤");
    expect(text).toContain("【已收錄的術語（不要重複輸出）】\n상태창、천둥 길드");
    expect(text).not.toContain("이도현");
    expect(text).toContain("[標題] 1화 상태창");
  });

  it("跟任何人名叫法完全相同的詞去掉，其他留下", () => {
    const { kept, dropped } = dropNames(glossary(), ["하윤", "마신", "이도현"]);
    expect(kept).toEqual(["마신"]);
    expect(dropped).toEqual([
      { kind: "term", value: "하윤", reason: "is-name" },
      { kind: "term", value: "이도현", reason: "is-name" },
    ]);
  });

  it("呼叫模型：收到人名或沒出現的詞都丟棄", async () => {
    const g = addExtraction(emptyGlossary(), { terms: [], characters: ["서하윤"] }, "1").glossary;
    const model = createFakeModel([JSON.stringify({ terms: ["상태창", "서하윤", "없는말"] })]);
    const result = await extractTerms(deps(model), { glossary: g, items });
    expect(result?.terms).toEqual(["상태창"]);
    expect(result?.dropped.map((d) => `${d.value}:${d.reason}`)).toEqual(["없는말:not-in-text", "서하윤:is-name"]);
    expect(model.calls[0]?.meta?.step).toBe("extract-terms");

    const idle = createFakeModel(["{}"]);
    expect(await extractTerms(deps(idle), { glossary: g, items: parseChapter([{ skip: "x" }]) })).toBeUndefined();
  });
});

describe("流程三 classify", () => {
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

describe("流程五、六 translate-names／translate-terms", () => {
  it("只挑這個小塊裡出現、還沒有譯名、指定那一種的詞", () => {
    let g = glossary();
    g = setTranslation(g, "상태창", "狀態視窗").glossary;
    expect(wordsToTranslate(g, items, "person").map((w) => w.source)).toEqual(["서하윤", "하윤"]);
    expect(wordsToTranslate(g, items, "term").map((w) => w.source)).toEqual(["천둥 길드"]);
  });

  it("人名的訊息：附性別、同角色已有譯名的其他叫法；不附人名清單", () => {
    let g = glossary();
    g = setTranslation(g, "서하윤", "徐夏潤").glossary;
    const text = buildTranslateMessage(g, wordsToTranslate(g, items, "person"), items);
    expect(text).toContain("하윤（人名）｜性別：不明｜同一角色的其他叫法：서하윤→徐夏潤");
    expect(text).not.toContain("（術語）");
    expect(text).not.toContain("【這段文字裡已有譯名的人名】");
    expect(text).toContain("【文本】");
  });

  it("術語的訊息：附這段文字裡已有譯名的術語和人名", () => {
    let g = glossary();
    g = setTranslation(g, "서하윤", "徐夏潤").glossary;
    g = setTranslation(g, "상태창", "狀態視窗").glossary;
    const text = buildTranslateMessage(g, wordsToTranslate(g, items, "term"), items);
    expect(text).toContain("천둥 길드（術語）");
    expect(text).not.toContain("상태창（術語）"); // 已有譯名，不用再翻
    expect(text).not.toContain("（人名）");
    expect(text).toContain("【這段文字裡已有譯名的術語】\n상태창→狀態視窗");
    expect(text).toContain("【這段文字裡已有譯名的人名】\n서하윤→徐夏潤");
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
    expect(await translateChunk(deps(model), { glossary: glossary(), items: none, kind: "person" })).toBeUndefined();

    const broken = createFakeModel([new LlmError("壞了", "auth", "p")]);
    await expect(translateChunk(deps(broken), { glossary: glossary(), items, kind: "term" })).rejects.toThrow("壞了");
  });

  it("一次只翻一種，步驟名稱跟著種類", async () => {
    const names = createFakeModel([JSON.stringify({ translations: [{ source: "서하윤", translation: "徐夏潤" }] })]);
    const a = await translateChunk(deps(names), { glossary: glossary(), items, kind: "person" });
    expect(a?.translations).toEqual([{ source: "서하윤", translation: "徐夏潤" }]);
    expect(names.calls[0]?.meta?.step).toBe("translate-names");

    const terms = createFakeModel([JSON.stringify({ translations: [{ source: "서하윤", translation: "x" }, { source: "상태창", translation: "狀態視窗" }] })]);
    const b = await translateChunk(deps(terms), { glossary: glossary(), items, kind: "term" });
    expect(b?.translations).toEqual([{ source: "상태창", translation: "狀態視窗" }]);
    expect(b?.rejected).toEqual([{ source: "서하윤", reason: "not-requested" }]);
    expect(terms.calls[0]?.meta?.step).toBe("translate-terms");
  });
});
