import { describe, expect, it } from "vitest";
import { povFor } from "../core/analysis";
import type { IndexedItem } from "../core/chunk";
import { type Character, emptyGlossary } from "../core/glossary";
import {
  buildPretranslateMessage,
  limitTempTerms,
  mergeAdjacent,
  verifyPov,
  verifyTempTerms,
} from "./pretranslate";

const entries: IndexedItem[] = [
  { index: 0, item: { title: "1화" } },
  { index: 1, item: { paragraph: "나는 창밖을 보았다." } },
  { index: 2, item: { skip: "***" } },
  { index: 3, item: { paragraph: "도현은 형을 생각했다." } },
];

const character = (id: string, forms: string[]): Character => ({
  id,
  forms: forms.map((source) => ({ source, firstChapter: "c1" })),
  gender: "unknown",
  genderVotes: { male: 0, female: 0 },
  genderEvidence: [],
});

const present = [
  { character: character("p1", ["백나현", "나현이"]), presentForms: ["나현이"] },
  { character: character("p4", ["도현"]), presentForms: ["도현"] },
];

describe("流程五：視角檢查", () => {
  it("角色編號換成那個角色最早的叫法；第一人稱只有 narrator、第三人稱只有 viewpoint", () => {
    const result = verifyPov(
      [
        { start: 0, person: "first", narrator: "p1", evidence: "나는 창밖을 보았다." },
        { start: 3, person: "third", viewpoint: "p4", evidence: "도현은 형을 생각했다." },
      ],
      entries,
      present,
    );
    expect(result.segments).toEqual([
      { start: 0, person: "first", narrator: "백나현" },
      { start: 3, person: "third", viewpoint: "도현" },
    ]);
    expect(result.rejected).toEqual([]);
  });

  it("start 不是文字段落、重複、依據不在那一段裡的丟棄；不認得的編號改成 null", () => {
    const result = verifyPov(
      [
        { start: 2, person: "first", narrator: "p1", evidence: "***" }, // skip 不是文字段落
        { start: 1, person: "first", narrator: "p9", evidence: "나는 창밖을 보았다." },
        { start: 1, person: "third", viewpoint: null, evidence: "나는 창밖을 보았다." },
        { start: 3, person: "third", viewpoint: "p4", evidence: "나는 창밖을 보았다." }, // 依據在別段
      ],
      entries,
      present,
    );
    // 第一段延伸到大塊開頭
    expect(result.segments).toEqual([{ start: 0, person: "first", narrator: null }]);
    expect(result.rejected).toEqual([
      { start: 1, reason: "duplicate-start" },
      { start: 2, reason: "not-a-text-line" },
      { start: 3, reason: "evidence-not-found" },
    ]);
    expect(result.notes).toEqual([
      { start: 1, unknownCharacter: "p9" },
      { start: 0, extendedFrom: 1 },
    ]);
  });

  it("相鄰相同的段落合併", () => {
    expect(
      mergeAdjacent([
        { start: 0, person: "first", narrator: "백나현" },
        { start: 5, person: "first", narrator: "백나현" },
        { start: 9, person: "third", viewpoint: null },
        { start: 12, person: "first", narrator: "백나현" },
      ]),
    ).toEqual([
      { start: 0, person: "first", narrator: "백나현" },
      { start: 9, person: "third", viewpoint: null },
      { start: 12, person: "first", narrator: "백나현" },
    ]);
  });

  it("povFor：找出與範圍重疊的段落", () => {
    const pov = [
      { start: 0, person: "first" as const, narrator: "백나현" },
      { start: 10, person: "third" as const, viewpoint: null },
    ];
    expect(povFor(pov, 3, 6).map((p) => [p.from, p.to])).toEqual([[3, 6]]);
    expect(povFor(pov, 8, 12).map((p) => [p.from, p.to])).toEqual([
      [8, 9],
      [10, 12],
    ]);
  });
});

describe("流程五：暫時術語檢查", () => {
  const glossary = { ...emptyGlossary(), terms: [{ source: "상태창", firstChapter: "c1" }] };
  const text = "형은 웃었다. 형이 말했다. 상태창이 열렸다. 상태창. 반지는 하나. 그 칼은 칼이다.";

  it("整章至少出現 2 次、不在詞表、不重複", () => {
    const { accepted, rejected } = verifyTempTerms(
      [
        { source: " 형 ", kind: "address", note: "主角對도현的稱呼" },
        { source: "상태창", kind: "object", note: "" },
        { source: "반지", kind: "object", note: "" },
        { source: "없는말", kind: "phrase", note: "" },
        { source: "형", kind: "address", note: "" },
        { source: "칼", kind: "sense", note: "" },
        { source: "", kind: "sense", note: "" },
      ],
      text,
      glossary,
      new Set(["칼"]),
    );
    expect(accepted).toEqual([{ source: "형", kind: "address", note: "主角對도현的稱呼", count: 2 }]);
    expect(rejected).toEqual([
      { source: "상태창", reason: "in-glossary", count: 2 },
      { source: "반지", reason: "too-few", count: 1 },
      { source: "없는말", reason: "not-in-text" },
      { source: "형", reason: "duplicate", count: 2 },
      { source: "칼", reason: "duplicate", count: 2 },
      { source: "", reason: "empty" },
    ]);
  });

  it("超過上限時保留出現次數最多的，順序不變", () => {
    const terms = ["a", "b", "c", "d"].map((source, i) => ({ source, kind: "object" as const, note: "", count: [2, 5, 3, 5][i] as number }));
    const { kept, dropped } = limitTempTerms(terms, 2);
    expect(kept.map((t) => t.source)).toEqual(["b", "d"]);
    expect(dropped.map((t) => t.source)).toEqual(["a", "c"]);
  });
});

describe("流程五：輸入", () => {
  it("帶整章段落編號、角色編號與性別，不附譯名；續段附前面的視角與暫時術語", () => {
    const message = buildPretranslateMessage({
      present,
      terms: ["상태창"],
      entries,
      previousTempTerms: ["형"],
      previousPov: { start: 0, person: "first", narrator: "백나현" },
    });
    expect(message).toContain("[p1] 나현이（性別：不明）");
    expect(message).toContain("[0][標題] 1화");
    expect(message).toContain("[3] 도현은 형을 생각했다.");
    expect(message).not.toContain("***");
    expect(message).toContain("第一人稱，「我」是 백나현");
    expect(message).toContain("【前面已經收的暫時術語（不要重複輸出）】\n형");
  });
});
