import { describe, expect, it } from "vitest";
import type { Word } from "./glossary";
import {
  batchPassages,
  containmentRounds,
  nameGroups,
  occurrenceMap,
  packBatches,
  paragraphIndex,
  renderBatchPassages,
  termGroups,
} from "./word-batches";

const person = (source: string, characterId = "p1"): Word => ({ source, kind: "person", characterId });
const term = (source: string): Word => ({ source, kind: "term" });
const sources = (groups: Word[][]) => groups.map((g) => g.map((w) => w.source).sort()).sort();

describe("分群", () => {
  it("人名：有連續兩個相同的字才在一起，不管是不是同一個角色；字面無關的暱稱自己一群", () => {
    const groups = nameGroups([person("보리"), person("보리요"), person("박치기공룡"), person("박상준", "p2"), person("박상진", "p3")]);
    expect(sources(groups)).toEqual([["박상준", "박상진"], ["박치기공룡"], ["보리", "보리요"]]);
  });

  it("術語：只有包含關係才在一起；只是有共同字的不在一起", () => {
    const groups = termGroups([term("각성자"), term("각성자 자격증"), term("헌터 매니지먼트"), term("오월 매니지먼트")]);
    expect(sources(groups)).toEqual([["각성자", "각성자 자격증"], ["오월 매니지먼트"], ["헌터 매니지먼트"]]);
  });

  it("依包含關係分輪：先翻被包含的錨點，再翻包含它們的詞；寫法相同（只差空白）的在同一輪", () => {
    const rounds = containmentRounds([term("이터널리셋"), term("터널"), term("이터널"), term("각성자관리국"), term("각성자 관리국")]);
    expect(sources(rounds.map((r) => r))).toEqual([
      ["각성자 관리국", "각성자관리국", "터널"],
      ["이터널"],
      ["이터널리셋"],
    ]);
  });
});

