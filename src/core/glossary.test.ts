import { describe, expect, it } from "vitest";
import {
  type Glossary,
  addExtraction,
  addGenderVote,
  allWords,
  candidateGroups,
  completedStages,
  computeGender,
  demoteToTerm,
  emptyGlossary,
  findHits,
  isChapterDone,
  markStage,
  mergeCharacters,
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

  it("提取時引用的行號記在術語的 refs；同一個詞在別處又被提取到時累積，同一處不重複", () => {
    let g = addExtraction(emptyGlossary(), { terms: ["터널", "렐"], characters: [], termLines: { 터널: 146 } }, "2").glossary;
    expect(g.terms.find((t) => t.source === "터널")?.refs).toEqual([{ chapter: "2", line: 146 }]);
    expect(g.terms.find((t) => t.source === "렐")?.refs).toBeUndefined();

    const again = addExtraction(g, { terms: ["터널", "렐"], characters: [], termLines: { 터널: 8, 렐: 3 } }, "6");
    expect(again.added.terms).toEqual([]);
    g = again.glossary;
    expect(g.terms.find((t) => t.source === "터널")?.refs).toEqual([
      { chapter: "2", line: 146 },
      { chapter: "6", line: 8 },
    ]);
    expect(g.terms.find((t) => t.source === "렐")?.refs).toEqual([{ chapter: "6", line: 3 }]);

    g = addExtraction(g, { terms: ["터널"], characters: [], termLines: { 터널: 8 } }, "6").glossary;
    expect(g.terms.find((t) => t.source === "터널")?.refs).toHaveLength(2);
    expect(allWords(g).find((w) => w.source === "터널")?.refs).toHaveLength(2);
    expect(() => parseGlossary(JSON.parse(JSON.stringify(g)))).not.toThrow();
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
  it("取票多的一邊；沒票或平手是不明", () => {
    expect(computeGender({ male: 0, female: 0 })).toBe("unknown");
    expect(computeGender({ male: 2, female: 0 })).toBe("male");
    expect(computeGender({ male: 0, female: 1 })).toBe("female");
    expect(computeGender({ male: 1, female: 1 })).toBe("unknown");
    expect(computeGender({ male: 5, female: 60 })).toBe("female");
    expect(computeGender({ male: 3, female: 2 })).toBe("male");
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
  it("記錄每一章完成的階段，全部完成才算完成", () => {
    let g = emptyGlossary();
    expect(completedStages(g, "1")).toEqual([]);
    expect(isChapterDone(g, "1")).toBe(false);

    g = markStage(g, "1", "translate-terms");
    g = markStage(g, "1", "extract-names");
    g = markStage(g, "1", "extract-names");
    expect(completedStages(g, "1")).toEqual(["extract-names", "translate-terms"]);

    g = markStage(markStage(g, "1", "classify"), "1", "merge");
    expect(isChapterDone(g, "1")).toBe(false);
    g = markStage(markStage(g, "1", "extract-terms"), "1", "translate-names");
    expect(isChapterDone(g, "1")).toBe(true);
    expect(isChapterDone(g, "2")).toBe(false);
  });
});

describe("男女票都有（例如性轉換的角色）", () => {
  it("取票多的一邊；之後的票改變多寡時跟著變", () => {
    let g = sample();
    g = addGenderVote(g, "p1", "male", { chapter: "1", quote: "그는 웃었다." });
    g = addGenderVote(g, "p1", "female", { chapter: "3", quote: "그녀는 웃었다." });
    expect(g.characters[0]?.gender).toBe("unknown");
    g = addGenderVote(g, "p1", "female", { chapter: "4", quote: "그녀가 갔다." });
    expect(g.characters[0]?.gender).toBe("female");
  });

  it("合併後票數加總，性別取票多的一邊", () => {
    let g = sample();
    g = addGenderVote(g, "p1", "male", { chapter: "1", quote: "그는 웃었다." });
    g = addGenderVote(g, "p3", "female", { chapter: "2", quote: "그녀는 웃었다." });
    g = addGenderVote(g, "p3", "female", { chapter: "2", quote: "그녀가 갔다." });
    const merged = mergeCharacters(g, ["p1", "p3"]);
    expect(merged.glossary.characters.find((c) => c.id === "p1")?.gender).toBe("female");
  });

  it("舊檔裡男女票都有而被定為不明的角色，讀入時改成取票多的一邊；已經是男或女的不動", () => {
    const g = sample();
    const old = {
      ...g,
      characters: g.characters.map((c, i) => ({
        ...c,
        gender: i === 0 ? "unknown" : "male",
        genderVotes: i === 0 ? { male: 5, female: 60 } : { male: 0, female: 3 },
      })),
    };
    const parsed = parseGlossary(old);
    expect(parsed.characters[0]?.gender).toBe("female");
    expect(parsed.characters[1]?.gender).toBe("male");
  });

  it("舊版的性別判斷欄位仍能讀入，但不影響性別", () => {
    const g = addGenderVote(sample(), "p1", "male", { chapter: "1", quote: "그는 웃었다." });
    const old = {
      ...g,
      characters: g.characters.map((c) =>
        c.id === "p1" ? { ...c, genderJudgment: { gender: "female", note: "舊的說明", votes: { male: 1, female: 0 } } } : c,
      ),
    };
    const parsed = parseGlossary(old);
    expect(parsed.characters[0]?.genderJudgment?.note).toBe("舊的說明");
    expect(addGenderVote(parsed, "p1", "male", { chapter: "2", quote: "그가 갔다." }).characters[0]?.gender).toBe("male");
  });
});

describe("demoteToTerm：翻人名時發現不是人名", () => {
  it("把叫法從角色拿掉、改成術語（保留第一次出現的章與出處）；角色沒有叫法了就刪掉", () => {
    let g = emptyGlossary();
    g = addExtraction(g, { terms: [], characters: ["나현이", "콘"] }, "1").glossary;
    const before = g.characters.length;
    const moved = demoteToTerm(g, "콘");
    expect(moved.applied).toBe(true);
    expect(moved.glossary.characters.some((c) => c.forms.some((f) => f.source === "콘"))).toBe(false);
    expect(moved.glossary.terms).toEqual([{ source: "콘", firstChapter: "1" }]);
    expect(moved.glossary.characters.length).toBe(before - 1); // 콘 自己一個角色，沒有叫法了就整個刪掉
    expect(parseGlossary(moved.glossary)).toBeTruthy();
  });

  it("角色還有別的叫法時只拿掉那一個；已經有譯名的、不存在的、已經是術語的都不動", () => {
    let g = emptyGlossary();
    g = addExtraction(g, { terms: [], characters: ["나현이", "나현"] }, "1").glossary;
    const merged = mergeCharacters(g, ["p1", "p2"]);
    expect(merged.refused).toBeUndefined();
    g = merged.glossary;
    g = demoteToTerm(g, "나현").glossary;
    expect(g.characters).toHaveLength(1);
    expect(g.characters[0]?.forms.map((f) => f.source)).toEqual(["나현이"]);

    g = setTranslation(g, "나현이", "娜賢").glossary;
    expect(demoteToTerm(g, "나현이").applied).toBe(false); // 已有譯名
    expect(demoteToTerm(g, "없는말").applied).toBe(false);
    expect(demoteToTerm(g, "나현").applied).toBe(false); // 已經是術語
  });
});
