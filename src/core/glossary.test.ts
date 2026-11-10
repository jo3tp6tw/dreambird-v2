import { describe, expect, it } from "vitest";
import {
  type Glossary,
  addExtraction,
  addGenderVote,
  allWords,
  applyGenderJudgment,
  candidateGroups,
  completedStages,
  computeGender,
  emptyGlossary,
  findHits,
  isChapterDone,
  markStage,
  mergeCharacters,
  needsGenderJudgment,
  parseGlossary,
  relatedTranslated,
  setTranslation,
} from "./glossary";

function sample(): Glossary {
  let g = emptyGlossary();
  g = addExtraction(g, { terms: ["상태창", "해성고"], characters: ["나현이", "서하윤"] }, "1").glossary;
  g = addExtraction(g, { terms: ["해성고등학교"], characters: ["백나현"] }, "2").glossary;
  return g;
}

describe("格式", () => {
  it("空詞表與完整詞表都能通過驗證", () => {
    expect(parseGlossary(emptyGlossary())).toEqual(emptyGlossary());
    expect(parseGlossary(sample()).characters).toHaveLength(3);
  });

  it("拒絕舊格式、重複的詞、重複的 id、未知欄位", () => {
    expect(() => parseGlossary({ terms: [], characters: [] })).toThrow(); // 沒有 version
    expect(() => parseGlossary({ ...emptyGlossary(), extra: 1 })).toThrow();

    const dup = sample();
    dup.terms.push({ source: "나현이", firstChapter: "3" }); // 與人名重複
    expect(() => parseGlossary(dup)).toThrow(/重複/);

    const sameId = sample();
    (sameId.characters[1] as { id: string }).id = "p1";
    expect(() => parseGlossary(sameId)).toThrow(/id 重複/);
  });
});

describe("addExtraction", () => {
  it("新人名各自成為一個角色（性別不明），術語另存；記錄是哪一章加入的", () => {
    const g = sample();
    expect(g.characters.map((c) => [c.id, c.forms[0]?.source, c.forms[0]?.firstChapter, c.gender])).toEqual([
      ["p1", "나현이", "1", "unknown"],
      ["p2", "서하윤", "1", "unknown"],
      ["p3", "백나현", "2", "unknown"],
    ]);
    expect(g.terms.map((t) => t.source)).toEqual(["상태창", "해성고", "해성고등학교"]);
  });

  it("已存在的詞（任何一種）都忽略，且回報實際新增的", () => {
    const { glossary, added } = addExtraction(sample(), { terms: ["상태창", "나현이", "새 용어"], characters: ["서하윤", "상태창", "새 사람"] }, "3");
    expect(added).toEqual({ terms: ["새 용어"], characters: ["새 사람"] });
    expect(glossary.terms).toHaveLength(4);
  });

  it("同一輪裡同字串同時是人名和術語時，以人名為準", () => {
    const { glossary } = addExtraction(emptyGlossary(), { terms: ["아리"], characters: ["아리"] }, "1");
    expect(glossary.terms).toEqual([]);
    expect(glossary.characters).toHaveLength(1);
  });

  it("不改動傳入的詞表", () => {
    const before = structuredClone(sample());
    const g = sample();
    addExtraction(g, { terms: ["x"], characters: ["y"] }, "9");
    expect(g).toEqual(before);
  });
});

describe("findHits", () => {
  it("術語與角色的任一叫法出現就命中，並指出出現的是哪些叫法", () => {
    let g = sample();
    g = mergeCharacters(g, ["p1", "p3"]).glossary;
    const hits = findHits(g, "백나현은 상태창을 열었다.");
    expect(hits.terms.map((t) => t.source)).toEqual(["상태창"]);
    expect(hits.characters).toHaveLength(1);
    expect(hits.characters[0]?.presentForms).toEqual(["백나현"]);
    expect(findHits(g, "아무것도 없다").characters).toEqual([]);
  });
});

