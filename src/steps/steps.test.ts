import { describe, expect, it } from "vitest";
import { parseChapter } from "../core/chapter";
import { type Glossary, addExtraction, emptyGlossary, mergeCharacters, setTranslation } from "../core/glossary";
import { LlmError } from "../ports/llm";
import { createFakeModel } from "../testing/fake-model";
import { classifyGroup, classifySchema, verifyClassification } from "./classify-characters";
import { changedNearOnly, verifyDecide, verifyRecord } from "./consistency";
import { buildExtractNamesMessage, extractNames, verifyWords } from "./extract-names";
import { buildExtractTermsMessage, dropNames, extractTerms, verifyLines } from "./extract-terms";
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
    expect(text).toContain("【已收录的人名（不要重复输出）】\n서하윤、하윤");
    expect(text).not.toContain("이도현"); // 沒出現
    expect(text).not.toContain("术语");
    expect(text).toContain("[标题] 1화 상태창");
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
    expect(text).toContain("【这段文字里的人名（不是术语，不要收）】\n서하윤、하윤");
    expect(text).toContain("【已收录的术语（不要重复输出）】\n상태창、천둥 길드");
    expect(text).not.toContain("이도현");
    expect(text).toContain("[标题] 1화 상태창");
  });

  it("文本每一行標上行號（用傳入的 item 索引，標題行再標 [標題]）", () => {
    const text = buildExtractTermsMessage(glossary(), items, [10, 11, 12, 13]);
    expect(text).toContain("[10] [标题] 1화 상태창");
    expect(text).toContain("[11] 서하윤은 상태창을 열었다.");
    expect(text).toContain("[13] 그녀는 천둥 길드로 향했다.");
    expect(buildExtractTermsMessage(glossary(), items)).toContain("[1] 서하윤은 상태창을 열었다.");
  });

  it("引用檢查：行號要在這個大塊裡、那一行要真的含有這個詞，否則只是不記出處", () => {
    const lines = verifyLines(
      [
        { term: "천둥 길드", line: 13 },
        { term: "상태창", line: 99 },
        { term: "마신", line: 11 },
        { term: "열었다", line: undefined },
      ],
      items,
      [10, 11, 12, 13],
    );
    expect(lines).toEqual({ "천둥 길드": 13 });
  });

  it("呼叫模型：術語附行號就記下出處；沒附行號（舊格式）也照收", async () => {
    const g = emptyGlossary();
    const model = createFakeModel([
      JSON.stringify({ terms: [{ term: "상태창", line: 11 }, { term: "천둥 길드", line: 11 }, "열었다"] }),
    ]);
    const result = await extractTerms(deps(model), { glossary: g, items, indexes: [10, 11, 12, 13] });
    expect(result?.terms).toEqual(["상태창", "천둥 길드", "열었다"]);
    expect(result?.lines).toEqual({ 상태창: 11 }); // 천둥 길드 不在第 11 行 → 不記出處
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

  it("id 不在候選內、不足兩個都丟棄", () => {
    const verified = verifyClassification(
      classifySchema.parse({
        same: [{ ids: ["p1", "p3"] }, { ids: ["p1", "p99"] }, { ids: ["p1"] }],
      }),
      new Set(["p1", "p3"]),
    );
    expect(verified.groups).toEqual([["p1", "p3"]]);
    expect(verified.rejected.map((r) => r.reason)).toEqual(["unknown-id", "too-few"]);
  });

  it("呼叫模型時，候選角色附上叫法與已有的譯名", async () => {
    let g = glossary();
    g = setTranslation(g, "서하윤", "徐夏潤").glossary;
    const model = createFakeModel([JSON.stringify({ same: [] })]);
    const result = await classifyGroup(deps(model), { characters: g.characters, passages });
    expect(result.groups).toEqual([]);
    const sent = model.calls[0]?.messages[0]?.content ?? "";
    expect(sent).toContain("[p1] 서하윤（译名：徐夏潤）、하윤");
    expect(sent).toContain("(1，第 1 章)");
  });
});

