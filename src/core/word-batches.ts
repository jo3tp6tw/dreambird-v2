import { DEFAULT_FUZZY, normalizeForm, similar } from "./fuzzy";
import type { Word } from "./glossary";
import type { PassageSource } from "./passages";
import { textLines } from "./text";

// 多章模式的譯名（文檔 03 §8.6）：不照小塊順序翻，而是把要一致的詞分成群、把出現位置相近的詞打包成一批，
// 每批附上這些詞在作品各處出現的段落，各批同時翻。這裡都是純函式（不呼叫模型）。

// ---------- 段落索引 ----------

export interface Paragraph {
  chapterId: string;
  /** 在整個範圍裡的章節順序 */
  chapterOrder: number;
  /** 這一行在這一章裡的 item 索引（提取時引用的行號用的就是它） */
  line: number;
  text: string;
}

/** 把各章的標題與段落依序排成一條（全域索引）。 */
export function paragraphIndex(chapters: readonly PassageSource[]): Paragraph[] {
  return chapters.flatMap((chapter, chapterOrder) =>
    textLines(chapter.items).map((line) => ({ chapterId: chapter.id, chapterOrder, line: line.index, text: line.text })),
  );
}

/** 每個詞出現在哪些段落（全域索引，由小到大）。 */
export function occurrenceMap(paragraphs: readonly Paragraph[], words: readonly Word[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const w of words) {
    const hits: number[] = [];
    paragraphs.forEach((p, i) => {
      if (p.text.includes(w.source)) hits.push(i);
    });
    map.set(w.source, hits);
  }
  return map;
}

// ---------- 分群：要一致的詞放在一起 ----------

function unionFind<T>(items: readonly T[], linked: (a: T, b: T) => boolean): T[][] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i] as number)));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (linked(items[i] as T, items[j] as T)) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, T[]>();
  items.forEach((item, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), item]));
  return [...groups.values()];
}

/** 一個詞完整出現在另一個詞裡（去掉空白、語尾後比較）；寫法相同也算。 */
export function containsWord(outer: string, inner: string): boolean {
  const o = normalizeForm(outer);
  const i = normalizeForm(inner);
  return o !== "" && i !== "" && o.includes(i);
}

/**
 * 人名：有連續兩個以上相同的字才歸在一起（例如 보리／보리요、박상준／박상진），不管是不是同一個角色。
 * 同角色但字面無關的稱號、暱稱（例如 박치기공룡）各自成群：它們不需要跟名字一致。
 */
export function nameGroups(words: readonly Word[]): Word[][] {
  return unionFind(words, (a, b) => similar(a.source, b.source, DEFAULT_FUZZY));
}

/**
 * 術語：只有包含關係才歸在一起（例如 각성자／각성자 자격증）。
 * 只是有兩個共同字的不歸在一起：術語多是長的複合詞，用共同字會把不相干的詞串成一大群。
 */
export function termGroups(words: readonly Word[]): Word[][] {
  return unionFind(words, (a, b) => containsWord(a.source, b.source) || containsWord(b.source, a.source));
}

/**
 * 太大的群分輪翻：一個詞要等它包含的同群詞（錨點）都翻完才翻，翻的時候附上錨點的譯名。
 * 回傳每一輪要翻的詞（第 0 輪是不包含其他同群詞的錨點）。
 */
export function containmentRounds(group: readonly Word[]): Word[][] {
  const inside = new Map(
    group.map((w) => [
      w.source,
      group.filter((o) => o.source !== w.source && containsWord(w.source, o.source) && !containsWord(o.source, w.source)),
    ]),
  );
  const round = new Map<string, number>();
  const level = (w: Word, seen: Set<string>): number => {
    const known = round.get(w.source);
    if (known !== undefined) return known;
    if (seen.has(w.source)) return 0;
    seen.add(w.source);
    const parts = inside.get(w.source) ?? [];
    const value = parts.length === 0 ? 0 : 1 + Math.max(...parts.map((p) => level(p, seen)));
    round.set(w.source, value);
    return value;
  };
  for (const w of group) level(w, new Set());
  const rounds: Word[][] = [];
  for (const w of group) {
    const r = round.get(w.source) ?? 0;
    (rounds[r] ??= []).push(w);
  }
  return rounds.filter((r) => r !== undefined);
}

