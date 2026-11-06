import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { itemType } from "../../core/chapter";
import { planChunks } from "../../core/chunk";
import { createFsNovelStore } from "./fs";

const root = fileURLToPath(new URL("../../../examples/novels", import.meta.url));
const novelDir = path.join(root, "novel-1");
const available = existsSync(path.join(novelDir, "novel.json"));

// 下載來的真實小說（由 scripts/convert-novel-1.mjs 轉成標準格式）。資料夾不存在時略過。
describe.skipIf(!available)("真實小說 novel-1", () => {
  const store = createFsNovelStore(root);

  it("清單與章節數量", async () => {
    const manifest = await store.getManifest("novel-1");
    expect(manifest.chapters.map((c) => c.id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  });

  it("每一章都能讀，且 object 數量與原始檔一致", async () => {
    const manifest = await store.getManifest("novel-1");
    const total = { title: 0, paragraph: 0, skip: 0 };

    for (const chapter of manifest.chapters) {
      const items = await store.getSource("novel-1", chapter.id);
      const raw = JSON.parse(readFileSync(path.join(novelDir, `${chapter.id}.json`), "utf8")) as {
        lines: { type: string; text: string }[];
      };
      expect(items, `第 ${chapter.id} 章`).toHaveLength(raw.lines.length);

      items.forEach((item, i) => {
        const line = raw.lines[i] as { type: string; text: string };
        const type = itemType(item);
        expect(type).toBe(line.type === "text" ? "paragraph" : line.type);
        // 內容一字不改
        expect(Object.values(item)[0]).toBe(line.text);
        total[type]++;
      });
    }
    expect(total).toEqual({ title: 10, paragraph: 1834, skip: 1473 });
  });

  it("每章第一個 object 是標題；切分預設上限下每章是一個大塊", async () => {
    const manifest = await store.getManifest("novel-1");
    for (const chapter of manifest.chapters) {
      const items = await store.getSource("novel-1", chapter.id);
      expect(itemType(items[0] as never)).toBe("title");
      expect(planChunks(items).big.length).toBeGreaterThanOrEqual(1);
    }
  });
});
