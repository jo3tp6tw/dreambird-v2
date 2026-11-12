import { describe, expect, it } from "vitest";
import {
  STAGES,
  addExtraction,
  addGenderVote,
  completedStages,
  emptyGlossary,
  hasProgress,
  isStageDone,
  markStage,
  mergeCharacters,
  parseGlossary,
  resetStages,
  stagesAfter,
  stagesBefore,
} from "./glossary";

const base = () => addExtraction(emptyGlossary(), { terms: [], characters: ["나현이", "백나현"] }, "1").glossary;

describe("性別票與依據", () => {
  it("附依據時，同一章、同一性別、同一句只算一票（重跑不會重複計票）", () => {
    let g = addGenderVote(base(), "p1", "female", { chapter: "1", quote: " 그녀는 웃었다. " });
    g = addGenderVote(g, "p1", "female", { chapter: "1", quote: "그녀는 웃었다." });
    expect(g.characters[0]?.genderVotes).toEqual({ male: 0, female: 1 });
    expect(g.characters[0]?.genderEvidence).toEqual([{ chapter: "1", gender: "female", quote: "그녀는 웃었다." }]);

    g = addGenderVote(g, "p1", "female", { chapter: "2", quote: "그녀는 웃었다." }); // 不同章算另一票
    g = addGenderVote(g, "p1", "female", { chapter: "1", quote: "그녀는 울었다." }); // 不同句算另一票
    expect(g.characters[0]?.genderVotes.female).toBe(3);
  });

  it("沒附依據時照樣計票（相容舊用法）", () => {
    const g = addGenderVote(addGenderVote(base(), "p1", "male"), "p1", "male");
    expect(g.characters[0]?.genderVotes.male).toBe(2);
    expect(g.characters[0]?.genderEvidence).toEqual([]);
  });

  it("合併時依據一起併入並去重", () => {
    let g = base();
    g = addGenderVote(g, "p1", "female", { chapter: "1", quote: "같은 문장" });
    g = addGenderVote(g, "p2", "female", { chapter: "1", quote: "같은 문장" });
    g = addGenderVote(g, "p2", "female", { chapter: "2", quote: "다른 문장" });
    const merged = mergeCharacters(g, ["p1", "p2"]).glossary.characters[0];
    expect(merged?.genderEvidence).toHaveLength(2);
  });

  it("舊檔案沒有 genderEvidence 欄位時視為空陣列", () => {
    const old = JSON.parse(JSON.stringify(base()));
    for (const c of old.characters) delete c.genderEvidence;
    expect(parseGlossary(old).characters[0]?.genderEvidence).toEqual([]);
  });
});

describe("階段的輔助函式", () => {
  it("之前、之後的階段", () => {
    expect(stagesBefore("extract-names")).toEqual([]);
    expect(stagesBefore("merge")).toEqual(["extract-names", "extract-terms", "classify"]);
    expect(stagesAfter("merge")).toEqual(["translate-names", "translate-terms"]);
    expect(stagesAfter("translate-terms")).toEqual([]);
  });

  it("isStageDone 與 hasProgress", () => {
    let g = emptyGlossary();
    expect(hasProgress(g, "1")).toBe(false);
    g = markStage(g, "1", "extract-names");
    expect(isStageDone(g, "1", "extract-names")).toBe(true);
    expect(isStageDone(g, "1", "classify")).toBe(false);
    expect(hasProgress(g, "1")).toBe(true);
  });

  it("resetStages 清掉該階段和之後的標記，只動進度；全清時移除該章紀錄", () => {
    let g = base();
    for (const s of STAGES) g = markStage(g, "1", s);
    const reset = resetStages(g, "1", "merge");
    expect(completedStages(reset, "1")).toEqual(["extract-names", "extract-terms", "classify"]);
    expect(reset.characters).toEqual(g.characters); // 資料沒動

    const all = resetStages(g, "1", "extract-names");
    expect(all.chapters).toEqual({});
    expect(completedStages(g, "1")).toHaveLength(STAGES.length); // 不改動傳入的
  });
});
