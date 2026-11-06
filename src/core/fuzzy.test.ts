import { describe, expect, it } from "vitest";
import { longestCommonSubstring, normalizeForm, similar } from "./fuzzy";

describe("normalizeForm", () => {
  it("去掉結尾的語尾，但兩個字的名字不削", () => {
    expect(normalizeForm("나현이")).toBe("나현");
    expect(normalizeForm("하윤아")).toBe("하윤");
    expect(normalizeForm("다이")).toBe("다이");
    expect(normalizeForm("백나현")).toBe("백나현");
  });

  it("去掉空白", () => {
    expect(normalizeForm(" 연애  갤러리 ")).toBe("연애갤러리");
  });
});

describe("longestCommonSubstring", () => {
  it("以字元計", () => {
    expect(longestCommonSubstring("백나현", "나현")).toBe(2);
    expect(longestCommonSubstring("백나현", "정현민")).toBe(1);
    expect(longestCommonSubstring("abc", "")).toBe(0);
    expect(longestCommonSubstring("해성고등학교", "해성고")).toBe(3);
  });
});

describe("similar", () => {
  it("名字與全名、簡稱、帶語尾的寫法", () => {
    expect(similar("나현이", "백나현")).toBe(true);
    expect(similar("정훈이", "안정훈")).toBe(true);
    expect(similar("세희", "한세희")).toBe(true);
    expect(similar("남규", "김남규")).toBe(true);
  });

  it("術語的簡稱與全稱", () => {
    expect(similar("해성고", "해성고등학교")).toBe(true);
    expect(similar("갤러리", "연애 갤러리")).toBe(true);
  });

  it("只有一個共同字、或完全沒有，不算像", () => {
    expect(similar("백나현", "정현민")).toBe(false);
    expect(similar("문의준", "서하준")).toBe(false);
    expect(similar("상태창", "심연")).toBe(false);
    expect(similar("", "나현")).toBe(false);
  });

  it("門檻可調", () => {
    expect(similar("문의준", "서하준", { vocativeSuffixes: [], minShared: 1 })).toBe(true);
  });
});
