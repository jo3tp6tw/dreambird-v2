import type { ChapterItem } from "./chapter";

/** 大小塊的字元數上限。兩者都可調，未指定時用預設值。 */
export interface ChunkLimits {
  bigMaxChars: number;
  smallMaxChars: number;
}

export const DEFAULT_CHUNK_LIMITS: ChunkLimits = {
  bigMaxChars: 10_000,
  smallMaxChars: 2_000,
};

/** 一個 object 加上它在原章節中的位置，任何一層都靠 index 對回原位。 */
export interface IndexedItem {
  index: number;
  item: ChapterItem;
}

export interface BigChunk {
  items: IndexedItem[];
  /** 把這個大塊再往下切出來的小塊。小塊不會跨大塊。 */
  small: IndexedItem[][];
}

export interface ChunkPlan {
  big: BigChunk[];
}

function charCount(text: string): number {
  return Array.from(text).length; // 以字元（code point）計，不是 UTF-16 單位
}

/** 一個 object 的長度：title / paragraph 算文字長度；skip 是字串才算，否則為 0。 */
export function itemLength(item: ChapterItem): number {
  if ("title" in item) return charCount(item.title);
  if ("paragraph" in item) return charCount(item.paragraph);
  return typeof item.skip === "string" ? charCount(item.skip) : 0;
}

function assertLimit(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} 必須是正整數，收到 ${value}`);
  }
}

/**
 * 依字元數上限，把連續的 object 切成幾組。
 * - 順序不變，只在 object 之間切，一個 object 不會被截斷。
 * - 單一 object 超過上限時，自己成為一組。
 * - 剛好等於上限可以放進同一組。
 */
export function splitByLimit(entries: IndexedItem[], maxChars: number): IndexedItem[][] {
  assertLimit("maxChars", maxChars);

  const groups: IndexedItem[][] = [];
  let current: IndexedItem[] = [];
  let currentLength = 0;

  for (const entry of entries) {
    const length = itemLength(entry.item);
    if (current.length > 0 && currentLength + length > maxChars) {
      groups.push(current);
      current = [];
      currentLength = 0;
    }
    current.push(entry);
    currentLength += length;
  }

  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * 把一個章節切成「大塊」，每個大塊再切成「小塊」。
 * 所有流程共用這份計畫，流程只選擇要用哪一層。
 */
export function planChunks(items: ChapterItem[], limits: Partial<ChunkLimits> = {}): ChunkPlan {
  const { bigMaxChars, smallMaxChars } = { ...DEFAULT_CHUNK_LIMITS, ...limits };
  assertLimit("bigMaxChars", bigMaxChars);
  assertLimit("smallMaxChars", smallMaxChars);
  if (smallMaxChars > bigMaxChars) {
    throw new RangeError(
      `smallMaxChars (${smallMaxChars}) 不能大於 bigMaxChars (${bigMaxChars})`,
    );
  }

  const indexed: IndexedItem[] = items.map((item, index) => ({ index, item }));

  return {
    big: splitByLimit(indexed, bigMaxChars).map((bigItems) => ({
      items: bigItems,
      small: splitByLimit(bigItems, smallMaxChars),
    })),
  };
}
