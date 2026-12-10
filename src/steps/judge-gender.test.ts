import { describe, expect, it } from "vitest";
import type { Character } from "../core/glossary";
import { createFakeModel } from "../testing/fake-model";
import { MAX_FORMS_PER_SIDE, buildGenderMessage, hasGenderConflictAmong, judgeGender, verifyGenderAnswer } from "./judge-gender";
import { describeGender } from "./translate-words";

function character(id: string, gender: Character["gender"], forms: [string, string][]): Character {
  return {
    id,
    forms: forms.map(([source, firstChapter]) => ({ source, firstChapter })),
    gender,
    genderVotes: { male: gender === "male" ? 1 : 0, female: gender === "female" ? 1 : 0 },
    genderEvidence: [],
  };
}

const man = character("p1", "male", [["김지현", "2"]]);
const woman = character("p2", "female", [["세린", "3"], ["김세린", "1"]]);

describe("合併當下的性別衝突", () => {
  it("要併的各邊有確定是男的、也有確定是女的才算衝突；不明不算", () => {
    expect(hasGenderConflictAmong([man, woman])).toBe(true);
    expect(hasGenderConflictAmong([man, character("p3", "male", [["x", "1"]])])).toBe(false);
    expect(hasGenderConflictAmong([man, character("p3", "unknown", [["x", "1"]])])).toBe(false);
    expect(hasGenderConflictAmong([woman, character("p3", "unknown", [["x", "1"]])])).toBe(false);
  });

  it("訊息只有各邊的性別與叫法，加上這次合併的原文依據", () => {
    const message = buildGenderMessage([man, woman], " 세린은 김지현이었다. ");
    expect(message).toContain("[p1] 性别：男｜叫法：김지현（第 2 章起）");
    expect(message).toContain("[p2] 性别：女｜叫法：세린（第 3 章起）、김세린（第 1 章起）");
    expect(message).toContain("【合并的原文依据】\n세린은 김지현이었다.");
  });

  it("叫法很多時每邊只列前面幾個，並寫出總數", () => {
    const many = character(
      "p3",
      "female",
      Array.from({ length: 100 }, (_, i) => [`이름${i}`, "1"] as [string, string]),
    );
    const message = buildGenderMessage([man, many], "근거");
    expect(message).toContain(`이름${MAX_FORMS_PER_SIDE - 1}（`);
    expect(message).not.toContain(`이름${MAX_FORMS_PER_SIDE}（`);
    expect(message).toContain("…等共 100 个叫法");
    expect(message.length).toBeLessThan(600);
  });
});

describe("判斷的答案", () => {
  it("是同一個人（yes）才用答案裡的性別；不是（no）或看不出來（unclear）時性別是不明", () => {
    expect(verifyGenderAnswer({ same: "yes", gender: "female", note: " 第 3 章起是女性 " })).toEqual({
      same: "yes",
      gender: "female",
      note: "第 3 章起是女性",
    });
    expect(verifyGenderAnswer({ same: "no", gender: "female", note: "只是同姓" }).gender).toBe("unknown");
    expect(verifyGenderAnswer({ same: "unclear", gender: "male", note: "" }).gender).toBe("unknown");
  });

  it("呼叫模型並回傳判斷", async () => {
    const model = createFakeModel([JSON.stringify({ same: "yes", gender: "female", note: "第 3 章起是女性" })]);
    const result = await judgeGender({ model, systemPrompt: "SYSTEM" }, { sides: [man, woman], evidence: "근거" });
    expect(result).toMatchObject({ same: "yes", gender: "female", note: "第 3 章起是女性" });
    expect(model.calls[0]?.meta?.step).toBe("judge-gender");
    expect(model.calls[0]?.messages[0]?.content).toContain("【合并的原文依据】\n근거");
  });

  it("譯者看到的性別附上判斷的說明", () => {
    expect(describeGender({ gender: "female", genderJudgment: { gender: "female", note: "第 3 章起是女性", votes: { male: 1, female: 1 } } })).toBe(
      "女（推测）；第 3 章起是女性",
    );
    expect(describeGender({ gender: "male" })).toBe("男（推测）");
  });
});