describe("流程三 merge", () => {
  it("只列出這段文本裡出現的角色，並標出這段出現的叫法與目前性別", () => {
    const present = charactersInChunk(glossary(), items);
    expect(present.map((p) => p.character.id)).toEqual(["p1"]); // 이도현 沒出現
    const text = buildMergeMessage(present, items);
    expect(text).toContain("[p1] 叫法：서하윤、하윤｜这段出现：서하윤、하윤｜目前性别：不明");
    expect(text).toContain("[标题] 1화 상태창");
  });

  it("verifyMerge：id 必須在清單內且至少兩個", () => {
    const result = verifyMerge(
      mergeSchema.parse({
        same: [{ ids: ["p1", "p2"] }, { ids: ["p1"] }, { ids: ["p1", "p9"] }],
        genders: [
          { id: "p1", gender: "female" },
          { id: "p9", gender: "male" },
        ],
      }),
      new Set(["p1", "p2"]),
    );
    expect(result.groups).toEqual([["p1", "p2"]]);
    expect(result.genders.map((g) => [g.id, g.gender])).toEqual([["p1", "female"]]);
    expect(result.rejected.map((r) => `${r.kind}:${r.reason}`)).toEqual([
      "same:too-few",
      "same:unknown-id",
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
    const model = createFakeModel([JSON.stringify({ same: [], genders: [{ id: "p1", gender: "female" }] })]);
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
    expect(text).toContain("하윤（人名）｜性别：不明｜同一角色的其他叫法：서하윤→徐夏潤");
    expect(text).not.toContain("（术语）");
    expect(text).not.toContain("【这段文字里已有译名的人名】");
    expect(text).toContain("【文本】");
  });

  it("術語的訊息：附這段文字裡已有譯名的術語和人名", () => {
    let g = glossary();
    g = setTranslation(g, "서하윤", "徐夏潤").glossary;
    g = setTranslation(g, "상태창", "狀態視窗").glossary;
    const text = buildTranslateMessage(g, wordsToTranslate(g, items, "term"), items);
    expect(text).toContain("천둥 길드（术语）");
    expect(text).not.toContain("상태창（术语）"); // 已有譯名，不用再翻
    expect(text).not.toContain("（人名）");
    expect(text).toContain("【这段文字里已有译名的术语】\n상태창→狀態視窗");
    expect(text).toContain("【这段文字里已有译名的人名】\n서하윤→徐夏潤");
  });

  it("verifyTranslations：只收清單裡的詞、非空、不重複", () => {
    const result = verifyTranslations(
      { translations: [{ source: "상태창", translation: " 狀態視窗 " }, { source: "상태창", translation: "別的" }, { source: "없는말", translation: "x" }, { source: "하윤", translation: " " }] },
      new Set(["상태창", "하윤"]),
    );
    expect(result.translations).toEqual([{ source: "상태창", translation: "狀態視窗" }]);
    expect(result.rejected.map((r) => r.reason)).toEqual(["duplicate", "not-requested", "empty"]);
  });

  it("翻人名：is_name 是 false 的詞不收譯名，列進 notNames；翻術語時不理會這個欄位", () => {
    const answer = {
      translations: [
        { source: "서하윤", is_name: true, translation: "徐夏潤" },
        { source: "상태창", is_name: false, translation: "狀態視窗" },
        { source: "하윤", translation: "夏潤" }, // 舊格式沒有 is_name：視為人名
      ],
    };
    const names = verifyTranslations(answer, new Set(["서하윤", "상태창", "하윤"]), "person");
    expect(names.translations).toEqual([{ source: "서하윤", translation: "徐夏潤" }, { source: "하윤", translation: "夏潤" }]);
    expect(names.notNames).toEqual(["상태창"]);

    const terms = verifyTranslations(answer, new Set(["상태창"]), "term");
    expect(terms.translations).toEqual([{ source: "상태창", translation: "狀態視窗" }]);
    expect(terms.notNames).toEqual([]);
  });

  it("翻人名的呼叫：模型回報不是人名的詞，結果的 notNames 帶出來", async () => {
    const model = createFakeModel([JSON.stringify({ translations: [{ source: "서하윤", is_name: false, translation: "某物" }] })]);
    const r = await translateChunk(deps(model), { glossary: glossary(), items, kind: "person" });
    expect(r?.notNames).toEqual(["서하윤"]);
    expect(r?.translations).toEqual([]);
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

describe("多章用詞檢查 consistency", () => {
  it("記錄：譯法必須逐字出現在那一段的譯文裡；沒有對應時是空陣列", () => {
    const input = {
      word: "출시",
      items: [
        { source: "출시 초기", translation: "上市初期" },
        { source: "출시했다", translation: "推出了" },
      ],
    };
    const out = verifyRecord(
      { items: [{ id: 1, renderings: ["上市", "上市", "發售"], sense: "發行" }, { id: 2, renderings: [], sense: "推出" }, { id: 9, renderings: ["x"], sense: "" }] },
      input,
    );
    expect(out.items).toEqual([{ renderings: ["上市"], sense: "發行" }, { renderings: [], sense: "推出" }]);
    expect(out.dropped).toBe(1);
  });

  it("初步判斷：至少兩種譯法、統一用詞在組內、同一個譯法只能在一組", () => {
    const row = (rendering: string) => ({ rendering, count: 1, senses: [], examples: [] });
    const input = { word: "출시", renderings: [row("上市"), row("推出"), row("發售")] };
    const out = verifyDecide(
      {
        groups: [
          { ids: [1, 2], target: 1, reason: "同一件事" },
          { ids: [2, 3], target: 3, reason: "重複" },
          { ids: [3], target: 3, reason: "只有一個" },
          { ids: [1, 3], target: 2, reason: "统一用词不在組內" },
        ],
      },
      input,
    );
    expect(out.suspects).toEqual([{ renderings: ["上市", "推出"], target: "上市", reason: "同一件事" }]);
    expect(out.rejected).toBe(3);
  });

  it("修改後確認：改動只能在原本譯法附近", () => {
    const before = "那天晚上，大家都在討論遊戲推出初期的事情，只有他一個人默默地看著窗外的雨。";
    expect(changedNearOnly(before, before.replace("推出", "上市"), ["推出"])).toBe(true);
    expect(changedNearOnly(before, before.replace("推出", "上市").replace("窗外的雨", "窗外的雪"), ["推出"])).toBe(false);
    expect(changedNearOnly(before, before.replace("那天晚上", "那天夜裡").replace("推出", "上市"), ["推出"])).toBe(false);
  });
});
