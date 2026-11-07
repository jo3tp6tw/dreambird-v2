import { describe, expect, it } from "vitest";
import type { TempTerm } from "../core/analysis";
import type { IndexedItem } from "../core/chunk";
import { type Glossary, emptyGlossary } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import {
  MisalignedOutputError,
  buildTranslateTextMessage,
  findInconsistencies,
  translateTextChunk,
  verifyChapterTerms,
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

const tempTerms: TempTerm[] = [
  { source: "형", kind: "address", note: "主角對도현的稱呼", count: 3 },
  { source: "칼", kind: "sense", note: "這章指菜刀", count: 2 },
  { source: "없음", kind: "object", note: "", count: 2 },
];

describe("流程六：輸入", () => {
  it("帶視角、詞表、已定與未定的暫時術語、前文、段落編號", () => {
    const message = buildTranslateTextMessage({
      glossary,
      entries,
      pov: [
        { start: 0, person: "first", narrator: "백나현" },
        { start: 6, person: "third", viewpoint: null },
      ],
      tempTerms,
      chapterTerms: [{ source: "칼", translation: "菜刀", chunk: 0 }],
      previous: [{ source: "앞 문장", translation: "前一句" }],
    });
    // 叫法反查目前的角色：백나현 還沒有譯名，性別來自角色
    expect(message).toContain("[4]～[5]：第一人稱，「我」是 백나현（尚無譯名，性別：女（推測））");
    expect(message).toContain("[6]～[6]：第三人稱，沒有固定跟著某個角色");
    expect(message).toContain("人名：나현이→娜賢（性別：女（推測））");
    expect(message).toContain("術語：상태창→狀態視窗");
    expect(message).toContain("【本章已定的譯法】\n칼→菜刀（詞義：這章指菜刀）");
    expect(message).toContain("【本章需要統一、還沒有譯法的詞】\n형（稱呼：主角對도현的稱呼）");
    expect(message).not.toContain("없음");
    expect(message).toContain("原文：앞 문장\n譯文：前一句");
    expect(message).toContain("[4] 나현이는 형을 불렀다.");
    expect(message).not.toContain("***");
  });
});

describe("流程六：檢查", () => {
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

  it("暫時術語的譯法：要是要求的、不是空的、出現在譯文裡", () => {
    const result = verifyChapterTerms(
      [
        { source: "형", translation: "大哥" },
        { source: "칼", translation: "刀" },
        { source: "없음", translation: "沒有" },
        { source: "형", translation: "哥" },
      ],
      new Set(["형", "없음"]),
      "娜賢叫了大哥。",
    );
    expect(result.accepted).toEqual([{ source: "형", translation: "大哥" }]);
    expect(result.rejected).toEqual([
      { source: "칼", reason: "not-requested" },
      { source: "없음", reason: "not-in-translation" },
      { source: "형", reason: "duplicate" },
    ]);
  });

  it("一致性：原文有詞，譯文沒有用它的譯名", () => {
    const found = findInconsistencies(
      glossary,
      "나현이는 상태창을 봤다. 칼.",
      "娜賢看了狀態欄。刀。",
      [{ source: "칼", translation: "菜刀", chunk: 0 }],
    );
    expect(found).toEqual([
      { source: "상태창", expected: "狀態視窗", kind: "glossary" },
      { source: "칼", expected: "菜刀", kind: "chapter-term" },
    ]);
  });

  it("一致性：詞表詞只出現在更長的詞裡面時不算", () => {
    const g: Glossary = { ...emptyGlossary(), terms: [{ source: "가나", translation: "甲乙", firstChapter: "c1" }] };
    const temp = [{ source: "가나 다라" }];
    expect(findInconsistencies(g, "가나 다라 떴다.", "丙丁出來了嗎？", [], temp)).toEqual([]);
    expect(findInconsistencies(g, "가나 다라. 가나가 왔다.", "丙丁。戊來了。", [], temp)).toEqual([
      { source: "가나", expected: "甲乙", kind: "glossary" },
    ]);
  });
});

describe("流程六：呼叫", () => {
  const input = { glossary, entries, pov: [], tempTerms, chapterTerms: [], previous: [] };

  it("段落不對齊時重問一次", async () => {
    const model = createFakeModel([
      JSON.stringify({ lines: [{ index: 4, text: "娜賢叫了大哥。" }], terms: [] }),
      JSON.stringify({
        lines: [
          { index: 4, text: "娜賢叫了大哥。" },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
        terms: [
          { source: "형", translation: "大哥" },
          { source: "칼", translation: "菜刀" },
        ],
      }),
    ]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, input);
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.lines.map((l) => l.index)).toEqual([4, 6]);
    expect(result?.chapterTerms).toEqual([
      { source: "형", translation: "大哥" },
      { source: "칼", translation: "菜刀" },
    ]);
    expect(result?.usage.inputTokens).toBe(2);
  });

  it("重問後還是不對齊就失敗", async () => {
    const model = createFakeModel([JSON.stringify({ lines: [], terms: [] })]);
    await expect(translateTextChunk({ model, systemPrompt: "S" }, input)).rejects.toThrow(MisalignedOutputError);
    expect(model.calls).toHaveLength(2);
  });

  it("只有 skip 的小塊不呼叫", async () => {
    const model = createFakeModel(["{}"]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, { ...input, entries: [{ index: 5, item: { skip: 1 } }] });
    expect(result).toBeUndefined();
    expect(model.calls).toHaveLength(0);
  });
});
