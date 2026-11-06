// 一次性轉換腳本，不屬於 API 本身（本專案不處理來源，只讀標準格式）。
// 把下載來的 { chapter_id, lines: [{ id, type: title|text|skip, text }] }
// 轉成標準格式：novel.json + chapters/NNN.json（每個 object 只有 title / paragraph / skip 其中一個 key）。
// 內容一字不改；原始檔案不動。
//
// 用法：node scripts/convert-novel-1.mjs [小說資料夾]   預設 examples/novels/novel-1

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const dir = path.resolve(process.argv[2] ?? "examples/novels/novel-1");
const novelId = path.basename(dir);

const rawFiles = readdirSync(dir)
  .filter((f) => /^\d+\.json$/.test(f))
  .sort((a, b) => parseInt(a) - parseInt(b));
if (rawFiles.length === 0) throw new Error(`找不到原始章節檔 (N.json): ${dir}`);

function convertLine(line, where) {
  if (typeof line.text !== "string") throw new Error(`${where}: text 不是字串`);
  switch (line.type) {
    case "title":
      return { title: line.text };
    case "text":
      return { paragraph: line.text };
    case "skip":
      return { skip: line.text };
    default:
      throw new Error(`${where}: 未知的 type "${line.type}"`);
  }
}

const chapters = [];
let total = 0;
const counts = { title: 0, paragraph: 0, skip: 0 };

for (const file of rawFiles) {
  const raw = JSON.parse(readFileSync(path.join(dir, file), "utf8").replace(/^﻿/, ""));
  const id = String(raw.chapter_id);
  if (id !== path.basename(file, ".json")) throw new Error(`${file}: chapter_id (${id}) 與檔名不同`);
  if (!Array.isArray(raw.lines)) throw new Error(`${file}: 沒有 lines`);

  const items = raw.lines.map((line) => convertLine(line, `${file} ${line.id}`));
  for (const item of items) counts[Object.keys(item)[0] === "title" ? "title" : Object.keys(item)[0] === "paragraph" ? "paragraph" : "skip"]++;
  total += items.length;

  const name = String(parseInt(id)).padStart(3, "0");
  const target = path.join(dir, "chapters", `${name}.json`);
  mkdirSync(path.dirname(target), { recursive: true });
  // 一個 object 一行，方便人工檢視與 diff
  writeFileSync(target, `[\n  ${items.map((i) => JSON.stringify(i)).join(",\n  ")}\n]\n`, "utf8");
  chapters.push({ id, file: `chapters/${name}.json` });
}

writeFileSync(path.join(dir, "novel.json"), `${JSON.stringify({ id: novelId, chapters }, null, 2)}\n`, "utf8");

console.log(`已轉換 ${chapters.length} 章，共 ${total} 個 object：`, counts);