describe("打包", () => {
  const chapters = [
    {
      id: "c1",
      items: [
        { paragraph: "보리와 츠키네가 방송을 켰다." },
        { paragraph: "아무 일도 없었다." },
        { paragraph: "도다닥이 들어왔다." },
        { paragraph: "보리가 츠키네에게 말했다." },
        { paragraph: "한참 뒤." },
        { paragraph: "한참 뒤." },
        { paragraph: "한참 뒤." },
        { paragraph: "한참 뒤." },
        { paragraph: "도다닥이 다시 왔다." },
      ],
    },
  ];
  const paragraphs = paragraphIndex(chapters);

  it("常出現在一起的詞打包在同一批；每批不超過上限；群不拆開", () => {
    const words = [person("보리"), person("츠키네", "p2"), person("도다닥", "p3")];
    const occ = occurrenceMap(paragraphs, words);
    const batches = packBatches([[words[0] as Word], [words[1] as Word], [words[2] as Word]], occ, { maxWords: 2, window: 0 });
    expect(sources(batches)).toEqual([["도다닥"], ["보리", "츠키네"]]);

    expect(() => packBatches([[...words]], occ, { maxWords: 2, window: 0 })).toThrow(/上限/);
    const kept = packBatches([[words[0] as Word, words[2] as Word], [words[1] as Word]], occ, { maxWords: 3, window: 0 });
    expect(kept).toHaveLength(1);
  });

  it("彼此不靠近的單位照第一次出現的位置補滿", () => {
    const words = [person("보리"), person("도다닥", "p3")];
    const occ = occurrenceMap(paragraphs, words);
    expect(sources(packBatches([[words[0] as Word], [words[1] as Word]], occ, { maxWords: 6, window: 0 }))).toEqual([
      ["도다닥", "보리"],
    ]);
  });

  it("參考段落：先放好幾個詞一起出現的段落，再補各自的；重複只放一次、照順序、標出章節", () => {
    const words = [person("보리"), person("츠키네", "p2"), person("도다닥", "p3")];
    const occ = occurrenceMap(paragraphs, words);
    const passages = batchPassages(words, occ, paragraphs, { perWord: 2, maxChars: 400, maxLines: 0 });
    expect(passages.map((p) => [p.from, p.to])).toEqual([[0, 0], [2, 3], [8, 8]]); // 相連的 2、3 合併
    expect(renderBatchPassages(passages)).toContain("（第 c1 章）보리와 츠키네가 방송을 켰다.");

    const one = batchPassages([words[2] as Word], occ, paragraphs, { perWord: 1, maxChars: 400, maxLines: 0 });
    expect(one.map((p) => [p.from, p.to])).toEqual([[2, 2]]);
  });

  it("每處往前後擴展相鄰的行到大約 maxChars，不跨章", () => {
    const words = [person("도다닥", "p3")];
    const occ = occurrenceMap(paragraphs, words);
    const [first] = batchPassages(words, occ, paragraphs, { perWord: 1, maxChars: 60, maxLines: 3 });
    expect(first?.from).toBeLessThan(2);
    expect(first?.to).toBeGreaterThan(2);
    expect(first?.text).toContain("도다닥이 들어왔다.");
  });

  describe("引用的出處", () => {
    // 터널 是 이터널 的一部分：大部分含「터널」的段落其實是在講 이터널
    const lines = [
      ...Array.from({ length: 10 }, (_, i) => ({ paragraph: `이터널 이야기 ${i}번째 줄. 이터널은 재밌다.` })),
      { paragraph: "앞줄 하나." },
      { paragraph: "앞줄 둘." },
      { paragraph: "이터널리셋, 줄여서 이터널, 터널 혹은 터널리." }, // 12
      { paragraph: "뒷줄 하나." },
      { paragraph: "뒷줄 둘." },
      { paragraph: "뒷줄 셋." },
    ];
    const book = paragraphIndex([
      { id: "a", items: lines },
      { id: "b", items: [{ paragraph: "다른 장 이터널." }, { paragraph: "다른 장 터널 이야기." }] },
    ]);
    const word = (refs: Word["refs"]): Word => ({ source: "터널", kind: "term", ...(refs && { refs }) });

    it("有引用的詞：拿自己的引用，前後各帶 2 行；別的詞的子字串段落不佔名額", () => {
      const w = word([{ chapter: "a", line: 12 }]);
      const passages = batchPassages([w], occurrenceMap(book, [w]), book, { perWord: 1 });
      expect(passages).toHaveLength(1); // 名額只有 1，引用的就用掉了，不再補
      const first = passages[0];
      expect(first && [first.from, first.to]).toEqual([10, 14]); // 第 12 行前後各 2 行
      expect(first?.text).toContain("터널 혹은 터널리");
      expect(first?.text).toContain("앞줄 하나.");
      expect(first?.text).toContain("뒷줄 둘.");
      expect(first?.text).not.toContain("뒷줄 셋.");
    });

    it("引用不足 citedPerWord 時，用原本的挑法補到 citedPerWord 處為止（總共不超過 3 處）", () => {
      const w = word([{ chapter: "a", line: 12 }]);
      const passages = batchPassages([w], occurrenceMap(book, [w]), book, { maxLines: 0 });
      expect(passages.some((p) => p.from <= 12 && p.to >= 12)).toBe(true);
      expect(passages.length).toBeGreaterThan(1);
      expect(passages.length).toBeLessThanOrEqual(3);
    });

    it("引用超過 citedPerWord 時：先取最早的，再取離已選最遠的", () => {
      const w = word([
        { chapter: "a", line: 0 },
        { chapter: "a", line: 1 },
        { chapter: "a", line: 12 },
        { chapter: "b", line: 1 },
      ]);
      const passages = batchPassages([w], occurrenceMap(book, [w]), book, { citedPerWord: 3, citedContext: 0 });
      expect(passages.map((p) => [p.from, p.to])).toEqual([[0, 0], [12, 12], [17, 17]]); // 第 0 行、離它最遠的第 12 行，再取 b 章那行
    });

    it("引用對不到文字（章節或行號不存在）時略過，改用原本的挑法", () => {
      const w = word([{ chapter: "zzz", line: 5 }]);
      const withBad = batchPassages([w], occurrenceMap(book, [w]), book, {});
      const plain = batchPassages([word(undefined)], occurrenceMap(book, [word(undefined)]), book, {});
      expect(withBad).toEqual(plain);
    });

    it("沒有引用的詞（舊資料）完全照原本的挑法", () => {
      const w = word(undefined);
      const passages = batchPassages([w], occurrenceMap(book, [w]), book, { perWord: 2, maxChars: 400, maxLines: 0 });
      expect(passages).toHaveLength(2);
    });
  });

  it("太長的段落以詞為中心截斷", () => {
    const long = paragraphIndex([{ id: "c1", items: [{ paragraph: `${"가".repeat(500)}보리${"나".repeat(500)}` }] }]);
    const w = person("보리");
    const [p] = batchPassages([w], occurrenceMap(long, [w]), long, { perWord: 1, maxChars: 100, maxLines: 3 });
    expect(p?.text).toContain("보리");
    expect(p?.text.length).toBeLessThanOrEqual(102);
  });
});
