import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Stage } from "../../core/glossary";
import type { TraceEntry, TraceStore } from "../../ports/trace-store";
import { createFsTraceStore } from "./fs";

let root: string;
let store: TraceStore;

const entry = (n: number, stage: Stage = "extract-names"): TraceEntry => ({
  at: "2026-11-07T00:00:00.000Z",
  runId: `run${n}`,
  stage,
  profile: { id: "p" },
  request: { system: "S", messages: [{ role: "user", content: `第 ${n} 筆\n含換行與「引號」` }], output: "json" },
  response: { text: "ok", usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "stop", model: "m", latencyMs: 1 },
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "trace-store-"));
  store = createFsTraceStore(root);
  await mkdir(path.join(root, "novel-a"), { recursive: true });
  await writeFile(path.join(root, "novel-a", "novel.json"), JSON.stringify({ id: "novel-a", chapters: [{ id: "c1", file: "chapters/001.json" }] }));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("TraceStore (fs)", () => {
  it("沒有紀錄時回傳空陣列", async () => {
    await expect(store.read("novel-a", "c1", "extract-names")).resolves.toEqual([]);
  });

  it("依序附加，依時間順序讀回；內容（含換行）原樣保存", async () => {
    await store.append("novel-a", "c1", entry(1));
    await store.append("novel-a", "c1", entry(2));
    const read = await store.read("novel-a", "c1", "extract-names");
    expect(read).toEqual([entry(1), entry(2)]);
    expect(read[0]?.request.messages[0]?.content).toBe("第 1 筆\n含換行與「引號」");
  });

  it("一行一筆（jsonl），不覆蓋舊的；不同階段、不同章節各自獨立", async () => {
    await store.append("novel-a", "c1", entry(1));
    await store.append("novel-a", "c1", entry(2));
    await store.append("novel-a", "c1", entry(3, "translate-terms"));
    const text = await readFile(path.join(root, "novel-a", "traces", "c1", "extract-names.jsonl"), "utf8");
    expect(text.trim().split("\n")).toHaveLength(2);
    expect(await store.read("novel-a", "c1", "translate-terms")).toHaveLength(1);
    expect(await store.read("novel-a", "c2", "extract-names")).toEqual([]);
  });

  it("同時附加多筆不會互相蓋掉", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.append("novel-a", "c1", entry(i))));
    expect(await store.read("novel-a", "c1", "extract-names")).toHaveLength(20);
  });

  it("小說不存在 → not-found；id 或階段不合法 → unsafe-path", async () => {
    await expect(store.read("nope", "c1", "extract-names")).rejects.toMatchObject({ kind: "not-found" });
    await expect(store.append("nope", "c1", entry(1))).rejects.toMatchObject({ kind: "not-found" });
    await expect(store.read("../x", "c1", "extract-names")).rejects.toMatchObject({ kind: "unsafe-path" });
    await expect(store.read("novel-a", "../x", "extract-names")).rejects.toMatchObject({ kind: "unsafe-path" });
    await expect(store.read("novel-a", "c1", "nope" as never)).rejects.toMatchObject({ kind: "unsafe-path" });
  });

  it("紀錄檔被改壞時明確指出是第幾行", async () => {
    await store.append("novel-a", "c1", entry(1));
    await writeFile(path.join(root, "novel-a", "traces", "c1", "extract-names.jsonl"), `${JSON.stringify(entry(1))}\n{bad\n`);
    await expect(store.read("novel-a", "c1", "extract-names")).rejects.toThrow("第 2 行");
  });
});
