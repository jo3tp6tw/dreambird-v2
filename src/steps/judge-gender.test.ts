import { describe, expect, it } from "vitest";
import { type Character, emptyGlossary } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import { buildGenderMessage, judgeGender, verifyGenderAnswer } from "./judge-gender";
import { describeGender } from "./translate-words";

const character: Character = {
  id: "p1",
  forms: [
    { source: "세린", translation: "世琳", firstChapter: "1" },
    { source: "김지현", translation: "金智賢", firstChapter: "2" },
  ],
  gender: "unknown",
  genderVotes: { male: 1, female: 2 },
  genderEvidence: [
    { chapter: "10", gender: "female", quote: "그녀가 웃었다." },
    { chapter: "2", gender: "male", quote: "여기, 한 남자가 있다." },
    { chapter: "3", gender: "female", quote: "여기, 한 여자가 있다." },
  ],
};

describe("性別衝突的判斷", () => {
  it("訊息列出叫法與票數，證據依章節順序（數字排序）", () => {
    const message = buildGenderMessage(character);
    expect(message).toContain("세린→世琳（第 1 章起）、김지현→金智賢（第 2 章起）");
    expect(message).toContain("男 1、女 2");
    const order = ["[第 2 章] 男", "[第 3 章] 女", "[第 10 章] 女"].map((s) => message.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("看不出來（unclear）時一律是不明", () => {
    expect(verifyGenderAnswer({ situation: "unclear", gender: "female", note: " 無法判斷 " })).toEqual({
      situation: "unclear",
      gender: "unknown",
      note: "無法判斷",
    });
  });

  it("呼叫模型並回傳判斷", async () => {
    const model = createFakeModel([JSON.stringify({ situation: "changed", gender: "female", note: "第 3 章起是女性" })]);
    const result = await judgeGender({ model, systemPrompt: "SYSTEM" }, { glossary: emptyGlossary(), character });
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
