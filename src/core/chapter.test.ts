import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { itemType, parseChapter } from "./chapter";

describe("parseChapter", () => {
  it("讀取範例章節檔", () => {
    const json = JSON.parse(
      readFileSync(new URL("../../examples/novels/novel-a/chapters/001.json", import.meta.url), "utf8"),
    );
    const items = parseChapter(json);

    expect(items.map(itemType)).toEqual([
      "title",
      "paragraph",
      "paragraph",
      "paragraph",
      "skip",
      "paragraph",
      "paragraph",
    ]);
  });

  it("skip 的內容不限", () => {
    expect(() =>
      parseChapter([{ skip: "***" }, { skip: null }, { skip: 123 }, { skip: { a: 1 } }]),
    ).not.toThrow();
  });

  it("title 和 paragraph 的內容必須是字串", () => {
    expect(() => parseChapter([{ title: 1 }])).toThrow();
    expect(() => parseChapter([{ paragraph: null }])).toThrow();
  });

  it("一個 object 只能有一個 key", () => {
    expect(() => parseChapter([{ title: "a", paragraph: "b" }])).toThrow();
    expect(() => parseChapter([{}])).toThrow();
  });

  it("未知的 key 就拒絕", () => {
    expect(() => parseChapter([{ sentence: "a" }])).toThrow();
  });

  it("不是陣列就拒絕", () => {
    expect(() => parseChapter({ paragraph: "a" })).toThrow();
  });
});