describe("性別", () => {
  it("只有單邊的票才決定；沒票或兩邊都有票是不明", () => {
    expect(computeGender({ male: 0, female: 0 })).toBe("unknown");
    expect(computeGender({ male: 2, female: 0 })).toBe("male");
    expect(computeGender({ male: 0, female: 1 })).toBe("female");
    expect(computeGender({ male: 1, female: 1 })).toBe("unknown");
  });

  it("投票後重新計算，且不改動原詞表", () => {
    const g = sample();
    const voted = addGenderVote(g, "p1", "female");
    expect(voted.characters[0]?.gender).toBe("female");
    expect(g.characters[0]?.gender).toBe("unknown");
    expect(addGenderVote(voted, "p1", "male").characters[0]?.gender).toBe("unknown");
    expect(addGenderVote(g, "nope", "male")).toBe(g);
  });
});

describe("mergeCharacters", () => {
  it("把叫法併進一個角色，票數相加，被併掉的角色消失", () => {
    let g = sample();
    g = addGenderVote(g, "p1", "female");
    g = addGenderVote(g, "p3", "female");
    const result = mergeCharacters(g, ["p3", "p1"]);

    expect(result.merged).toBe("p1"); // 都沒翻譯時留編號小的
    const merged = result.glossary.characters.find((c) => c.id === "p1");
    expect(merged?.forms.map((f) => f.source)).toEqual(["나현이", "백나현"]);
    expect(merged?.genderVotes).toEqual({ male: 0, female: 2 });
    expect(merged?.gender).toBe("female");
    expect(result.glossary.characters.map((c) => c.id)).toEqual(["p1", "p2"]);
  });

  it("已經有譯名的角色也可以合併；各叫法的譯名原樣保留，不會被改動", () => {
    let g = sample();
    g = setTranslation(g, "나현이", "娜賢").glossary;
    g = setTranslation(g, "백나현", "白娜賢").glossary;
    const result = mergeCharacters(g, ["p3", "p1"]);

    expect(result.refused).toBeUndefined();
    expect(result.merged).toBe("p1"); // 留編號最小（最早出現）的
    const merged = result.glossary.characters.find((c) => c.id === "p1");
    expect(merged?.forms.map((f) => [f.source, f.translation])).toEqual([
      ["나현이", "娜賢"],
      ["백나현", "白娜賢"],
    ]);
    expect(result.glossary.characters.find((c) => c.id === "p3")).toBeUndefined();
  });

  it("只有後面的角色有譯名時，譯名同樣保留", () => {
    let g = sample();
    g = setTranslation(g, "백나현", "白娜賢").glossary; // p3 已翻譯、p1 沒有
    const result = mergeCharacters(g, ["p1", "p3"]);
    expect(result.merged).toBe("p1");
    const forms = result.glossary.characters.find((c) => c.id === "p1")?.forms;
    expect(forms?.map((f) => [f.source, f.translation])).toEqual([
      ["나현이", undefined],
      ["백나현", "白娜賢"],
    ]);
  });

  it("合併已翻譯的角色時，性別票與依據一起併入", () => {
    let g = sample();
    g = setTranslation(g, "나현이", "娜賢").glossary;
    g = setTranslation(g, "백나현", "白娜賢").glossary;
    g = addGenderVote(g, "p3", "female", { chapter: "2", quote: "그녀는 웃었다." });
    const merged = mergeCharacters(g, ["p1", "p3"]).glossary.characters.find((c) => c.id === "p1");
    expect(merged?.gender).toBe("female");
    expect(merged?.genderEvidence).toEqual([{ chapter: "2", gender: "female", quote: "그녀는 웃었다." }]);
  });

  it("id 不存在或不足兩個就拒絕", () => {
    const g = sample();
    expect(mergeCharacters(g, ["p1", "p99"]).refused).toBe("unknown-id");
    expect(mergeCharacters(g, ["p1"]).refused).toBe("too-few");
    expect(mergeCharacters(g, ["p1", "p1"]).refused).toBe("too-few");
  });

  it("不改動傳入的詞表", () => {
    const g = sample();
    const before = structuredClone(g);
    mergeCharacters(g, ["p1", "p3"]);
    expect(g).toEqual(before);
  });
});

