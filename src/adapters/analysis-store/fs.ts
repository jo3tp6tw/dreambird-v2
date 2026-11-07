import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import { parseAnalysis } from "../../core/analysis";
import { isSafeId } from "../../core/novel";
import type { AnalysisStore } from "../../ports/analysis-store";
import { NovelStoreError } from "../../ports/novel-store";

const MANIFEST_FILE = "novel.json";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 檔案系統版 AnalysisStore：<rootDir>/<novelId>/analysis/<chapterId>.json */
export function createFsAnalysisStore(rootDir: string): AnalysisStore {
  const root = path.resolve(rootDir);

  async function locate(novelId: string, chapterId: string): Promise<string> {
    if (!isSafeId(novelId)) throw new NovelStoreError(`novelId 不合法: ${novelId}`, "unsafe-path");
    if (!isSafeId(chapterId)) throw new NovelStoreError(`chapterId 不合法: ${chapterId}`, "unsafe-path");
    const dir = path.join(root, novelId);
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      if (isNotFound(error)) throw new NovelStoreError(`找不到小說: ${novelId}`, "not-found", { cause: error });
      throw error;
    }
    return path.join(dir, "analysis", `${chapterId}.json`);
  }

  return {
    async get(novelId, chapterId) {
      const file = await locate(novelId, chapterId);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if (isNotFound(error)) return undefined;
        throw error;
      }
      let json: unknown;
      try {
        json = JSON.parse(text.replace(/^﻿/, ""));
      } catch (error) {
        throw new NovelStoreError(`分析檔不是合法的 JSON: ${file}`, "invalid", { cause: error });
      }
      let analysis: ReturnType<typeof parseAnalysis>;
      try {
        analysis = parseAnalysis(json);
      } catch (error) {
        if (error instanceof ZodError) {
          const detail = error.issues.map((i) => `${i.path.join(".") || "(根)"}: ${i.message}`).join("; ");
          throw new NovelStoreError(`分析檔格式錯誤 (${file}): ${detail}`, "invalid", { cause: error });
        }
        throw error;
      }
      if (analysis.chapterId !== chapterId) {
        throw new NovelStoreError(`分析檔的 chapterId（${analysis.chapterId}）與檔名不符: ${file}`, "invalid");
      }
      return analysis;
    },

    async save(novelId, analysis) {
      const file = await locate(novelId, analysis.chapterId);
      const checked = parseAnalysis(analysis);
      await mkdir(path.dirname(file), { recursive: true });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(checked, null, 2)}\n`, "utf8");
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },

    async remove(novelId, chapterId) {
      const file = await locate(novelId, chapterId);
      await rm(file, { force: true });
    },
  };
}
