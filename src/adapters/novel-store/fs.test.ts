import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseChapter } from "../../core/chapter";
import type { NovelStore } from "../../ports/novel-store";
import { createFsNovelStore } from "./fs";

let root: string;
let store: NovelStore;

async function put(relative: string, data: unknown): Promise<void> {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, typeof data === "string" ? data : JSON.stringify(data), "utf8");
}

const source1 = [{ title: "第一話" }, { paragraph: "雨が降っていた。" }, { skip: "***" }];
const source2 = [{ title: "第二話" }, { paragraph: "二人は歩き出した。" }];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "novel-store-"));
  store = createFsNovelStore(root);

  await put("novel-a/novel.json", {
    id: "novel-a",
    chapters: [
      { id: "c1", file: "chapters/001.json" },
      { id: "c2", file: "chapters/002.json" },
    ],
  });
  await put("novel-a/chapters/001.json", source1);
  await put("novel-a/chapters/002.json", source2);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("讀取", () => {
  it("讀取清單與原文", async () => {
    const manifest = await store.getManifest("novel-a");
    expect(manifest.chapters.map((c) => c.id)).toEqual(["c1", "c2"]);

    const source = await store.getSource("novel-a", "c1");
    expect(source).toEqual(parseChapter(source1));
  });

  it("容許檔案開頭有 BOM", async () => {
    await put("novel-a/chapters/001.json", `﻿${JSON.stringify(source1)}`);
    await expect(store.getSource("novel-a", "c1")).resolves.toHaveLength(3);
  });

  it("還沒翻過時，譯文是 undefined", async () => {
    await expect(store.getTranslation("novel-a", "c1")).resolves.toBeUndefined();
  });
});

describe("找不到", () => {
  it("小說不存在", async () => {
    await expect(store.getManifest("nope")).rejects.toMatchObject({ kind: "not-found" });
  });

  it("章節不在清單裡", async () => {
    await expect(store.getSource("novel-a", "zzz")).rejects.toMatchObject({ kind: "not-found" });
  });

  it("清單有列但檔案不存在", async () => {
    await put("novel-a/novel.json", {
      id: "novel-a",
      chapters: [{ id: "c3", file: "chapters/003.json" }],
    });
    await expect(store.getSource("novel-a", "c3")).rejects.toMatchObject({ kind: "not-found" });
  });
});

describe("格式錯誤", () => {
  it("清單的 id 與資料夾名稱不同", async () => {
    await put("novel-b/novel.json", {
      id: "novel-a",
      chapters: [{ id: "c1", file: "chapters/001.json" }],
    });
    await expect(store.getManifest("novel-b")).rejects.toMatchObject({ kind: "invalid" });
  });

  it("不是合法的 JSON", async () => {
    await put("novel-a/chapters/001.json", "{not json");
    await expect(store.getSource("novel-a", "c1")).rejects.toMatchObject({ kind: "invalid" });
  });

  it("章節內容不符合格式", async () => {
    await put("novel-a/chapters/001.json", [{ sentence: "x" }]);
    await expect(store.getSource("novel-a", "c1")).rejects.toMatchObject({ kind: "invalid" });
  });

  it("清單裡的 file 不安全", async () => {
    await put("novel-a/novel.json", {
      id: "novel-a",
      chapters: [{ id: "c1", file: "../secret.json" }],
    });
    await expect(store.getManifest("novel-a")).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("路徑安全", () => {
  it("novelId 不合法", async () => {
    for (const id of ["../outside", "a/b", "", "..", "a\\b"]) {
      await expect(store.getManifest(id), id).rejects.toMatchObject({ kind: "unsafe-path" });
    }
  });

  it("chapterId 不合法", async () => {
    await expect(store.getSource("novel-a", "../x")).rejects.toMatchObject({
      kind: "unsafe-path",
    });
  });
});

describe("儲存譯文", () => {
  const translation1 = [{ title: "第一話" }, { paragraph: "下著雨。" }, { skip: "***" }];

  it("存了之後能讀回來，且不影響原文", async () => {
    await store.saveTranslation("novel-a", "c1", parseChapter(translation1));

    await expect(store.getTranslation("novel-a", "c1")).resolves.toEqual(
      parseChapter(translation1),
    );
    await expect(store.getSource("novel-a", "c1")).resolves.toEqual(parseChapter(source1));
  });

  it("譯文放在 translations/ 底下，與原文同檔名", async () => {
    await store.saveTranslation("novel-a", "c1", parseChapter(translation1));
    expect(await readdir(path.join(root, "novel-a", "translations"))).toEqual(["001.json"]);
  });

  it("可以重複儲存（覆蓋），且不留下暫存檔", async () => {
    await store.saveTranslation("novel-a", "c1", parseChapter(translation1));
    await store.saveTranslation(
      "novel-a",
      "c1",
      parseChapter([{ title: "第一話" }, { paragraph: "雨。" }, { skip: null }]),
    );

    expect(await readdir(path.join(root, "novel-a", "translations"))).toEqual(["001.json"]);
    const saved = await store.getTranslation("novel-a", "c1");
    expect(saved?.[1]).toEqual({ paragraph: "雨。" });
  });

  it("與原文不對齊就拒絕，且完全不寫入", async () => {
    const misaligned = parseChapter([{ title: "第一話" }, { paragraph: "下著雨。" }]);
    await expect(store.saveTranslation("novel-a", "c1", misaligned)).rejects.toMatchObject({
      kind: "invalid",
    });

    await expect(readdir(path.join(root, "novel-a", "translations"))).rejects.toThrow();
    await expect(store.getTranslation("novel-a", "c1")).resolves.toBeUndefined();
  });

  it("譯文檔被人工改壞時，讀取會明確報錯而不是靜默使用", async () => {
    await put("novel-a/translations/001.json", [{ title: "只有一句" }]);
    await expect(store.getTranslation("novel-a", "c1")).rejects.toMatchObject({
      kind: "invalid",
    });
  });
});

describe("範例資料夾", () => {
  it("examples/novels 的範例能被讀取", async () => {
    const examples = createFsNovelStore(
      fileURLToPath(new URL("../../../examples/novels", import.meta.url)),
    );

    const manifest = await examples.getManifest("novel-a");
    expect(manifest.chapters.map((c) => c.id)).toEqual(["c1", "c2"]);

    expect((await examples.getSource("novel-a", "c1"))[0]).toEqual({
      title: "第一話　雨の日の出会い",
    });
    await expect(examples.getTranslation("novel-a", "c1")).resolves.toHaveLength(7);
    await expect(examples.getTranslation("novel-a", "c2")).resolves.toBeUndefined();
  });
});
