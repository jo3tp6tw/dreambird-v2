import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import { emptyGlossary, parseGlossary } from "../../core/glossary";
import { isSafeId } from "../../core/novel";
import type { GlossaryStore } from "../../ports/glossary-store";
import { NovelStoreError } from "../../ports/novel-store";

const GLOSSARY_FILE = "glossary.json";
const MANIFEST_FILE = "novel.json";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 檔案系統版 GlossaryStore：<rootDir>/<novelId>/glossary.json */
export function createFsGlossaryStore(rootDir: string): GlossaryStore {
  const root = path.resolve(rootDir);

  async function locate(novelId: string): Promise<{ dir: string; file: string }> {
    if (!isSafeId(novelId)) {
      throw new NovelStoreError(`novelId 不合法: ${novelId}`, "unsafe-path");
    }
    const dir = path.join(root, novelId);
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      if (isNotFound(error)) throw new NovelStoreError(`找不到小說: ${novelId}`, "not-found", { cause: error });
      throw error;
    }
    return { dir, file: path.join(dir, GLOSSARY_FILE) };
  }

  return {
    async get(novelId) {
      const { file } = await locate(novelId);

      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if (isNotFound(error)) return emptyGlossary();
        throw error;
      }

      let json: unknown;
      try {
        json = JSON.parse(text.replace(/^﻿/, ""));
      } catch (error) {
        throw new NovelStoreError(`詞表不是合法的 JSON: ${file}`, "invalid", { cause: error });
      }

      try {
        return parseGlossary(json);
      } catch (error) {
        if (error instanceof ZodError) {
          const detail = error.issues
            .map((issue) => `${issue.path.join(".") || "(根)"}: ${issue.message}`)
            .join("; ");
          throw new NovelStoreError(`詞表格式錯誤 (${file}): ${detail}`, "invalid", { cause: error });
        }
        throw error;
      }
    },

    async save(novelId, glossary) {
      const { file } = await locate(novelId);
      const checked = parseGlossary(glossary);

      // 先寫暫存檔再改名覆蓋
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(checked, null, 2)}\n`, "utf8");
        await rename(temp, file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
  };
}
