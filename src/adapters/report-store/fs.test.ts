import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReportStore, StageRecord } from "../../ports/report-store";
import { createFsReportStore } from "./fs";

let root: string;
let store: ReportStore;

const record = (report: unknown = { a: 1 }): StageRecord => ({
  stage: "extract-names",
  chapterId: "c1",
  completedAt: "2026-11-07T00:00:00.000Z",
  report,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "report-store-"));
  store = createFsReportStore(root);
  await mkdir(path.join(root, "novel-a"), { recursive: true });
  await writeFile(
    path.join(root, "novel-a", "novel.json"),
    JSON.stringify({ id: "novel-a", chapters: [{ id: "c1", file: "chapters/001.json" }] }),
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("ReportStore (fs)", () => {
  it("還沒有報告時回傳 undefined", async () => {
    await expect(store.get("novel-a", "c1", "extract-names")).resolves.toBeUndefined();
  });

  it("存了之後能讀回來，放在 reports/<章>/<階段>.json；同一章不同階段互不影響", async () => {
    await store.save("novel-a", "c1", record({ a: 1 }));
    await store.save("novel-a", "c1", { ...record({ b: 2 }), stage: "translate-terms" });
    expect(await store.get("novel-a", "c1", "extract-names")).toEqual(record({ a: 1 }));
    expect((await store.get("novel-a", "c1", "translate-terms"))?.report).toEqual({ b: 2 });
    expect((await readdir(path.join(root, "novel-a", "reports", "c1"))).sort()).toEqual(["extract-names.json", "translate-terms.json"]);
  });

  it("覆蓋舊報告，且不留下暫存檔", async () => {
    await store.save("novel-a", "c1", record({ a: 1 }));
    await store.save("novel-a", "c1", record({ a: 2 }));
    expect((await store.get("novel-a", "c1", "extract-names"))?.report).toEqual({ a: 2 });
    expect(await readdir(path.join(root, "novel-a", "reports", "c1"))).toEqual(["extract-names.json"]);
  });

  it("小說不存在 → not-found；id 或階段不合法 → unsafe-path", async () => {
    await expect(store.get("nope", "c1", "extract-names")).rejects.toMatchObject({ kind: "not-found" });
    await expect(store.get("../x", "c1", "extract-names")).rejects.toMatchObject({ kind: "unsafe-path" });
    await expect(store.get("novel-a", "../x", "extract-names")).rejects.toMatchObject({ kind: "unsafe-path" });
    await expect(store.get("novel-a", "c1", "nope" as never)).rejects.toMatchObject({ kind: "unsafe-path" });
  });

  it("報告被改壞時明確報錯", async () => {
    await store.save("novel-a", "c1", record());
    await writeFile(path.join(root, "novel-a", "reports", "c1", "extract-names.json"), "{bad");
    await expect(store.get("novel-a", "c1", "extract-names")).rejects.toMatchObject({ kind: "invalid" });
  });
});