// ---------- 打包：出現位置相近的放在同一批 ----------

export interface PackOptions {
  /** 一批最多幾個詞 */
  maxWords: number;
  /** 前後幾段之內出現，算是「靠近」 */
  window: number;
}

export const DEFAULT_PACK_OPTIONS: PackOptions = { maxWords: 6, window: 2 };

/** a 的出現位置裡，有幾個在 b 的某個出現位置前後 window 段之內（兩邊都是排好序的）。 */
function nearCount(a: readonly number[], b: readonly number[], window: number): number {
  let count = 0;
  let j = 0;
  for (const x of a) {
    while (j < b.length && (b[j] as number) < x - window) j++;
    if (j < b.length && (b[j] as number) <= x + window) count++;
  }
  return count;
}

/** 兩個詞有多靠近：靠近的次數除以兩邊出現次數的幾何平均（常出現的詞不會跟誰都很近）。 */
function affinity(a: readonly number[], b: readonly number[], window: number): number {
  if (a.length === 0 || b.length === 0) return 0;
  const near = Math.min(nearCount(a, b, window), nearCount(b, a, window));
  return near / Math.sqrt(a.length * b.length);
}

const firstAt = (occ: ReadonlyMap<string, number[]>, words: readonly Word[]): number =>
  Math.min(...words.map((w) => occ.get(w.source)?.[0] ?? Number.POSITIVE_INFINITY));

/**
 * 把單位（不拆開的群，或單獨的詞）打包成批，每批最多 maxWords 個詞：
 * 1. 有大小上限的凝聚式分群：每次把「平均靠近程度最高、合起來不超過上限」的兩批合在一起，直到沒有靠近的可以合；
 * 2. 剩下的小批照第一次出現的位置依序補滿。
 * 每個單位的詞數不能超過 maxWords（太大的群要先用 containmentRounds 拆開）。
 */
export function packBatches(
  units: readonly Word[][],
  occ: ReadonlyMap<string, number[]>,
  options: PackOptions = DEFAULT_PACK_OPTIONS,
): Word[][] {
  for (const unit of units) {
    if (unit.length > options.maxWords) throw new Error(`單位超過一批的上限（${unit.length} > ${options.maxWords}）`);
  }
  const words = units.flat();
  const index = new Map(words.map((w, i) => [w.source, i]));
  const pair = words.map((a) =>
    words.map((b) => (a === b ? 0 : affinity(occ.get(a.source) ?? [], occ.get(b.source) ?? [], options.window))),
  );

  const ordered = [...units].sort((a, b) => firstAt(occ, a) - firstAt(occ, b));
  const clusters: (Word[] | undefined)[] = ordered.map((u) => [...u]);
  // sum[i][j]：兩批之間每一對詞的靠近程度加總
  const sum = clusters.map((a) =>
    clusters.map((b) => {
      let s = 0;
      for (const x of a ?? []) for (const y of b ?? []) s += pair[index.get(x.source) as number]?.[index.get(y.source) as number] ?? 0;
      return s;
    }),
  );

  for (;;) {
    let best: { i: number; j: number; score: number } | undefined;
    for (let i = 0; i < clusters.length; i++) {
      const a = clusters[i];
      if (!a) continue;
      for (let j = i + 1; j < clusters.length; j++) {
        const b = clusters[j];
        if (!b || a.length + b.length > options.maxWords) continue;
        const score = (sum[i]?.[j] ?? 0) / (a.length * b.length);
        if (score > 0 && (!best || score > best.score)) best = { i, j, score };
      }
    }
    if (!best) break;
    const { i, j } = best;
    clusters[i] = [...(clusters[i] as Word[]), ...(clusters[j] as Word[])];
    clusters[j] = undefined;
    for (let k = 0; k < clusters.length; k++) {
      const merged = (sum[i]?.[k] ?? 0) + (sum[j]?.[k] ?? 0);
      (sum[i] as number[])[k] = merged;
      (sum[k] as number[])[i] = merged;
    }
  }

  // 剩下的照第一次出現的位置依序補滿（一批放不下就開新的一批）
  const remaining = clusters.filter((c): c is Word[] => c !== undefined).sort((a, b) => firstAt(occ, a) - firstAt(occ, b));
  const batches: Word[][] = [];
  for (const cluster of remaining) {
    const last = batches[batches.length - 1];
    if (last && last.length + cluster.length <= options.maxWords && cluster.length < options.maxWords) last.push(...cluster);
    else batches.push([...cluster]);
  }
  return batches.map((b) => [...b].sort((x, y) => firstAt(occ, [x]) - firstAt(occ, [y])));
}

