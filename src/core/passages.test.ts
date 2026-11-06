import { describe, expect, it } from "vitest";
import { parseChapter } from "./chapter";
import { collectPassages } from "./passages";
import { itemsText, quoteIn, textLines } from "./text";

const ch1 = parseChapter([
  { title: "1화" },
  { paragraph: "나현이도 있고, 예린도 있다." },
  { skip: "***" },
  { paragraph: "아무 일도 없었다." },
  { paragraph: "다른 이야기." },
]);
const ch2 = parseChapter([
  { title: "2화" },
  { paragraph: "마지막으로 백나현. 이쪽은 1학년이었다." },
  { paragraph: "그녀는 나현이라고 불렸다." },
  { paragraph: "복도는 조용했다." },
]);

const targets = [
  { id: "p1", forms: ["나현이"] },
  { id: "p3", forms: ["백나현"] },
];

describe("text", () => {
  it("textLines 只取 title 與 paragraph，保留原 index", () => {
    expect(textLines(ch1).map((l) => l.index)).toEqual([0, 1, 3, 4]);
    expect(itemsText(ch1)).toBe("1화\n나현이도 있고, 예린도 있다.\n아무 일도 없었다.\n다른 이야기.");
  });

  it("quoteIn：空白差異與頭尾標點不算", () => {
    const text = "그녀는   나현이라고 불렸다.\n복도는 조용했다.";
    expect(quoteIn(text, "그녀는 나현이라고 불렸다.")).toBe(true);
    expect(quoteIn(text, "“그녀는 나현이라고 불렸다.”")).toBe(true);
    expect(quoteIn(text, "그녀는 나현이라고 불렸다...")).toBe(true);
    expect(quoteIn(text, "完全不存在的句子")).toBe(false);
    expect(quoteIn(text, "   ")).toBe(false);
  });
});

describe("collectPassages", () => {
  it("取出詞出現的位置，帶前後文，標明章節，依章節順序", () => {
    const passages = collectPassages(
      [
        { id: "1", items: ch1 },
        { id: "2", items: ch2 },
      ],
      targets,
    );
    expect(passages.map((p) => p.chapterId)).toEqual(["1", "2"]);
    expect(passages[0]?.text).toContain("나현이도 있고");
    expect(passages[0]?.text).toContain("1화"); // 前一行
    expect(passages[1]?.text).toContain("백나현");
    expect(passages[1]?.text).toContain("나현이라고");
  });

  it("兩個角色同時出現的位置優先", () => {
    const passages = collectPassages([{ id: "2", items: ch2 }], targets, {
      maxPassages: 1,
      maxPerTarget: 1,
      window: 1,
      maxChars: 500,
    });
    expect(passages).toHaveLength(1);
    expect(passages[0]?.text).toContain("백나현");
    expect(passages[0]?.text).toContain("나현이");
  });

  it("數量與長度有上限；重疊的位置不重複取", () => {
    const many = parseChapter(Array.from({ length: 30 }, (_, i) => ({ paragraph: `백나현 第${i}句` })));
    const passages = collectPassages([{ id: "1", items: many }], [{ id: "p3", forms: ["백나현"] }], {
      maxPassages: 3,
      maxPerTarget: 3,
      window: 1,
      maxChars: 20,
    });
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(passages.every((p) => Array.from(p.text).length <= 20)).toBe(true);
  });

  it("沒有出現就回傳空陣列；skip 的內容不會被取", () => {
    expect(collectPassages([{ id: "1", items: ch1 }], [{ id: "p9", forms: ["不存在"] }])).toEqual([]);
    expect(collectPassages([{ id: "1", items: ch1 }], [{ id: "p9", forms: ["***"] }])).toEqual([]);
  });
});
