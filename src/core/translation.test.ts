import { describe, expect, it } from "vitest";
import { type ChapterItem, parseChapter } from "./chapter";
import { AlignmentError, assertAligned } from "./translation";

const source = parseChapter([
  { title: "第一話" },
  { paragraph: "朝から雨が降っていた。" },
  { skip: "***" },
  { paragraph: "彼女は傘を持たずに立っていた。" },
]);

describe("assertAligned", () => {
  it("長度與每個位置的類型都相同時通過", () => {
    const translation = parseChapter([
      { title: "第一話" },
      { paragraph: "早上就在下雨。" },
      { skip: "***" },
      { paragraph: "她沒帶傘站在那裡。" },
    ]);
    expect(() => assertAligned(source, translation)).not.toThrow();
  });

  it("skip 的內容不檢查，只看類型", () => {
    const translation = parseChapter([
      { title: "x" },
      { paragraph: "x" },
      { skip: null },
      { paragraph: "x" },
    ]);
    expect(() => assertAligned(source, translation)).not.toThrow();
  });

  it("長度不同就丟錯", () => {
    const translation: ChapterItem[] = source.slice(0, 3);
    expect(() => assertAligned(source, translation)).toThrow(AlignmentError);
    expect(() => assertAligned(source, translation)).toThrow(/長度/);
  });

  it("類型不同時指出是第幾個", () => {
    const translation = parseChapter([
      { title: "x" },
      { paragraph: "x" },
      { paragraph: "x" }, // 原文這裡是 skip
      { paragraph: "x" },
    ]);

    try {
      assertAligned(source, translation);
      expect.unreachable("應該要丟錯");
    } catch (error) {
      expect(error).toBeInstanceOf(AlignmentError);
      expect((error as AlignmentError).index).toBe(2);
      expect((error as AlignmentError).message).toContain("第 2 個");
    }
  });

  it("兩邊都是空的也算對齊", () => {
    expect(() => assertAligned([], [])).not.toThrow();
  });
});
