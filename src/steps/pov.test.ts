import { describe, expect, it } from "vitest";
import { povFor } from "../core/analysis";
import type { IndexedItem } from "../core/chunk";
import { type Character, emptyGlossary } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import { analyzePov, buildPovMessage, mergeAdjacent, usedForm, verifyPov } from "./pov";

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

describe("視角流程：視角檢查", () => {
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

describe("視角流程：輸入", () => {
  it("帶整章段落編號、角色編號與性別，不附譯名和術語；續段附前面的視角", () => {
    const message = buildPovMessage({
      present,
      entries,
      previousPov: { start: 0, person: "first", narrator: "백나현" },
    });
    expect(message).toContain("[p1] 나현이（性別：不明）");
    expect(message).toContain("[0][標題] 1화");
    expect(message).toContain("[3] 도현은 형을 생각했다.");
    expect(message).not.toContain("***");
    expect(message).toContain("第一人稱，「我」是 백나현");
    expect(message).not.toContain("術語");
  });
});

describe("視角流程：視角是空的時重問", () => {
  const args = { glossary: emptyGlossary(), entries };
  const answer = (pov: unknown[]) => JSON.stringify({ pov });
  const good = { start: 0, person: "third", viewpoint: null, evidence: "도현은 형을 생각했다." };
  const badEvidence = { start: 0, person: "third", viewpoint: null, evidence: "없는 문장이다." };

  it("第一次就有有效視角時只呼叫一次", async () => {
    const model = createFakeModel([answer([good])]);
    const result = await analyzePov({ model, systemPrompt: "S" }, args);
    expect(model.calls).toHaveLength(1);
    expect(result?.retries).toBe(0);
    expect(result?.segments).toEqual([{ start: 0, person: "third", viewpoint: null }]);
  });

  it("回空陣列時重問一次，帶著上一次的回答與回饋，採用第二次的結果並累加用量", async () => {
    const model = createFakeModel([answer([]), answer([good])]);
    const result = await analyzePov({ model, systemPrompt: "S" }, args);
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.segments).toEqual([{ start: 0, person: "third", viewpoint: null }]);
    expect(result?.usage).toEqual({ inputTokens: 2, outputTokens: 2 });
    const messages = model.calls[1]?.messages ?? [];
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(messages[1]?.content).toBe(answer([]));
    expect(messages[2]?.content).toContain("空陣列");
  });

  it("依據全部找不到時重問，回饋寫出被剔除的 start 與原因", async () => {
    const model = createFakeModel([answer([badEvidence]), answer([good])]);
    const result = await analyzePov({ model, systemPrompt: "S" }, args);
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.segments).toHaveLength(1);
    expect(result?.povRejected).toEqual([{ start: 0, reason: "evidence-not-found", attempt: 1 }]);
    expect(model.calls[1]?.messages[2]?.content).toContain("start 0");
  });

  it("兩次都失敗、有前一個大塊的視角時沿用它，並記 carriedOver", async () => {
    const model = createFakeModel([answer([]), answer([badEvidence])]);
    const result = await analyzePov(
      { model, systemPrompt: "S" },
      { ...args, previousPov: { start: 0, person: "third", viewpoint: "도현" } },
    );
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.segments).toEqual([{ start: 0, person: "third", viewpoint: "도현" }]);
    expect(result?.povNotes).toContainEqual({ start: 0, carriedOver: true });
  });

  it("兩次都失敗、沒有前一個大塊的視角時保持空的，不丟錯", async () => {
    const model = createFakeModel([answer([])]);
    const result = await analyzePov({ model, systemPrompt: "S" }, args);
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.segments).toEqual([]);
  });
});

describe("視角流程：視角標示用這個大塊實際出現的叫法", () => {
  it("取大塊裡最常出現的叫法，不是最早的叫法", () => {
    expect(usedForm(["김세린", "세린"], "세린은 웃었다. 세린이 말했다.")).toBe("세린");
  });

  it("長的叫法包含短的時，次數一樣取長的", () => {
    expect(usedForm(["세린", "김세린"], "김세린은 웃었다.")).toBe("김세린");
  });

  it("大塊裡都沒出現就用最早的叫法", () => {
    expect(usedForm(["백나현", "나현이"], "도현은 형을 생각했다.")).toBe("백나현");
  });

  it("verifyPov 的視角標成大塊裡實際的叫法", () => {
    const chunk: IndexedItem[] = [{ index: 0, item: { paragraph: "나현이는 창밖을 보았다." } }];
    const result = verifyPov(
      [{ start: 0, person: "third", viewpoint: "p1", evidence: "나현이는 창밖을 보았다." }],
      chunk,
      present,
    );
    expect(result.segments).toEqual([{ start: 0, person: "third", viewpoint: "나현이" }]);
  });
});
