import { describe, expect, it } from "vitest";
import type { ChapterItem } from "./chapter";
import { surroundingText } from "./text";

const items: ChapterItem[] = [
  { title: "1화" },
  { paragraph: "첫째 문단이다." },
  { skip: "" },
  { paragraph: "그는 세계의 진실을 깨달았다." },
  { skip: "" },
  { paragraph: "셋째 문단이다." },
];

describe("surroundingText", () => {
  it("依據所在那一段的前一段與後一段（skip 不算）", () => {
    expect(surroundingText(items, "그는 세계의 진실을 깨달았다.")).toEqual({
      before: "첫째 문단이다.",
      after: "셋째 문단이다.",
    });
  });

  it("在章節的頭尾時只有一邊", () => {
    expect(surroundingText(items, "첫째 문단이다.")).toEqual({ before: "1화", after: "그는 세계의 진실을 깨달았다." });
    expect(surroundingText(items, "셋째 문단이다.")).toEqual({ before: "그는 세계의 진실을 깨달았다." });
  });

  it("依據跨好幾行時用第一行找位置", () => {
    expect(surroundingText(items, "그는 세계의 진실을 깨달았다.\n셋째 문단이다.").before).toBe("첫째 문단이다.");
  });

  it("太長的前後文截短：前一段留尾巴、後一段留開頭", () => {
    const long: ChapterItem[] = [{ paragraph: `${"가".repeat(300)}끝` }, { paragraph: "중간 문단" }, { paragraph: `시작${"나".repeat(300)}` }];
    const result = surroundingText(long, "중간 문단", 50);
    expect(result.before).toBe(`…${"가".repeat(49)}끝`);
    expect(result.after).toBe(`시작${"나".repeat(48)}…`);
  });

  it("找不到那一段、或依據是空的就什麼都沒有", () => {
    expect(surroundingText(items, "없는 문장")).toEqual({});
    expect(surroundingText(items, "  ")).toEqual({});
  });
});
