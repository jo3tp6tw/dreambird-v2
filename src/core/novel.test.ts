import { describe, expect, it } from "vitest";
import {
  isSafeId,
  isSafeRelativeFile,
  locateChapter,
  parseManifest,
  translationFile,
} from "./novel";

const valid = {
  id: "novel-a",
  chapters: [
    { id: "c1", file: "chapters/001.json" },
    { id: "c2", file: "chapters/002.json" },
    { id: "c3", file: "chapters/003.json" },
  ],
};

describe("isSafeId", () => {
  it("接受英數字與 . _ -", () => {
    for (const id of ["a", "novel-a", "c1", "v1.2_final", "A9"]) {
      expect(isSafeId(id)).toBe(true);
    }
  });

  it("拒絕空字串、路徑符號、以符號開頭、含空白", () => {
    for (const id of ["", "..", ".", ".hidden", "-x", "a/b", "a\\b", "../x", "a b"]) {
      expect(isSafeId(id)).toBe(false);
    }
  });
});

describe("isSafeRelativeFile", () => {
  it("接受正常的相對路徑", () => {
    expect(isSafeRelativeFile("chapters/001.json")).toBe(true);
    expect(isSafeRelativeFile("001.json")).toBe(true);
  });

  it("拒絕不安全或不合規的路徑", () => {
    for (const file of [
      "/etc/x.json",
      "C:/x.json",
      "../x.json",
      "chapters/../x.json",
      "chapters\\001.json",
      "chapters/001.txt",
      "chapters//001.json",
      "./chapters/001.json",
      "",
    ]) {
      expect(isSafeRelativeFile(file), file).toBe(false);
    }
  });
});

describe("parseManifest", () => {
  it("接受合法清單", () => {
    expect(parseManifest(valid).chapters).toHaveLength(3);
  });

  it("至少要有一個章節", () => {
    expect(() => parseManifest({ id: "n", chapters: [] })).toThrow();
  });

  it("章節 id 不得重複", () => {
    expect(() =>
      parseManifest({
        id: "n",
        chapters: [
          { id: "c1", file: "chapters/001.json" },
          { id: "c1", file: "chapters/002.json" },
        ],
      }),
    ).toThrow(/重複/);
  });

  it("檔名不得重複（即使在不同資料夾）", () => {
    expect(() =>
      parseManifest({
        id: "n",
        chapters: [
          { id: "c1", file: "a/001.json" },
          { id: "c2", file: "b/001.json" },
        ],
      }),
    ).toThrow(/檔名重複/);
  });

  it("拒絕不安全的 file 與 id", () => {
    expect(() =>
      parseManifest({ id: "n", chapters: [{ id: "c1", file: "../x.json" }] }),
    ).toThrow();
    expect(() =>
      parseManifest({ id: "../n", chapters: [{ id: "c1", file: "a.json" }] }),
    ).toThrow();
    expect(() =>
      parseManifest({ id: "n", chapters: [{ id: "a/b", file: "a.json" }] }),
    ).toThrow();
  });
});

describe("locateChapter", () => {
  const manifest = parseManifest(valid);

  it("第一章只有下一章", () => {
    const pos = locateChapter(manifest, "c1");
    expect(pos?.index).toBe(0);
    expect(pos?.previous).toBeUndefined();
    expect(pos?.next?.id).toBe("c2");
  });

  it("中間的章節有前後章", () => {
    const pos = locateChapter(manifest, "c2");
    expect(pos?.previous?.id).toBe("c1");
    expect(pos?.next?.id).toBe("c3");
  });

  it("最後一章只有前一章", () => {
    const pos = locateChapter(manifest, "c3");
    expect(pos?.previous?.id).toBe("c2");
    expect(pos?.next).toBeUndefined();
  });

  it("找不到回傳 undefined", () => {
    expect(locateChapter(manifest, "zzz")).toBeUndefined();
  });

  it("順序以清單為準，不看檔名", () => {
    const reordered = parseManifest({
      id: "n",
      chapters: [
        { id: "b", file: "chapters/002.json" },
        { id: "a", file: "chapters/001.json" },
      ],
    });
    expect(locateChapter(reordered, "b")?.next?.id).toBe("a");
  });
});

describe("translationFile", () => {
  it("對應到 translations/<檔名>", () => {
    expect(translationFile("chapters/001.json")).toBe("translations/001.json");
    expect(translationFile("001.json")).toBe("translations/001.json");
    expect(translationFile("a/b/007.json")).toBe("translations/007.json");
  });
});
