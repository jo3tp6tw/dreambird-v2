import { describe, expect, it } from "vitest";
import { bm25Scores, compact, relatedParagraphs, tokenize } from "./bm25";

describe("斷詞", () => {
  it("每個語節切成相鄰兩個字，不跨空白；一個字的語節整個當一個詞；標點當空白", () => {
    expect(tokenize("전학 온 첫날부터, 생각을!")).toEqual(["전학", "온", "첫날", "날부", "부터", "생각", "각을"]);
    expect(tokenize("“에휴.”")).toEqual(["에휴"]);
    expect(tokenize("")).toEqual([]);
  });

  it("compact 去掉空白與標點", () => {
    expect(compact("전학 첫날!")).toBe("전학첫날");
  });
});

describe("BM25", () => {
  const docs = ["전학 온 첫날부터 이런 생각을 하는 건", "교실에 나 혼자 남았다", "첫날 첫날 첫날", "아무 관계 없는 문장"];

  it("有共同的詞才有分數；少見的詞權重較高", () => {
    const scores = bm25Scores("전학 첫날", docs);
    expect(scores[1]).toBe(0);
    expect(scores[3]).toBe(0);
    expect(scores[0]).toBeGreaterThan(0);
    expect(scores[2]).toBeGreaterThan(0);
  });

  it("包含整句的段落排最前面（空格寫法不同也算），其餘依分數，沒分數的不收", () => {
    const result = relatedParagraphs("전학 첫날", ["첫날 첫날", "아무 관계 없음", "오늘은 전학첫날 이다", "전학 왔다"], 5);
    expect(result.map((r) => [r.position, r.containsQuery])).toEqual([
      [2, true],
      [0, false],
      [3, false],
    ]);
  });

  it("沒有相關段落時回傳空陣列；超過上限截斷", () => {
    expect(relatedParagraphs("1화", ["교실에 나 혼자"], 5)).toEqual([]);
    expect(relatedParagraphs("첫날", ["첫날", "첫날이", "첫날도"], 2)).toHaveLength(2);
  });
});
