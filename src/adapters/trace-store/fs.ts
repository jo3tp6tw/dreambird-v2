import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { type AnyStage, isAnyStage } from "../../core/stages";
import { isSafeId } from "../../core/novel";
import { NovelStoreError } from "../../ports/novel-store";
import type { TraceEntry, TraceStore } from "../../ports/trace-store";

const MANIFEST_FILE = "novel.json";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 檔案系統版 TraceStore：<rootDir>/<novelId>/traces/<chapterId>/<stage>.jsonl，一行一筆，只附加。 */
export function createFsTraceStore(rootDir: string): TraceStore {
  const root = path.resolve(rootDir);

  async function locate(novelId: string, chapterId: string, stage: AnyStage): Promise<string> {
    if (!isSafeId(novelId)) throw new NovelStoreError(`novelId 不合法: ${novelId}`, "unsafe-path");
    if (!isSafeId(chapterId)) throw new NovelStoreError(`chapterId 不合法: ${chapterId}`, "unsafe-path");
    if (!isAnyStage(stage)) throw new NovelStoreError(`階段不合法: ${stage}`, "unsafe-path");
    const dir = path.join(root, novelId);
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      if (isNotFound(error)) throw new NovelStoreError(`找不到小說: ${novelId}`, "not-found", { cause: error });
      throw error;
    }
    return path.join(dir, "traces", chapterId, `${stage}.jsonl`);
  }

  return {
    async append(novelId, chapterId, entry) {
      const file = await locate(novelId, chapterId, entry.stage);
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, `${JSON.stringify(entry)}\n`, "utf8");
    },

    async read(novelId, chapterId, stage) {
      const file = await locate(novelId, chapterId, stage);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if (isNotFound(error)) return [];
        throw error;
      }
      const entries: TraceEntry[] = [];
      for (const [i, line] of text.split("\n").entries()) {
        if (line.trim() === "") continue;
        try {
          entries.push(JSON.parse(line) as TraceEntry);
        } catch (error) {
          throw new NovelStoreError(`呼叫紀錄第 ${i + 1} 行不是合法的 JSON: ${file}`, "invalid", { cause: error });
        }
      }
      return entries;
    },
  };
}
