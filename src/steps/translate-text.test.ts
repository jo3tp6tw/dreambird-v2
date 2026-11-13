import { describe, expect, it } from "vitest";
import type { IndexedItem } from "../core/chunk";
import { type Glossary, emptyGlossary } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import {
  MisalignedOutputError,
  UntranslatedOutputError,
  buildTranslateTextMessage,
  contextAfter,
  contextBefore,
  findInconsistencies,
  isUntranslatedKorean,
  takeWithin,
  translateTextChunk,
  verifyLines,
} from "./translate-text";

const glossary: Glossary = {
  ...emptyGlossary(),
  terms: [{ source: "상태창", translation: "狀態視窗", firstChapter: "c1" }],
  characters: [
    {
      id: "p1",
      forms: [
        { source: "나현이", translation: "娜賢", firstChapter: "c1" },
        { source: "백나현", firstChapter: "c2" },
      ],
      gender: "female",
      genderVotes: { male: 0, female: 1 },
      genderEvidence: [],
    },
  ],
};

const entries: IndexedItem[] = [
  { index: 4, item: { paragraph: "나현이는 형을 불렀다." } },
  { index: 5, item: { skip: "***" } },
  { index: 6, item: { paragraph: "상태창이 열렸다. 칼을 들었다." } },
];

describe("翻譯：前後文的範圍", () => {
  it("由近到遠取，累計不超過上限；最近的一段一定取", () => {
    expect(takeWithin(["aa", "bbb", "c"], (s) => s.length, 5)).toEqual(["aa", "bbb"]);
    expect(takeWithin(["aa", "bbb", "c"], (s) => s.length, 4)).toEqual(["aa"]);
    expect(takeWithin(["aaaaaa", "b"], (s) => s.length, 3)).toEqual(["aaaaaa"]); // 第一段自己就超過，還是取
    expect(takeWithin([], (s: string) => s.length, 3)).toEqual([]);
  });

  it("前文取最靠近小塊的那幾段，順序維持原本的；以原文字數計", () => {
    const translated = [
      { source: "가가가가", translation: "一" },
      { source: "나나나", translation: "二" },
      { source: "다다", translation: "三" },
    ];
    expect(contextBefore(translated, 5)).toEqual([
      { source: "나나나", translation: "二" },
      { source: "다다", translation: "三" },
    ]);
    expect(contextBefore(translated, 100)).toEqual(translated);
    expect(contextBefore([], 100)).toEqual([]);
  });

  it("後文從小塊後面第一段開始取", () => {
    expect(contextAfter(["가가", "나나나", "다"], 5)).toEqual(["가가", "나나나"]);
    expect(contextAfter(["가가", "나나나", "다"], 3)).toEqual(["가가"]);
  });
});

describe("翻譯：輸入", () => {
  it("帶視角、詞表、前文、後文、段落編號；後文放在要翻譯的文本前面", () => {
    const message = buildTranslateTextMessage({
      glossary,
      entries,
      pov: [
        { start: 0, person: "first", narrator: "백나현" },
        { start: 6, person: "third", viewpoint: null },
      ],
      previous: [{ source: "앞 문장", translation: "前一句" }],
      following: ["뒤 문장 하나", "뒤 문장 둘"],
    });
    // 叫法反查目前的角色：백나현 還沒有譯名，性別來自角色
    expect(message).toContain("[4]～[5]：第一人稱，「我」是 백나현（尚無譯名，性別：女（推測））");
    expect(message).toContain("[6]～[6]：第三人稱，沒有固定跟著某個角色");
    expect(message).toContain("人名：나현이→娜賢（性別：女（推測））");
    expect(message).toContain("術語：상태창→狀態視窗");
    expect(message).toContain("【前文（已翻譯，只供參考，不要輸出）】\n原文：앞 문장\n譯文：前一句");
    expect(message).toContain("【後文（還沒翻譯，只供參考，不要翻譯、不要輸出）】\n뒤 문장 하나\n\n뒤 문장 둘");
    expect(message).toContain("[4] 나현이는 형을 불렀다.");
    expect(message).not.toContain("***");
    expect(message).not.toContain("本章");
    expect(message.indexOf("【後文")).toBeLessThan(message.indexOf("【要翻譯的文本】"));
    expect(message.endsWith("[6] 상태창이 열렸다. 칼을 들었다.")).toBe(true);
  });

  it("沒有前文、後文時那兩段不出現；詞表只看要翻譯的文本", () => {
    const g: Glossary = { ...glossary, terms: [...glossary.terms, { source: "뒤", translation: "後", firstChapter: "c1" }] };
    const message = buildTranslateTextMessage({ glossary: g, entries, pov: [], previous: [], following: [] });
    expect(message).not.toContain("【前文");
    expect(message).not.toContain("【後文");
    expect(message).not.toContain("뒤→後");
  });
});

