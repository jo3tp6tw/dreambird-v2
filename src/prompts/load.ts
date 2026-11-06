import { readFile } from "node:fs/promises";
import path from "node:path";
import { isSafeId } from "../core/novel";

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function tryRead(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/**
 * 讀取某個步驟的 prompt 檔（文檔 03 §6）：
 * 先找 `<promptsDir>/<step>/<variant>.txt`，沒有就用 `default.txt`。
 * default.txt 不存在或內容為空時丟錯，讓問題在啟動階段就浮現。
 */
export async function loadPrompt(promptsDir: string, step: string, variant = "default"): Promise<string> {
  for (const [label, value] of [["step", step], ["variant", variant]] as const) {
    if (!isSafeId(value)) throw new Error(`prompt 的 ${label} 名稱不合法: ${value}`);
  }

  const dir = path.join(promptsDir, step);
  const candidates = variant === "default" ? ["default"] : [variant, "default"];

  for (const name of candidates) {
    const file = path.join(dir, `${name}.txt`);
    const raw = await tryRead(file);
    if (raw === undefined) continue;

    const text = raw.replace(/^﻿/, "").replace(/\r\n/g, "\n").trim();
    if (text === "") throw new Error(`prompt 檔是空的: ${file}`);
    return text;
  }
  throw new Error(`找不到 prompt 檔: ${path.join(dir, "default.txt")}`);
}
