import { describe, expect, it } from "vitest";
import { type Glossary, emptyGlossary } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import { MisalignedOutputError } from "./translate-text";
import { buildTranslateTitleMessage, selectParagraphs, translateTitles } from "./translate-title";

const glossary: Glossary = {
  ...emptyGlossary(),
  terms: [{ source: "가나", translation: "甲乙", firstChapter: "c1" }],
};

const input = {
  glossary,
  titles: [{ index: 0, text: "다라 마바" }],
  previousTitles: [{ index: 0, source: "이전 제목", translation: "前一章標題" }],
  paragraphs: [
    { index: 1, source: "상관없는 문장.", translation: "無關。" },
    { index: 2, source: "가나는 마바를 봤다.", translation: "甲乙看了丙。" },
    { index: 3, source: "그것이 다라 마바였다.", translation: "那就是丁丙。" },
  ],
  tempTerms: [],
  chapterTerms: [],
};

describe("流程七：輸入", () => {
  it("相關內文：包含整句標題的排第一，其次 BM25；不相關的不附", () => {
    expect(selectParagraphs(input).map((s) => [s.index, s.containsQuery])).toEqual([
      [3, true],
      [2, false],
    ]);
  });

  it("附前一章標題雙語、命中的詞、相關內文雙語、要翻譯的標題", () => {
    const message = buildTranslateTitleMessage(input, selectParagraphs(input));
    expect(message).toContain("【前一章的標題】\n原文：이전 제목\n譯文：前一章標題");
    expect(message).toContain("【詞表】\n術語：가나→甲乙"); // 命中範圍包含相關內文
    expect(message).toContain("（這段內文出現和標題相同的句子，標題的譯法要和這裡一致）\n原文：그것이 다라 마바였다.\n譯文：那就是丁丙。");
    expect(message).not.toContain("상관없는");
    expect(message).toContain("【要翻譯的標題】\n[0] 다라 마바");
  });

  it("沒有相關內文、沒有前一章時，那兩段不出現", () => {
    const message = buildTranslateTitleMessage({ ...input, previousTitles: [], paragraphs: [input.paragraphs[0] as (typeof input.paragraphs)[0]] }, []);
    expect(message).not.toContain("【前一章的標題】");
    expect(message).not.toContain("【相關內文");
  });
});

describe("流程七：呼叫", () => {
  it("對不上時重問一次；沒有標題不呼叫", async () => {
    const model = createFakeModel([JSON.stringify({ titles: [] }), JSON.stringify({ titles: [{ index: 0, text: " 丁丙 " }] })]);
    const result = await translateTitles({ model, systemPrompt: "S" }, input);
    expect(result?.lines).toEqual([{ index: 0, text: "丁丙" }]);
    expect(result?.retries).toBe(1);

    const bad = createFakeModel([JSON.stringify({ titles: [] })]);
    await expect(translateTitles({ model: bad, systemPrompt: "S" }, input)).rejects.toThrow(MisalignedOutputError);

    const none = createFakeModel(["{}"]);
    expect(await translateTitles({ model: none, systemPrompt: "S" }, { ...input, titles: [] })).toBeUndefined();
    expect(none.calls).toHaveLength(0);
  });
});
