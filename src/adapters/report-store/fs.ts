import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type AnyStage, isAnyStage } from "../../core/stages";
import { isSafeId } from "../../core/novel";
import { NovelStoreError } from "../../ports/novel-store";
import type { ReportStore, StageRecord } from "../../ports/report-store";

const MANIFEST_FILE = "novel.json";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 檔案系統版 ReportStore：<rootDir>/<novelId>/reports/<chapterId>/<stage>.json */
export function createFsReportStore(rootDir: string): ReportStore {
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
    return path.join(dir, "reports", chapterId, `${stage}.json`);
  }

  return {
    async get(novelId, chapterId, stage) {
      const file = await locate(novelId, chapterId, stage);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if (isNotFound(error)) return undefined;
        throw error;
      }
      try {
        return JSON.parse(text.replace(/^﻿/, "")) as StageRecord;
      } catch (error) {
        throw new NovelStoreError(`報告不是合法的 JSON: ${file}`, "invalid", { cause: error });
      }
    },

    async save(novelId, chapterId, record) {
      const file = await locate(novelId, chapterId, record.stage);
      await mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
  };
}
