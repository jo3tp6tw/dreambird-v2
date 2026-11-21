import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPrompt } from "./load";

let dir: string;

async function put(relative: string, content: string) {
  const file = path.join(dir, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, "utf8");
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "prompts-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadPrompt", () => {
  it("讀取 default.txt，去掉 BOM、前後空白並統一換行", async () => {
    await put("step/default.txt", "﻿  第一行\r\n第二行  \r\n\r\n");
    await expect(loadPrompt(dir, "step")).resolves.toBe("第一行\n第二行");
  });

  it("有對應 variant 就用 variant，沒有就退回 default", async () => {
    await put("step/default.txt", "預設");
    await put("step/claude.txt", "claude 版");
    await expect(loadPrompt(dir, "step", "claude")).resolves.toBe("claude 版");
    await expect(loadPrompt(dir, "step", "other")).resolves.toBe("預設");
  });

  it("default.txt 不存在或是空的就丟錯", async () => {
    await expect(loadPrompt(dir, "missing")).rejects.toThrow("找不到 prompt 檔");
    await put("empty/default.txt", "  \n");
    await expect(loadPrompt(dir, "empty")).rejects.toThrow("空的");
  });

  it("名稱不安全就拒絕", async () => {
    await expect(loadPrompt(dir, "../x")).rejects.toThrow("不合法");
    await expect(loadPrompt(dir, "step", "a/b")).rejects.toThrow("不合法");
  });

  it("專案內各流程的 prompt 都存在，且說明了各自的輸出欄位", async () => {
    const promptsDir = fileURLToPath(new URL("../../prompts", import.meta.url));
    const expected: Record<string, string[]> = {
      "extract-names": ["characters"],
      "extract-terms": ["terms"],
      "classify-characters": ["same", "ids"],
      "merge-characters": ["same", "genders", "ids"],
      "translate-names": ["translations", "source", "translation"],
      "translate-terms": ["translations", "source", "translation"],
      pov: ["pov", "start", "person"],
      "translate-text": ["lines", "index"],
      "check-consistency": ["issues", "current", "previous"],
      "revise-text": ["text"],
      "record-renderings": ["items", "renderings", "sense"],
      "decide-renderings": ["groups", "ids", "target"],
      "judge-rendering": ["change", "reason"],
    };
    for (const [step, words] of Object.entries(expected)) {
      const text = await loadPrompt(promptsDir, step);
      for (const word of words) expect(text, `${step} 應提到 ${word}`).toContain(word);
    }
  });
});
