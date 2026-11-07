import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import { type ChapterItem, type TranslationItem, parseChapter, parseTranslation } from "../../core/chapter";
import {
  isSafeId,
  locateChapter,
  type NovelManifest,
  parseManifest,
  translationFile,
} from "../../core/novel";
import { AlignmentError, assertAligned } from "../../core/translation";
import { type NovelStore, NovelStoreError } from "../../ports/novel-store";

const MANIFEST_FILE = "novel.json";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/** 把相對路徑（用 / 分隔）解析到 base 底下；結果若跑出 base 就拒絕。 */
function resolveInside(base: string, relative: string): string {
  const target = path.resolve(base, ...relative.split("/"));
  const rel = path.relative(base, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new NovelStoreError(`路徑超出小說資料夾: ${relative}`, "unsafe-path");
  }
  return target;
}

async function readJson(file: string, what: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) {
      throw new NovelStoreError(`找不到${what}: ${file}`, "not-found", { cause: error });
    }
    throw error;
  }

  try {
    return JSON.parse(text.replace(/^﻿/, "")); // 容許 Windows 編輯器加的 BOM
  } catch (error) {
    throw new NovelStoreError(`${what}不是合法的 JSON: ${file}`, "invalid", { cause: error });
  }
}

function parseWith<T>(what: string, where: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ZodError) {
      const detail = error.issues
        .map((issue) => `${issue.path.join(".") || "(根)"}: ${issue.message}`)
        .join("; ");
      throw new NovelStoreError(`${what}格式錯誤 (${where}): ${detail}`, "invalid", {
        cause: error,
      });
    }
    throw error;
  }
}

function checkAligned(source: ChapterItem[], translation: TranslationItem[], where: string): void {
  try {
    assertAligned(source, translation);
  } catch (error) {
    if (error instanceof AlignmentError) {
      throw new NovelStoreError(`譯文與原文不對齊 (${where}): ${error.message}`, "invalid", {
        cause: error,
      });
    }
    throw error;
  }
}

/** 檔案系統版 NovelStore。rootDir 底下每個子資料夾是一本小說。 */
export function createFsNovelStore(rootDir: string): NovelStore {
  const root = path.resolve(rootDir);

  function novelDir(novelId: string): string {
    if (!isSafeId(novelId)) {
      throw new NovelStoreError(`novelId 不合法: ${novelId}`, "unsafe-path");
    }
    return path.join(root, novelId);
  }

  async function loadManifest(novelId: string): Promise<{ dir: string; manifest: NovelManifest }> {
    const dir = novelDir(novelId);
    const file = path.join(dir, MANIFEST_FILE);
    const json = await readJson(file, "清單");
    const manifest = parseWith("清單", file, () => parseManifest(json));
    if (manifest.id !== novelId) {
      throw new NovelStoreError(
        `清單的 id (${manifest.id}) 與資料夾名稱 (${novelId}) 不同: ${file}`,
        "invalid",
      );
    }
    return { dir, manifest };
  }

  async function locate(novelId: string, chapterId: string) {
    if (!isSafeId(chapterId)) {
      throw new NovelStoreError(`chapterId 不合法: ${chapterId}`, "unsafe-path");
    }
    const { dir, manifest } = await loadManifest(novelId);
    const position = locateChapter(manifest, chapterId);
    if (!position) {
      throw new NovelStoreError(`清單中找不到章節: ${chapterId}`, "not-found");
    }
    return { dir, position };
  }

  async function readChapter(file: string, what: string): Promise<ChapterItem[]> {
    const json = await readJson(file, what);
    return parseWith(what, file, () => parseChapter(json));
  }

  return {
    async getManifest(novelId) {
      return (await loadManifest(novelId)).manifest;
    },

    async getSource(novelId, chapterId) {
      const { dir, position } = await locate(novelId, chapterId);
      return readChapter(resolveInside(dir, position.chapter.file), "原文章節檔");
    },

    async getTranslation(novelId, chapterId) {
      const { dir, position } = await locate(novelId, chapterId);
      const source = await readChapter(resolveInside(dir, position.chapter.file), "原文章節檔");
      const file = resolveInside(dir, translationFile(position.chapter.file));

      let translation: TranslationItem[];
      try {
        const json = await readJson(file, "譯文檔");
        translation = parseWith("譯文檔", file, () => parseTranslation(json));
      } catch (error) {
        if (error instanceof NovelStoreError && error.kind === "not-found") return undefined;
        throw error;
      }

      checkAligned(source, translation, file);
      return translation;
    },

    async saveTranslation(novelId, chapterId, items) {
      const { dir, position } = await locate(novelId, chapterId);
      const source = await readChapter(resolveInside(dir, position.chapter.file), "原文章節檔");
      const translation = parseWith("譯文", "待儲存的譯文", () => parseTranslation(items));
      checkAligned(source, translation, "待儲存的譯文");

      const target = resolveInside(dir, translationFile(position.chapter.file));
      await mkdir(path.dirname(target), { recursive: true });

      // 先寫暫存檔再改名覆蓋，避免寫到一半當掉留下殘缺的譯文檔
      const temp = `${target}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify(translation, null, 2)}\n`, "utf8");
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
  };
}