describe("candidateGroups", () => {
  it("新角色的叫法和其他角色像，就成為一組（去掉語尾後比對）", () => {
    const g = sample();
    // p3（백나현）是第 2 章的新角色，和第 1 章的 나현이 有共同的「나현」
    expect(candidateGroups(g, new Set(["p3"]))).toEqual([["p1", "p3"]]);
  });

  it("兩個都是舊角色的組合不重新判斷", () => {
    expect(candidateGroups(sample(), new Set(["p2"]))).toEqual([]);
  });

  it("只共用一個字不算像", () => {
    const g = addExtraction(emptyGlossary(), { terms: [], characters: ["백나현", "정현민"] }, "1").glossary;
    expect(candidateGroups(g, new Set(["p1", "p2"]))).toEqual([]);
  });

  it("姓不同但名字相同也會成為候選（交給 AI 判斷）", () => {
    const g = addExtraction(emptyGlossary(), { terms: [], characters: ["백나현", "김나현"] }, "1").glossary;
    expect(candidateGroups(g, new Set(["p1", "p2"]))).toEqual([["p1", "p2"]]);
  });

  it("連通的角色成為同一組", () => {
    const g = addExtraction(emptyGlossary(), { terms: [], characters: ["나현", "백나현", "김나현"] }, "1").glossary;
    expect(candidateGroups(g, new Set(["p1", "p2", "p3"]))).toEqual([["p1", "p2", "p3"]]);
  });
});

describe("譯名", () => {
  it("setTranslation：沒有譯名才寫入，給了就固定", () => {
    const g = sample();
    const first = setTranslation(g, "상태창", "狀態視窗");
    expect(first.applied).toBe(true);
    expect(setTranslation(first.glossary, "상태창", "別的譯法").applied).toBe(false);
    expect(first.glossary.terms[0]?.translation).toBe("狀態視窗");
    expect(setTranslation(g, "不存在", "x").applied).toBe(false);

    const person = setTranslation(g, "나현이", "娜賢");
    expect(person.glossary.characters[0]?.forms[0]?.translation).toBe("娜賢");
  });

  it("allWords 與 relatedTranslated：只回傳已翻譯、看起來像的其他詞", () => {
    let g = sample();
    g = setTranslation(g, "해성고", "海成高").glossary;
    g = setTranslation(g, "나현이", "娜賢").glossary;

    expect(allWords(g)).toHaveLength(6);
    expect(relatedTranslated(g, "해성고등학교").map((w) => [w.source, w.translation])).toEqual([["해성고", "海成高"]]);
    expect(relatedTranslated(g, "백나현").map((w) => w.source)).toEqual(["나현이"]);
    expect(relatedTranslated(g, "상태창")).toEqual([]);
  });
});

describe("進度", () => {
  it("記錄每一章完成的階段，四個都完成才算完成", () => {
    let g = emptyGlossary();
    expect(completedStages(g, "1")).toEqual([]);
    expect(isChapterDone(g, "1")).toBe(false);

    g = markStage(g, "1", "translate");
    g = markStage(g, "1", "extract");
    g = markStage(g, "1", "extract");
    expect(completedStages(g, "1")).toEqual(["extract", "translate"]);

    g = markStage(markStage(g, "1", "classify"), "1", "merge");
    expect(isChapterDone(g, "1")).toBe(true);
    expect(isChapterDone(g, "2")).toBe(false);
  });
});

