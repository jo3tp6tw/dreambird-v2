import { describe, expect, it } from "vitest";
import { type Character, emptyGlossary } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import { MAX_MINORITY_EVIDENCE, buildGenderMessage, judgeGender, selectGenderEvidence, verifyGenderAnswer } from "./judge-gender";
import { describeGender } from "./translate-words";

type Evidence = Character["genderEvidence"][number];
const ev = (chapter: string, gender: "male" | "female", quote: string, context?: { before?: string; after?: string }): Evidence => ({
  chapter,
  gender,
  quote,
  ...context,
});

function character(evidence: Evidence[], extra: Partial<Character> = {}): Character {
  return {
    id: "p1",
    forms: [
      { source: "세린", translation: "世琳", firstChapter: "1" },
      { source: "김지현", translation: "金智賢", firstChapter: "2" },
    ],
    gender: "unknown",
    genderVotes: {
      male: evidence.filter((e) => e.gender === "male").length,
      female: evidence.filter((e) => e.gender === "female").length,
    },
    genderEvidence: evidence,
    ...extra,
  };
}

describe("給性別判斷看的證據", () => {
  it("少數那一邊每條都給，多數那一邊只給最早和最近各一條，依章節（數字）排序", () => {
    const c = character([
      ev("10", "female", "女10"),
      ev("2", "male", "男2"),
      ev("3", "female", "女3"),
      ev("4", "female", "女4"),
      ev("5", "male", "男5"),
      ev("1", "female", "女1"),
    ]);
    expect(selectGenderEvidence(c).map((e) => `${e.chapter}${e.gender === "male" ? "男" : "女"}:${e.role}`)).toEqual([
      "1女:earliest",
      "2男:minority",
      "5男:minority",
      "10女:latest",
    ]);
  });

  it("少數那一邊超過上限時取最早和最近各一半；多數那一邊再多也只有兩條", () => {
    const evidence = [
      ...Array.from({ length: 10 }, (_, i) => ev(String(i + 1), "male", `男${i + 1}`)),
      ...Array.from({ length: 40 }, (_, i) => ev(String(i + 1), "female", `女${i + 1}`)),
    ];
    const selected = selectGenderEvidence(character(evidence));
    const minority = selected.filter((e) => e.role === "minority").map((e) => e.quote);
    expect(minority).toEqual(["男1", "男2", "男3", "男8", "男9", "男10"]);
    expect(minority).toHaveLength(MAX_MINORITY_EVIDENCE);
    expect(selected.filter((e) => e.role !== "minority").map((e) => e.quote)).toEqual(["女1", "女40"]);
  });

  it("票數一樣多時兩邊都算少數", () => {
    const selected = selectGenderEvidence(character([ev("1", "male", "男"), ev("2", "female", "女")]));
    expect(selected.map((e) => e.role)).toEqual(["minority", "minority"]);
  });

  it("訊息裡有票數、證據與前後文；舊格式（沒有前後文）也行", () => {
    const message = buildGenderMessage(
      character([ev("3", "male", "그는 웃었다.", { before: "앞 문단", after: "뒤 문단" }), ev("4", "female", "그녀는 웃었다."), ev("5", "female", "그녀가 울었다.")]),
    );
    expect(message).toContain("【票數】男 1、女 2");
    expect(message).toContain("[第 3 章｜男｜少數方] 그는 웃었다.");
    expect(message).toContain("  前一段：앞 문단");
    expect(message).toContain("  後一段：뒤 문단");
    expect(message).toContain("[第 4 章｜女｜多數方・最早] 그녀는 웃었다.");
    expect(message).not.toContain("【上一次的判斷】");
  });

  it("有上一次的判斷時附上說明，以及判斷之後新增的票數", () => {
    const c = character([ev("3", "male", "남"), ev("4", "female", "여"), ev("5", "female", "여2"), ev("6", "male", "남2")], {
      genderJudgment: { gender: "female", note: "第 4 章起是女性", votes: { male: 1, female: 2 } },
    });
    const message = buildGenderMessage(c);
    expect(message).toContain("【上一次的判斷】性別：女；說明：第 4 章起是女性");
    expect(message).toContain("判斷當時票數：男 1、女 2；之後新增：男 1、女 0");
  });

  it("訊息大小不隨叫法數與證據數增加（只列叫法的數量）", () => {
    const forms = Array.from({ length: 100 }, (_, i) => ({ source: `이름${i}`, translation: `名${i}`, firstChapter: "1" }));
    const evidence = [
      ...Array.from({ length: 300 }, (_, i) => ev(String(i + 1), "female", `여${i}`, { before: "앞", after: "뒤" })),
      ...Array.from({ length: 80 }, (_, i) => ev(String(i + 1), "male", `남${i}`, { before: "앞", after: "뒤" })),
    ];
    const message = buildGenderMessage(character(evidence, { forms }));
    expect(message).toContain("（共 100 個叫法）");
    expect(message).not.toContain("이름5");
    expect(message.split("\n").filter((l) => l.startsWith("[第")).length).toBe(MAX_MINORITY_EVIDENCE + 2);
    expect(message.length).toBeLessThan(1500);
  });
});

describe("性別衝突的判斷", () => {
  it("看不出來（unclear）時一律是不明", () => {
    expect(verifyGenderAnswer({ situation: "unclear", gender: "female", note: " 無法判斷 " })).toEqual({
      situation: "unclear",
      gender: "unknown",
      note: "無法判斷",
    });
  });

  it("呼叫模型並回傳判斷", async () => {
    const model = createFakeModel([JSON.stringify({ situation: "changed", gender: "female", note: "第 3 章起是女性" })]);
    const result = await judgeGender(
      { model, systemPrompt: "SYSTEM" },
      { glossary: emptyGlossary(), character: character([ev("2", "male", "남"), ev("3", "female", "여"), ev("4", "female", "여2")]) },
    );
    expect(result).toMatchObject({ situation: "changed", gender: "female", note: "第 3 章起是女性" });
    expect(model.calls[0]?.meta?.step).toBe("judge-gender");
  });

  it("譯者看到的性別附上判斷的說明", () => {
    expect(describeGender({ gender: "female", genderJudgment: { gender: "female", note: "第 3 章起是女性", votes: { male: 1, female: 2 } } })).toBe(
      "女（推測）；第 3 章起是女性",
    );
    expect(describeGender({ gender: "male" })).toBe("男（推測）");
  });
});
