import { describe, expect, it } from "vitest";
import { createFakeModel } from "../testing/fake-model";
import { type CheckInput, buildCheckMessage, checkParagraph, verifyIssues } from "./check-consistency";
import { buildReviseMessage, reviseParagraph, verifyRevision } from "./revise-text";

const input: CheckInput = {
  source: "레벨이 올랐다. 포인트를 받았다.",
  translation: "級別提升了。拿到了積分。",
  words: [
    {
      word: "레벨",
      past: [
        { key: "c1#4", source: "레벨, 그리고 경험치.", translation: "等級，以及經驗值。", similarity: 0.93 },
        { key: "c1#9", source: "레벨 디자인.", translation: "關卡設計。", similarity: 0.71 },
      ],
    },
    { word: "포인트", past: [{ key: "c1#6", source: "남은 포인트는 196이다.", translation: "剩下的點數只有 196。", similarity: 0.9 }] },
  ],
};

describe("檢查：輸入", () => {
  it("這一段的原文與譯文，每個詞底下列出前文的原文與當時的譯文；不附相似度和段落代碼", () => {
    const message = buildCheckMessage(input);
    expect(message).toContain("【這一段】\n原文：레벨이 올랐다. 포인트를 받았다.\n譯文：級別提升了。拿到了積分。");
    expect(message).toContain("■ 레벨\n  - 原文：레벨, 그리고 경험치.\n    譯文：等級，以及經驗值。\n  - 原文：레벨 디자인.\n    譯文：關卡設計。");
    expect(message).toContain("■ 포인트\n  - 原文：남은 포인트는 196이다.");
    expect(message).not.toContain("0.93");
    expect(message).not.toContain("c1#4");
  });
});

describe("檢查：模型回報的問題要經過程式確認", () => {
  it("current 要在這一段譯文裡、previous 要在那個詞的前文譯文裡，才算數", () => {
    const { issues, rejected } = verifyIssues(
      {
        issues: [
          { source: "레벨", current: " 級別 ", previous: "等級", reason: "都是角色的等級" },
          { source: "포인트", current: "積分", previous: "分數", reason: "" }, // 前文沒有「分數」：模型自己想的
        ],
      },
      input,
    );
    expect(issues).toEqual([{ source: "레벨", current: "級別", previous: "等級", reason: "都是角色的等級" }]);
    expect(rejected).toEqual([{ source: "포인트", reason: "previous-not-in-past" }]);
  });

  it("previous 只能來自同一個詞的前文，不能拿別的詞的前文", () => {
    const { issues, rejected } = verifyIssues({ issues: [{ source: "포인트", current: "積分", previous: "等級", reason: "" }] }, input);
    expect(issues).toEqual([]);
    expect(rejected).toEqual([{ source: "포인트", reason: "previous-not-in-past" }]);
  });

  it("不是要檢查的詞、重複、空的、兩邊一樣、current 不在譯文裡都丟棄", () => {
    const { issues, rejected } = verifyIssues(
      {
        issues: [
          { source: "없는말", current: "級別", previous: "等級", reason: "" },
          { source: "레벨", current: "級別", previous: "等級", reason: "" },
          { source: "레벨", current: "級別", previous: "關卡", reason: "" },
          { source: "포인트", current: "", previous: "點數", reason: "" },
        ],
      },
      input,
    );
    expect(issues.map((i) => i.source)).toEqual(["레벨"]);
    expect(rejected).toEqual([
      { source: "없는말", reason: "not-requested" },
      { source: "레벨", reason: "duplicate" },
      { source: "포인트", reason: "empty" },
    ]);

    expect(verifyIssues({ issues: [{ source: "포인트", current: "點數", previous: "點數", reason: "" }] }, input).rejected).toEqual([
      { source: "포인트", reason: "same" },
    ]);
    expect(verifyIssues({ issues: [{ source: "포인트", current: "點券", previous: "點數", reason: "" }] }, input).rejected).toEqual([
      { source: "포인트", reason: "current-not-in-translation" },
    ]);
  });
});

describe("檢查：呼叫", () => {
  it("沒有要檢查的詞時不呼叫；有的話回傳確認過的問題", async () => {
    const idle = createFakeModel(["{}"]);
    expect(await checkParagraph({ model: idle, systemPrompt: "S" }, { ...input, words: [] })).toBeUndefined();
    expect(idle.calls).toHaveLength(0);

    const model = createFakeModel([JSON.stringify({ issues: [{ source: "레벨", current: "級別", previous: "等級", reason: "同一個意思" }] })]);
    const result = await checkParagraph({ model, systemPrompt: "S" }, input);
    expect(result?.issues).toHaveLength(1);
    expect(model.calls[0]?.meta?.step).toBe("check-consistency");
    expect(model.calls[0]?.system).toBe("S");
  });
});

describe("修改", () => {
  const revise = {
    source: input.source,
    translation: input.translation,
    issues: [
      { source: "레벨", current: "級別", previous: "等級", reason: "" },
      { source: "포인트", current: "積分", previous: "點數", reason: "" },
    ],
  };

  it("訊息：原文、現在的譯文、每個要改的詞（前文的說法與這一段的說法）", () => {
    const message = buildReviseMessage(revise);
    expect(message).toContain("【原文】\n레벨이 올랐다. 포인트를 받았다.");
    expect(message).toContain("【現在的譯文】\n級別提升了。拿到了積分。");
    expect(message).toContain("- 레벨：前文用「等級」，這一段用了「級別」。請改成「等級」。");
  });

  it("至少有一個詞真的改成前文的說法才採用；沒改到的列出來", () => {
    expect(verifyRevision(" 等級提升了。拿到了積分。 ", revise)).toEqual({
      text: "等級提升了。拿到了積分。",
      changed: true,
      unresolved: ["포인트"],
    });
    expect(verifyRevision("等級提升了。拿到了點數。", revise)).toMatchObject({ changed: true, unresolved: [] });
  });

  it("空的、沒有變、一個都沒改到：維持原本的譯文", () => {
    expect(verifyRevision("  ", revise)).toMatchObject({ text: revise.translation, changed: false, rejected: "empty" });
    expect(verifyRevision(revise.translation, revise)).toMatchObject({ changed: false, rejected: "unchanged" });
    expect(verifyRevision("級數上升了。得到了積分。", revise)).toEqual({
      text: revise.translation,
      changed: false,
      unresolved: ["레벨", "포인트"],
      rejected: "nothing-resolved",
    });
  });

  it("沒有問題時不呼叫；有問題時整句交給模型重寫", async () => {
    const idle = createFakeModel(["{}"]);
    expect(await reviseParagraph({ model: idle, systemPrompt: "S" }, { ...revise, issues: [] })).toBeUndefined();
    expect(idle.calls).toHaveLength(0);

    const model = createFakeModel([JSON.stringify({ text: "等級提升了。拿到了點數。" })]);
    const result = await reviseParagraph({ model, systemPrompt: "S" }, revise);
    expect(result).toMatchObject({ text: "等級提升了。拿到了點數。", changed: true, unresolved: [] });
    expect(model.calls[0]?.meta?.step).toBe("revise-text");
  });
});
