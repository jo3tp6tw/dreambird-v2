// 手動檢查：用真的前文記憶服務，看某一章的每一段會查到前文的哪些詞、對照哪些段落。
// 不呼叫翻譯模型，只看「查前文」這一步。前文記憶服務要先啟動（sidecar/server.py）。
//
// 用法：npx tsx scripts/try-word-memory.ts <小說資料夾> <章節 id> [服務位址=http://127.0.0.1:3320]
//   小說資料夾：有 novel.json 的資料夾；有 glossary.json 的話，裡面的詞會被扣掉。
//   指定章節之前的章節全部當作前文，章節內則是「這一段之前」的段落。
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createHttpWordMemory } from "../src/adapters/word-memory/http";
import { parseChapter } from "../src/core/chapter";

const [novelDir, chapterId, url = "http://127.0.0.1:3320"] = process.argv.slice(2);
if (!novelDir || !chapterId) {
  console.error("用法：npx tsx scripts/try-word-memory.ts <小說資料夾> <章節 id> [服務位址]");
  process.exit(1);
}

const readJson = async (file: string) => JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, ""));
const novel = (await readJson(path.join(novelDir, "novel.json"))) as { id?: string; chapters: { id: string; file: string }[] };
const novelId = `try-${novel.id ?? path.basename(novelDir)}`;
// 只需要詞表裡的原文字串，所以不驗證格式（舊版的詞表也讀得進來）
const glossary = (await readJson(path.join(novelDir, "glossary.json")).catch(() => ({}))) as {
  terms?: { source: string }[];
  characters?: { forms?: { source: string }[] }[];
};
const excludeWords = [
  ...(glossary.terms ?? []).map((t) => t.source),
  ...(glossary.characters ?? []).flatMap((c) => (c.forms ?? []).map((f) => f.source)),
];

const target = novel.chapters.findIndex((c) => c.id === chapterId);
if (target < 0) throw new Error(`清單裡沒有章節 ${chapterId}`);

const memory = createHttpWordMemory({ baseUrl: url });
const texts = new Map<string, string>();
const paragraphsOf = async (index: number) => {
  const chapter = novel.chapters[index] as { id: string; file: string };
  const items = parseChapter(await readJson(path.join(novelDir, chapter.file)));
  return items.flatMap((item, i) => ("paragraph" in item ? [{ key: `${chapter.id}#${i}`, order: [index, i] as const, source: item.paragraph }] : []));
};

const started = Date.now();
let registered = 0;
for (let index = 0; index <= target; index++) {
  const paragraphs = await paragraphsOf(index);
  for (const p of paragraphs) texts.set(p.key, p.source);
  await memory.remember(novelId, paragraphs);
  registered += paragraphs.length;
}
console.log(`登記 ${registered} 段（第 1～${target + 1} 章），${((Date.now() - started) / 1000).toFixed(1)} 秒；扣掉的詞表詞 ${excludeWords.length} 個\n`);

const paragraphs = await paragraphsOf(target);
let withHits = 0;
let words = 0;
for (const p of paragraphs) {
  const [found = []] = await memory.lookup(novelId, { sources: [p.source], before: p.order, excludeWords, top: 3 });
  if (found.length === 0) continue;
  withHits++;
  words += found.length;
  console.log(`[${p.key}] ${p.source}`);
  for (const w of found) {
    console.log(`  ■ ${w.word}`);
    for (const hit of w.hits) console.log(`      ${hit.similarity.toFixed(3)} ${hit.key} ${texts.get(hit.key)?.slice(0, 60)}`);
  }
}
console.log(`\n${paragraphs.length} 段裡有 ${withHits} 段查到前文（要問 ${withHits} 次檢查），共 ${words} 個詞`);
