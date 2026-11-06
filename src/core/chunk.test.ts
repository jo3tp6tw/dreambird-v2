import { describe, expect, it } from "vitest";
import type { ChapterItem } from "./chapter";
import { DEFAULT_CHUNK_LIMITS, itemLength, planChunks, splitByLimit } from "./chunk";

const p = (n: number): ChapterItem => ({ paragraph: "a".repeat(n) });
const t = (n: number): ChapterItem => ({ title: "t".repeat(n) });

/** 取出每塊裡的 index，方便比對。 */
const indexes = (groups: { index: number }[][]) => groups.map((g) => g.map((e) => e.index));

describe("itemLength", () => {
  it("title / paragraph 算文字長度", () => {
    expect(itemLength(t(3))).toBe(3);
    expect(itemLength(p(5))).toBe(5);
  });

  it("以字元計，不是 UTF-16 單位", () => {
    expect(itemLength({ paragraph: "😀😀" })).toBe(2);
    expect(itemLength({ paragraph: "あいう" })).toBe(3);
  });

  it("skip 是字串才算，否則為 0", () => {
    expect(itemLength({ skip: "***" })).toBe(3);
    expect(itemLength({ skip: null })).toBe(0);
    expect(itemLength({ skip: 123 })).toBe(0);
  });
});

describe("splitByLimit", () => {
  const entries = (items: ChapterItem[]) => items.map((item, index) => ({ index, item }));

  it("空輸入得到空陣列", () => {
    expect(splitByLimit([], 10)).toEqual([]);
  });

  it("剛好等於上限可以放同一塊，超過才換塊", () => {
    expect(indexes(splitByLimit(entries([p(4), p(4), p(4)]), 8))).toEqual([[0, 1], [2]]);
  });

  it("單一 object 超過上限時自己成一塊，不截斷", () => {
    const groups = splitByLimit(entries([p(3), p(50), p(3)]), 10);
    expect(indexes(groups)).toEqual([[0], [1], [2]]);
    expect(groups[1]?.[0]?.item).toEqual(p(50));
  });

  it("上限不是正整數就丟錯", () => {
    expect(() => splitByLimit([], 0)).toThrow(RangeError);
    expect(() => splitByLimit([], -1)).toThrow(RangeError);
    expect(() => splitByLimit([], 1.5)).toThrow(RangeError);
  });
});

describe("planChunks", () => {
  it("預設上限是 10000 與 2000", () => {
    expect(DEFAULT_CHUNK_LIMITS).toEqual({ bigMaxChars: 10_000, smallMaxChars: 2_000 });
  });

  it("空章節沒有任何塊", () => {
    expect(planChunks([])).toEqual({ big: [] });
  });

  it("章節不超過上限時，整章就是一個大塊", () => {
    const plan = planChunks([t(5), p(100), p(100)]);
    expect(plan.big).toHaveLength(1);
    expect(plan.big[0]?.items.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(plan.big[0]?.small).toHaveLength(1);
  });

  it("使用預設上限切分", () => {
    // 5000 + 5000 = 10000 剛好放得下；第三個換新的大塊
    const plan = planChunks([p(5000), p(5000), p(5000)]);
    expect(indexes(plan.big.map((b) => b.items))).toEqual([[0, 1], [2]]);
    // 小塊上限 2000，每個 5000 的 paragraph 各自一塊
    expect(indexes(plan.big[0]!.small)).toEqual([[0], [1]]);
  });

  it("大小塊上限都可調，且可只改其中一個", () => {
    const items = [p(4), p(4), p(4), p(4)];
    const plan = planChunks(items, { bigMaxChars: 8, smallMaxChars: 4 });
    expect(indexes(plan.big.map((b) => b.items))).toEqual([[0, 1], [2, 3]]);
    expect(indexes(plan.big[0]!.small)).toEqual([[0], [1]]);

    const onlySmall = planChunks(items, { smallMaxChars: 8 });
    expect(onlySmall.big).toHaveLength(1);
    expect(indexes(onlySmall.big[0]!.small)).toEqual([[0, 1], [2, 3]]);
  });

  it("每個 object 恰好出現一次，順序與 index 不變", () => {
    const items = [t(3), p(7), { skip: "***" }, p(9), p(2), p(8), { skip: null }, p(6)];
    const plan = planChunks(items, { bigMaxChars: 15, smallMaxChars: 8 });

    const flatBig = plan.big.flatMap((b) => b.items.map((e) => e.index));
    expect(flatBig).toEqual(items.map((_, i) => i));

    for (const big of plan.big) {
      const flatSmall = big.small.flatMap((s) => s.map((e) => e.index));
      expect(flatSmall).toEqual(big.items.map((e) => e.index)); // 小塊不跨大塊
    }
  });

  it("小塊與大塊都帶著原本的 object", () => {
    const items = [t(2), p(3)];
    const plan = planChunks(items);
    expect(plan.big[0]?.items[1]?.item).toBe(items[1]);
  });

  it("上限不合法就丟錯", () => {
    expect(() => planChunks([], { bigMaxChars: 0 })).toThrow(RangeError);
    expect(() => planChunks([], { smallMaxChars: -5 })).toThrow(RangeError);
    expect(() => planChunks([], { bigMaxChars: 100, smallMaxChars: 200 })).toThrow(RangeError);
  });
});