describe("翻譯：檢查", () => {
  it("段落要剛好對上", () => {
    expect(verifyLines([{ index: 6, text: " B " }, { index: 4, text: "A" }], [4, 6])).toEqual([
      { index: 4, text: "A" },
      { index: 6, text: "B" },
    ]);
    expect(() => verifyLines([{ index: 4, text: "A" }], [4, 6])).toThrow(MisalignedOutputError);
    expect(() => verifyLines([{ index: 4, text: "A" }, { index: 6, text: "B" }, { index: 7, text: "C" }], [4, 6])).toThrow(
      MisalignedOutputError,
    );
    expect(() => verifyLines([{ index: 4, text: "A" }, { index: 6, text: " " }], [4, 6])).toThrow(MisalignedOutputError);
  });

  it("漏翻韓文判斷", () => {
    expect(isUntranslatedKorean("오늘은 그냥 청소나 하는 걸로.", "오늘은 그냥 청소나 하는 걸로.")).toBe(true);
    expect(isUntranslatedKorean("오늘은 그냥 청소나 하는 걸로.", "今天就隨便打掃一下吧。")).toBe(false);
    expect(isUntranslatedKorean("나현이는 형을 불렀다. 오늘은 그냥 청소나 하는 걸로.", "娜賢叫了大哥。오늘은 그냥 청소나 하는 걸로.")).toBe(true);
    expect(isUntranslatedKorean("...", "...")).toBe(false);
  });

  it("一致性：原文有詞表的詞，譯文沒有用它的譯名", () => {
    const found = findInconsistencies(glossary, "나현이는 상태창을 봤다. 칼.", "娜賢看了狀態欄。刀。");
    expect(found).toEqual([{ source: "상태창", expected: "狀態視窗", kind: "glossary" }]);
  });

  it("一致性：詞表詞只出現在更長的詞表詞裡面時不算", () => {
    const g: Glossary = {
      ...emptyGlossary(),
      terms: [
        { source: "가나", translation: "甲乙", firstChapter: "c1" },
        { source: "가나 다라", translation: "丙丁", firstChapter: "c1" },
      ],
    };
    expect(findInconsistencies(g, "가나 다라 떴다.", "丙丁出來了嗎？")).toEqual([]);
    expect(findInconsistencies(g, "가나 다라. 가나가 왔다.", "丙丁。戊來了。")).toEqual([
      { source: "가나", expected: "甲乙", kind: "glossary" },
    ]);
  });
});

describe("翻譯：呼叫", () => {
  const input = { glossary, entries, pov: [], previous: [] };

  it("段落不對齊時重問一次", async () => {
    const model = createFakeModel([
      JSON.stringify({ lines: [{ index: 4, text: "娜賢叫了大哥。" }] }),
      JSON.stringify({
        lines: [
          { index: 4, text: "娜賢叫了大哥。" },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
    ]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, input);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[0]?.meta?.step).toBe("translate-text");
    expect(result?.retries).toBe(1);
    expect(result?.lines.map((l) => l.index)).toEqual([4, 6]);
    expect(result?.inconsistencies).toEqual([]);
    expect(result?.usage.inputTokens).toBe(2);
  });

  it("重問後還是不對齊就失敗", async () => {
    const model = createFakeModel([JSON.stringify({ lines: [] })]);
    await expect(translateTextChunk({ model, systemPrompt: "S" }, input)).rejects.toThrow(MisalignedOutputError);
    expect(model.calls).toHaveLength(2);
  });

  it("譯文漏翻韓文時重問一次，仍漏翻則失敗", async () => {
    const model = createFakeModel([
      JSON.stringify({
        lines: [
          { index: 4, text: "나현이는 형을 불렀다." },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
      JSON.stringify({
        lines: [
          { index: 4, text: "娜賢叫了大哥。" },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
    ]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, input);
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.lines[0]?.text).toBe("娜賢叫了大哥。");

    const alwaysUntranslated = createFakeModel([
      JSON.stringify({
        lines: [
          { index: 4, text: "나현이는 형을 불렀다." },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
    ]);
    await expect(translateTextChunk({ model: alwaysUntranslated, systemPrompt: "S" }, input)).rejects.toThrow(
      UntranslatedOutputError,
    );
    expect(alwaysUntranslated.calls).toHaveLength(2);
  });

  it("只有 skip 的小塊不呼叫", async () => {
    const model = createFakeModel(["{}"]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, { ...input, entries: [{ index: 5, item: { skip: 1 } }] });
    expect(result).toBeUndefined();
    expect(model.calls).toHaveLength(0);
  });
});