// ---------- 每批的參考段落 ----------

export interface BatchPassageOptions {
  /** 每個詞最多拿幾處 */
  perWord: number;
  /** 每處大約多少字：往前後同一章的相鄰行擴展到這個長度；單行就超過時以詞為中心截斷 */
  maxChars: number;
  /** 往前後最多擴展幾行 */
  maxLines: number;
  /** 提取時引用過的詞：最多拿幾處引用（沒有引用的詞照 perWord） */
  citedPerWord: number;
  /** 引用的那一行，往前後各帶幾行（固定帶，不受 maxChars 限制；單行太長仍會截斷） */
  citedContext: number;
}

export const DEFAULT_BATCH_PASSAGE_OPTIONS: BatchPassageOptions = {
  perWord: 4,
  maxChars: 400,
  maxLines: 3,
  citedPerWord: 3,
  citedContext: 2,
};

export interface BatchPassage {
  /** 涵蓋的段落（全域索引，含頭尾） */
  from: number;
  to: number;
  chapterId: string;
  text: string;
}

function clip(text: string, needles: readonly string[], maxChars: number): string {
  if (text.length <= maxChars) return text;
  const at = Math.min(...needles.map((n) => text.indexOf(n)).filter((i) => i >= 0));
  const start = Math.max(0, Math.min(text.length - maxChars, (Number.isFinite(at) ? at : 0) - Math.floor(maxChars / 3)));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + maxChars)}${start + maxChars < text.length ? "…" : ""}`;
}

/** 這個詞提取時引用的行，換成全域段落索引（由小到大、去重；對不到的略過）。 */
function citedParagraphs(word: Word, paragraphs: readonly Paragraph[]): number[] {
  if (!word.refs || word.refs.length === 0) return [];
  const where = new Map(paragraphs.map((p, i) => [`${p.chapterId}\u0000${p.line}`, i]));
  const found = word.refs.flatMap((r) => {
    const i = where.get(`${r.chapter}\u0000${r.line}`);
    return i === undefined ? [] : [i];
  });
  return [...new Set(found)].sort((a, b) => a - b);
}

/**
 * 一批的參考段落：
 * 0. 提取時引用過出處的詞，先拿它自己的引用：最多 citedPerWord 處（先取最早的，接著挑離已選最遠的），
 *    每處往前後各帶 citedContext 行。引用的段落不會替別的詞記數（避免「是別的詞的一部分」的段落佔掉名額）；
 * 1. 再放同一批好幾個詞一起出現的段落（一段同時是好幾個詞的參考）；
 * 2. 再補每個詞自己的：第一次出現的段落，接著挑離已選段落最遠的（分散在作品不同地方、看得到不同用法）。
 *    有引用的詞補到 citedPerWord 處為止，沒有引用的詞補到 perWord 處。
 * 重複的段落只放一次；結果依出現順序排列。
 */
export function batchPassages(
  batch: readonly Word[],
  occ: ReadonlyMap<string, number[]>,
  paragraphs: readonly Paragraph[],
  overrides: Partial<BatchPassageOptions> = {},
): BatchPassage[] {
  const options: BatchPassageOptions = { ...DEFAULT_BATCH_PASSAGE_OPTIONS, ...overrides };
  const chosen = new Set<number>();
  const cited = new Set<number>();
  const taken = new Map(batch.map((w) => [w.source, 0]));
  const citedCount = new Map<string, number>();
  // 有引用（而且對得到文字）的詞補到 citedPerWord 處為止，其他詞補到 perWord 處
  const target = (w: Word) => ((citedCount.get(w.source) ?? 0) > 0 ? Math.min(options.citedPerWord, options.perWord) : options.perWord);

  // 0. 引用的出處
  for (const w of batch) {
    const mine = citedParagraphs(w, paragraphs);
    const picked: number[] = [];
    while (picked.length < options.citedPerWord && picked.length < mine.length) {
      const candidates = mine.filter((i) => !picked.includes(i));
      const pick =
        picked.length === 0
          ? (candidates[0] as number)
          : candidates.reduce((best, i) => {
              const d = Math.min(...picked.map((m) => Math.abs(m - i)));
              const bd = Math.min(...picked.map((m) => Math.abs(m - best)));
              return d > bd ? i : best;
            });
      picked.push(pick);
    }
    for (const i of picked) {
      chosen.add(i);
      cited.add(i);
    }
    taken.set(w.source, picked.length);
    citedCount.set(w.source, picked.length);
  }

  const credit = (i: number) => {
    for (const w of batch) {
      if ((occ.get(w.source) ?? []).includes(i)) taken.set(w.source, (taken.get(w.source) ?? 0) + 1);
    }
  };

  // 1. 好幾個詞一起出現的段落
  const shared = new Map<number, number>();
  for (const w of batch) for (const i of occ.get(w.source) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
  const together = [...shared.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  for (const [i] of together) {
    const words = batch.filter((w) => (occ.get(w.source) ?? []).includes(i));
    if (words.every((w) => (taken.get(w.source) ?? 0) >= target(w))) continue;
    chosen.add(i);
    credit(i);
  }

  // 2. 每個詞自己的：第一次出現，接著離已選段落最遠的
  for (const w of batch) {
    const hits = occ.get(w.source) ?? [];
    while ((taken.get(w.source) ?? 0) < target(w)) {
      const candidates = hits.filter((i) => !chosen.has(i));
      if (candidates.length === 0) break;
      const mine = hits.filter((i) => chosen.has(i));
      const pick =
        mine.length === 0
          ? (candidates[0] as number)
          : candidates.reduce((best, i) => {
              const d = Math.min(...mine.map((m) => Math.abs(m - i)));
              const bd = Math.min(...mine.map((m) => Math.abs(m - best)));
              return d > bd ? i : best;
            });
      chosen.add(pick);
      credit(pick);
    }
  }

  // 每處往前後擴展同一章的相鄰行（網路小說一段常常只有一行，單行看不出前後文），重疊或相連的合併
  const ranges = [...chosen]
    .sort((a, b) => a - b)
    .map((i) => {
      const chapter = (paragraphs[i] as Paragraph).chapterOrder;
      const same = (k: number) => k >= 0 && k < paragraphs.length && paragraphs[k]?.chapterOrder === chapter;
      let from = i;
      let to = i;
      let length = (paragraphs[i] as Paragraph).text.length;
      if (cited.has(i)) {
        // 引用的行：固定往前後各帶 citedContext 行（同一章內）
        for (let step = 1; step <= options.citedContext; step++) {
          if (same(i - step)) from = i - step;
          if (same(i + step)) to = i + step;
        }
        return { from, to, chapter };
      }
      for (let step = 1; step <= options.maxLines && length < options.maxChars; step++) {
        if (same(i - step) && length < options.maxChars) {
          from = i - step;
          length += (paragraphs[from] as Paragraph).text.length;
        }
        if (same(i + step) && length < options.maxChars) {
          to = i + step;
          length += (paragraphs[to] as Paragraph).text.length;
        }
      }
      return { from, to, chapter };
    });
  const merged: { from: number; to: number; chapter: number }[] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && last.chapter === r.chapter && r.from <= last.to + 1) last.to = Math.max(last.to, r.to);
    else merged.push({ ...r });
  }

  const needlesOf = (text: string) => batch.map((w) => w.source).filter((s) => text.includes(s));
  return merged.map(({ from, to }) => {
    const lines = paragraphs.slice(from, to + 1).map((p) => {
      // 單行就超過上限時，以詞為中心截斷（沒有詞的行只留開頭）
      const needles = needlesOf(p.text);
      return needles.length > 0 ? clip(p.text, needles, options.maxChars) : clip(p.text, [p.text.slice(0, 1)], options.maxChars);
    });
    return { from, to, chapterId: (paragraphs[from] as Paragraph).chapterId, text: lines.join("\n") };
  });
}

/** 把參考段落排成給模型看的文字（標出第幾章）。 */
export function renderBatchPassages(passages: readonly BatchPassage[]): string {
  return passages.map((p) => `（第 ${p.chapterId} 章）${p.text}`).join("\n\n");
}
