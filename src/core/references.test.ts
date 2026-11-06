import { describe, expect, it } from "vitest";
import type { Word } from "./glossary";
import { DEFAULT_REFERENCES, ORIGINAL_REFERENCES, chunkTermsFor, componentIssues, relatedFor } from "./references";

type T = Word & { translation: string };
const term = (source: string, translation: string): T => ({ source, kind: "term", translation });
const person = (source: string, translation: string, characterId: string): T => ({ source, kind: "person", translation, characterId });

const translated: T[] = [
  term("갤러리", "版"),
  term("연애 갤러리", "戀愛版"),
  term("갤", "論壇"),
  term("학생회", "學生會"),
  person("메기", "美基", "p13"),
  person("백나현", "白羅炫", "p9"),
];

describe("relatedFor", () => {
  it("原本的規則：術語只用 2 字配對，갤 系列配不到", () => {
    expect(relatedFor({ source: "갤질", kind: "term" }, translated, ORIGINAL_REFERENCES)).toEqual([]);
    expect(relatedFor({ source: "연애갤", kind: "term" }, translated, ORIGINAL_REFERENCES).map((w) => w.source)).toEqual(["연애 갤러리"]);
  });

  it("術語 1 字配對：只要共用一個字就算", () => {
    const sources = relatedFor({ source: "백룸", kind: "term" }, translated, { ...ORIGINAL_REFERENCES, termMinShared: 1 }).map((w) => w.source);
    expect(sources).toEqual(["백나현"]);
  });

  it("包含關係：갤질 ⊃ 갤、메기갤 ⊃ 갤與메기", () => {
    const s = { ...ORIGINAL_REFERENCES, containment: true };
    expect(relatedFor({ source: "갤질", kind: "term" }, translated, s).map((w) => w.source)).toEqual(["갤"]);
    expect(relatedFor({ source: "메기갤", kind: "term" }, translated, s).map((w) => w.source)).toEqual(["갤", "메기"]);
    expect(relatedFor({ source: "갤", kind: "term" }, translated, s).map((w) => w.source)).toEqual(["갤러리", "연애 갤러리"]);
  });

  it("人名不受術語規則影響，同角色的叫法排除", () => {
    const s = { ...ORIGINAL_REFERENCES, termMinShared: 1, containment: true };
    expect(relatedFor({ source: "나현", kind: "person", characterId: "p9" }, translated, s)).toEqual([]);
    expect(relatedFor({ source: "나현", kind: "person", characterId: "p1" }, translated, s).map((w) => w.source)).toEqual(["백나현"]);
  });

  it("上限：留分數高的（包含關係優先），輸出維持詞表順序", () => {
    const s = { ...ORIGINAL_REFERENCES, termMinShared: 1, containment: true, maxRelated: 1 };
    expect(relatedFor({ source: "갤질", kind: "term" }, translated, s).map((w) => w.source)).toEqual(["갤"]);
  });
});

describe("預設（設計 D）", () => {
  it("包含關係與小塊已譯術語都開啟", () => {
    expect(relatedFor({ source: "갤질", kind: "term" }, translated).map((w) => w.source)).toEqual(["갤"]);
    expect(chunkTermsFor("갤러리에서", translated).map((w) => w.source)).toEqual(["갤러리", "갤"]);
    expect(DEFAULT_REFERENCES).toMatchObject({ containment: true, chunkTerms: true, maxRelated: 10, maxChunkTerms: 30 });
  });
});

describe("chunkTermsFor", () => {
  it("關閉時不附；開啟時只附原文裡出現的已譯術語，長的優先", () => {
    const text = "연애 갤러리에서 갤질하다가 학생회 얘기";
    expect(chunkTermsFor(text, translated, ORIGINAL_REFERENCES)).toEqual([]);
    const on = { ...ORIGINAL_REFERENCES, chunkTerms: true };
    expect(chunkTermsFor(text, translated, on).map((w) => w.source)).toEqual(["갤러리", "연애 갤러리", "갤", "학생회"]);
    expect(chunkTermsFor(text, translated, { ...on, maxChunkTerms: 1 }).map((w) => w.source)).toEqual(["연애 갤러리"]);
  });
});

describe("componentIssues", () => {
  it("包含已譯術語、但譯名沒沿用的列出來", () => {
    const issues = componentIssues([term("갤", "論壇"), term("갤질", "逛圖板"), term("갤주", "論壇主"), term("갤러리", "版")]);
    expect(issues.map((i) => `${i.source}⊃${i.component}`)).toEqual(["갤질⊃갤", "갤러리⊃갤"]);
  });
});
