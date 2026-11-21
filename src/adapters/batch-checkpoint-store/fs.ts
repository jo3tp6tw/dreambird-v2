import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isSafeId } from "../../core/novel";
import type { BatchCheckpoint, BatchCheckpointStore } from "../../ports/batch-checkpoint-store";
import { NovelStoreError } from "../../ports/novel-store";

const MANIFEST_FILE = "novel.json";
const META_FILE = "meta.json";
const SAFE_KEY = /^[A-Za-z0-9_.-]+$/;

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

async function writeAtomic(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value)}\n`, "utf8");
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function readJson(file: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    // 寫到一半的檔案（理論上不會發生，因為是先寫暫存檔再改名）：當作沒有暫存
    return undefined;
  }
}

/** 檔案系統版：<rootDir>/<novelId>/batch-checkpoints/<stage>/{meta.json, <key>.json} */
export function createFsBatchCheckpointStore(rootDir: string): BatchCheckpointStore {
  const root = path.resolve(rootDir);

  async function locate(novelId: string, stage: string): Promise<string> {
    if (!isSafeId(novelId)) throw new NovelStoreError(`novelId 不合法: ${novelId}`, "unsafe-path");
    if (!SAFE_KEY.test(stage)) throw new NovelStoreError(`階段不合法: ${stage}`, "unsafe-path");
    const dir = path.join(root, novelId);
    try {
      await stat(path.join(dir, MANIFEST_FILE));
    } catch (error) {
      if (isNotFound(error)) throw new NovelStoreError(`找不到小說: ${novelId}`, "not-found", { cause: error });
      throw error;
    }
    return path.join(dir, "batch-checkpoints", stage);
  }

  const keyFile = (dir: string, key: string): string => {
    if (!SAFE_KEY.test(key)) throw new NovelStoreError(`暫存的 key 不合法: ${key}`, "unsafe-path");
    return path.join(dir, `${key}.json`);
  };

  return {
    async open(novelId, stage, fingerprint): Promise<BatchCheckpoint> {
      const dir = await locate(novelId, stage);
      const meta = (await readJson(path.join(dir, META_FILE))) as { fingerprint?: unknown } | undefined;
      if (meta?.fingerprint !== fingerprint) {
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        await writeAtomic(path.join(dir, META_FILE), { fingerprint });
      }
      return {
        async get(key) {
          const entry = (await readJson(keyFile(dir, key))) as { value?: unknown } | undefined;
          return entry === undefined ? undefined : entry.value;
        },
        async put(key, value) {
          await writeAtomic(keyFile(dir, key), { value });
        },
      };
    },

    async clear(novelId, stage) {
      const dir = await locate(novelId, stage);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
