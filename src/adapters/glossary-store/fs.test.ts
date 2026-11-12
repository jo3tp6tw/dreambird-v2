import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Glossary, addExtraction, emptyGlossary, markStage } from "../../core/glossary";
import type { GlossaryStore } from "../../ports/glossary-store";
import { createFsGlossaryStore } from "./fs";

let root: string;
let store: GlossaryStore;

const glossary: Glossary = markStage(
  addExtraction(emptyGlossary(), { terms: ["상태창"], characters: ["서하윤"] }, "1").glossary,
  "1",
  "extract-names",
);

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "glossary-store-"));
  store = createFsGlossaryStore(root);
  await mkdir(path.join(root, "novel-a"), { recursive: true });
  await writeFile(
    path.join(root, "novel-a", "novel.json"),
    JSON.stringify({ id: "novel-a", chapters: [{ id: "c1", file: "chapters/001.json" }] }),
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("GlossaryStore (fs)", () => {
  it("還沒有詞表時回傳空詞表", async () => {
    await expect(store.get("novel-a")).resolves.toEqual(emptyGlossary());
  });

  it("存了之後能讀回來，檔案放在小說資料夾裡", async () => {
    await store.save("novel-a", glossary);
    await expect(store.get("novel-a")).resolves.toEqual(glossary);
    expect(JSON.parse(await readFile(path.join(root, "novel-a", "glossary.json"), "utf8"))).toEqual(glossary);
  });

  it("可以覆蓋，且不留下暫存檔", async () => {
    await store.save("novel-a", glossary);
    await store.save("novel-a", emptyGlossary());
    expect((await readdir(path.join(root, "novel-a"))).sort()).toEqual(["glossary.json", "novel.json"]);
  });

  it("小說不存在 → not-found", async () => {
    await expect(store.get("nope")).rejects.toMatchObject({ kind: "not-found" });
    await expect(store.save("nope", glossary)).rejects.toMatchObject({ kind: "not-found" });
  });

  it("novelId 不合法 → unsafe-path", async () => {
    for (const id of ["../x", "a/b", "", ".."]) {
      await expect(store.get(id), id).rejects.toMatchObject({ kind: "unsafe-path" });
    }
  });

  it("檔案被人工改壞或是舊格式時明確報錯", async () => {
    const file = path.join(root, "novel-a", "glossary.json");
    await writeFile(file, "{not json");
    await expect(store.get("novel-a")).rejects.toMatchObject({ kind: "invalid" });

    await writeFile(file, JSON.stringify({ terms: [{ term: "舊格式" }], characters: [] }));
    await expect(store.get("novel-a")).rejects.toMatchObject({ kind: "invalid" });
  });

  it("容許 BOM", async () => {
    await writeFile(path.join(root, "novel-a", "glossary.json"), `﻿${JSON.stringify(glossary)}`);
    await expect(store.get("novel-a")).resolves.toEqual(glossary);
  });

  it("拒絕儲存格式錯誤的詞表", async () => {
    await expect(store.save("novel-a", { ...glossary, version: 1 } as never)).rejects.toThrow();
  });
});