describe("性別衝突的判斷", () => {
  const conflicted = () => {
    let g = sample();
    g = addGenderVote(g, "p1", "male", { chapter: "1", quote: "그는 웃었다." });
    g = addGenderVote(g, "p1", "female", { chapter: "3", quote: "그녀는 웃었다." });
    return g;
  };

  it("票數男女都有、還沒判斷過的角色才需要判斷", () => {
    expect(needsGenderJudgment(sample().characters[0]!)).toBe(false);
    expect(needsGenderJudgment(conflicted().characters[0]!)).toBe(true);
  });

  it("判斷之後用判斷的性別，並記下當時的票數；之後票數變了要重新判斷", () => {
    const judged = applyGenderJudgment(conflicted(), "p1", { gender: "female", note: "第 3 章起是女性" });
    const c = judged.characters[0]!;
    expect(c.gender).toBe("female");
    expect(c.genderJudgment).toEqual({ gender: "female", note: "第 3 章起是女性", votes: { male: 1, female: 1 } });
    expect(needsGenderJudgment(c)).toBe(false);
    expect(parseGlossary(judged).characters[0]?.genderJudgment?.note).toBe("第 3 章起是女性");

    // 跟目前的判斷一致的新票：不用重判
    const same = addGenderVote(judged, "p1", "female", { chapter: "4", quote: "그녀가 말했다." });
    expect(same.characters[0]?.gender).toBe("female");
    expect(needsGenderJudgment(same.characters[0]!)).toBe(false);

    // 跟目前的判斷矛盾的新票：要重判，重判之前沿用上次的判斷
    const against = addGenderVote(judged, "p1", "male", { chapter: "5", quote: "그가 말했다." });
    expect(against.characters[0]?.gender).toBe("female");
    expect(needsGenderJudgment(against.characters[0]!)).toBe(true);
  });

  it("判成男性之後只有女性的新票要重判；判成不明時任何新票都要重判", () => {
    const male = applyGenderJudgment(conflicted(), "p1", { gender: "male", note: "x" });
    expect(needsGenderJudgment(addGenderVote(male, "p1", "male", { chapter: "4", quote: "그가 갔다." }).characters[0]!)).toBe(false);
    expect(needsGenderJudgment(addGenderVote(male, "p1", "female", { chapter: "4", quote: "그녀가 갔다." }).characters[0]!)).toBe(true);

    const unknown = applyGenderJudgment(conflicted(), "p1", { gender: "unknown", note: "看不出來" });
    expect(needsGenderJudgment(unknown.characters[0]!)).toBe(false);
    expect(needsGenderJudgment(addGenderVote(unknown, "p1", "male", { chapter: "4", quote: "그가 갔다." }).characters[0]!)).toBe(true);
    expect(needsGenderJudgment(addGenderVote(unknown, "p1", "female", { chapter: "4", quote: "그녀가 갔다." }).characters[0]!)).toBe(true);
  });

  it("性別證據可以附前後各一段原文，舊格式（沒有前後文）也能讀", () => {
    const g = addGenderVote(sample(), "p1", "male", { chapter: "2", quote: "그는 웃었다.", before: "앞 문단", after: "뒤 문단" });
    expect(parseGlossary(g).characters[0]?.genderEvidence[0]).toEqual({
      chapter: "2",
      gender: "male",
      quote: "그는 웃었다.",
      before: "앞 문단",
      after: "뒤 문단",
    });
    const plain = addGenderVote(sample(), "p1", "male", { chapter: "2", quote: "그는 웃었다." });
    expect(plain.characters[0]?.genderEvidence[0]).toEqual({ chapter: "2", gender: "male", quote: "그는 웃었다." });
  });

  it("票數沒有衝突時不看判斷結果", () => {
    let g = applyGenderJudgment(conflicted(), "p1", { gender: "female", note: "x" });
    g = { ...g, characters: g.characters.map((c) => ({ ...c, genderVotes: { male: 2, female: 0 } })) };
    expect(addGenderVote(g, "p1", "male").characters[0]?.gender).toBe("male");
  });
});
