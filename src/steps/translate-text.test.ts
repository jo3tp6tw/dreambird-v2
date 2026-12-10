import { describe, expect, it } from "vitest";
import type { IndexedItem } from "../core/chunk";
import { type Glossary, emptyGlossary } from "../core/glossary";
import { LlmError } from "../ports/llm";
import { type SelectArgs, type Verifier, VerifierError } from "../ports/verifier";
import { createFakeModel } from "../testing/fake-model";
import {
  MisalignedOutputError,
  UntranslatedOutputError,
  buildTranslateTextMessage,
  contextAfter,
  contextBefore,
  findInconsistencies,
  isUntranslatedKorean,
  takeWithin,
  translateTextChunk,
  verifyLines,
} from "./translate-text";

const glossary: Glossary = {
  ...emptyGlossary(),
  terms: [{ source: "상태창", translation: "狀態視窗", firstChapter: "c1" }],
  characters: [
    {
      id: "p1",
      forms: [
        { source: "나현이", translation: "娜賢", firstChapter: "c1" },
        { source: "백나현", firstChapter: "c2" },
      ],
      gender: "female",
      genderVotes: { male: 0, female: 1 },
      genderEvidence: [],
    },
  ],
};

const entries: IndexedItem[] = [
  { index: 4, item: { paragraph: "나현이는 형을 불렀다." } },
  { index: 5, item: { skip: "***" } },
  { index: 6, item: { paragraph: "상태창이 열렸다. 칼을 들었다." } },
];

describe("翻譯：前後文的範圍", () => {
  it("由近到遠取，累計不超過上限；最近的一段一定取", () => {
    expect(takeWithin(["aa", "bbb", "c"], (s) => s.length, 5)).toEqual(["aa", "bbb"]);
    expect(takeWithin(["aa", "bbb", "c"], (s) => s.length, 4)).toEqual(["aa"]);
    expect(takeWithin(["aaaaaa", "b"], (s) => s.length, 3)).toEqual(["aaaaaa"]); // 第一段自己就超過，還是取
    expect(takeWithin([], (s: string) => s.length, 3)).toEqual([]);
  });

  it("前文取最靠近小塊的那幾段，順序維持原本的；以原文字數計", () => {
    const translated = [
      { source: "가가가가", translation: "一" },
      { source: "나나나", translation: "二" },
      { source: "다다", translation: "三" },
    ];
    expect(contextBefore(translated, 5)).toEqual([
      { source: "나나나", translation: "二" },
      { source: "다다", translation: "三" },
    ]);
    expect(contextBefore(translated, 100)).toEqual(translated);
    expect(contextBefore([], 100)).toEqual([]);
  });

  it("後文從小塊後面第一段開始取", () => {
    expect(contextAfter(["가가", "나나나", "다"], 5)).toEqual(["가가", "나나나"]);
    expect(contextAfter(["가가", "나나나", "다"], 3)).toEqual(["가가"]);
  });
});

describe("翻譯：輸入", () => {
  it("帶視角、詞表、前文、後文、段落編號；後文放在要翻譯的文本前面", () => {
    const message = buildTranslateTextMessage({
      glossary,
      entries,
      pov: [
        { start: 0, person: "first", narrator: "백나현" },
        { start: 6, person: "third", viewpoint: null },
      ],
      previous: [{ source: "앞 문장", translation: "前一句" }],
      following: ["뒤 문장 하나", "뒤 문장 둘"],
    });
    // 叫法反查目前的角色：백나현 還沒有譯名，性別來自角色
    expect(message).toContain("[4]～[5]：第一人称，「我」是 백나현（尚无译名，性别：女（推测））");
    expect(message).toContain("[6]～[6]：第三人称，没有固定跟着某个角色");
    expect(message).toContain("人名：나현이→娜賢（性别：女（推测））");
    expect(message).toContain("术语：상태창→狀態視窗");
    expect(message).toContain("【前文（已翻译，只供参考，不要输出）】\n原文：앞 문장\n译文：前一句");
    expect(message).toContain("【后文（还没翻译，只供参考，不要翻译、不要输出）】\n뒤 문장 하나\n\n뒤 문장 둘");
    expect(message).toContain("[4] 나현이는 형을 불렀다.");
    expect(message).not.toContain("***");
    expect(message).not.toContain("本章");
    expect(message.indexOf("【后文")).toBeLessThan(message.indexOf("【要翻译的文本】"));
    expect(message.endsWith("[6] 상태창이 열렸다. 칼을 들었다.")).toBe(true);
  });

  it("沒有前文、後文時那兩段不出現；詞表只看要翻譯的文本", () => {
    const g: Glossary = { ...glossary, terms: [...glossary.terms, { source: "뒤", translation: "後", firstChapter: "c1" }] };
    const message = buildTranslateTextMessage({ glossary: g, entries, pov: [], previous: [], following: [] });
    expect(message).not.toContain("【前文");
    expect(message).not.toContain("【后文");
    expect(message).not.toContain("뒤→後");
  });
});

describe("翻譯：檢查", () => {
  it("段落要剛好對上", () => {
    expect(verifyLines([{ index: 6, text: " B " }, { index: 4, text: "A" }], [4, 6])).toEqual([
      { index: 4, text: "A" },
      { index: 6, text: "B" },
    ]);
    expect(() => verifyLines([{ index: 4, text: "A" }], [4, 6])).toThrow(MisalignedOutputError);
    expect(() => verifyLines([{ index: 4, text: "A" }, { index: 6, text: "B" }, { index: 7, text: "C" }], [4, 6])).toThrow(
      MisalignedOutputError,
    );
    expect(() => verifyLines([{ index: 4, text: "A" }, { index: 6, text: " " }], [4, 6])).toThrow(MisalignedOutputError);
  });

  it("漏翻韓文判斷", () => {
    expect(isUntranslatedKorean("오늘은 그냥 청소나 하는 걸로.", "오늘은 그냥 청소나 하는 걸로.")).toBe(true);
    expect(isUntranslatedKorean("오늘은 그냥 청소나 하는 걸로.", "今天就隨便打掃一下吧。")).toBe(false);
    expect(isUntranslatedKorean("나현이는 형을 불렀다. 오늘은 그냥 청소나 하는 걸로.", "娜賢叫了大哥。오늘은 그냥 청소나 하는 걸로.")).toBe(true);
    expect(isUntranslatedKorean("...", "...")).toBe(false);
  });

  it("一致性：原文有詞表的詞，譯文沒有用它的譯名", () => {
    const found = findInconsistencies(glossary, "나현이는 상태창을 봤다. 칼.", "娜賢看了狀態欄。刀。");
    expect(found).toEqual([{ source: "상태창", expected: "狀態視窗", kind: "glossary" }]);
  });

  it("一致性：詞表詞只出現在更長的詞表詞裡面時不算", () => {
    const g: Glossary = {
      ...emptyGlossary(),
      terms: [
        { source: "가나", translation: "甲乙", firstChapter: "c1" },
        { source: "가나 다라", translation: "丙丁", firstChapter: "c1" },
      ],
    };
    expect(findInconsistencies(g, "가나 다라 떴다.", "丙丁出來了嗎？")).toEqual([]);
    expect(findInconsistencies(g, "가나 다라. 가나가 왔다.", "丙丁。戊來了。")).toEqual([
      { source: "가나", expected: "甲乙", kind: "glossary" },
    ]);
  });
});

describe("翻譯：呼叫", () => {
  const input = { glossary, entries, pov: [], previous: [] };

  it("段落不對齊時重問一次", async () => {
    const model = createFakeModel([
      JSON.stringify({ lines: [{ index: 4, text: "娜賢叫了大哥。" }] }),
      JSON.stringify({
        lines: [
          { index: 4, text: "娜賢叫了大哥。" },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
    ]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, input);
    expect(model.calls).toHaveLength(2);
    expect(model.calls[0]?.meta?.step).toBe("translate-text");
    expect(result?.retries).toBe(1);
    expect(result?.lines.map((l) => l.index)).toEqual([4, 6]);
    expect(result?.inconsistencies).toEqual([]);
    expect(result?.usage.inputTokens).toBe(2);
  });

  it("重問後還是不對齊就失敗", async () => {
    const model = createFakeModel([JSON.stringify({ lines: [] })]);
    await expect(translateTextChunk({ model, systemPrompt: "S" }, input)).rejects.toThrow(MisalignedOutputError);
    expect(model.calls).toHaveLength(2);
  });

  it("譯文漏翻韓文時重問一次，仍漏翻則失敗", async () => {
    const model = createFakeModel([
      JSON.stringify({
        lines: [
          { index: 4, text: "나현이는 형을 불렀다." },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
      JSON.stringify({
        lines: [
          { index: 4, text: "娜賢叫了大哥。" },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
    ]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, input);
    expect(model.calls).toHaveLength(2);
    expect(result?.retries).toBe(1);
    expect(result?.lines[0]?.text).toBe("娜賢叫了大哥。");

    const alwaysUntranslated = createFakeModel([
      JSON.stringify({
        lines: [
          { index: 4, text: "나현이는 형을 불렀다." },
          { index: 6, text: "狀態視窗打開了。她拿起菜刀。" },
        ],
      }),
    ]);
    await expect(translateTextChunk({ model: alwaysUntranslated, systemPrompt: "S" }, input)).rejects.toThrow(
      UntranslatedOutputError,
    );
    expect(alwaysUntranslated.calls).toHaveLength(2);
  });

  it("只有 skip 的小塊不呼叫", async () => {
    const model = createFakeModel(["{}"]);
    const result = await translateTextChunk({ model, systemPrompt: "S" }, { ...input, entries: [{ index: 5, item: { skip: 1 } }] });
    expect(result).toBeUndefined();
    expect(model.calls).toHaveLength(0);
  });
});

describe("翻譯：翻多份再挑", () => {
  const input = { glossary, entries, pov: [], previous: [] };
  const good = (text: string) => JSON.stringify({ lines: [{ index: 4, text }, { index: 6, text: "狀態視窗打開了。" }] });
  const misaligned = JSON.stringify({ lines: [] });

  function setup(replies: Parameters<typeof createFakeModel>[0], answer: { index: number } | Error = { index: 1 }) {
    const asked: SelectArgs[] = [];
    const model = createFakeModel(replies);
    const verifier: Verifier = {
      async select(args) {
        asked.push(args);
        if (answer instanceof Error) throw answer;
        return { index: answer.index, scores: args.candidates.map((_, i) => (i === answer.index ? 0.9 : 0.1)) };
      },
    };
    return { asked, model, deps: { model, systemPrompt: "S", bestOf: { verifier, criterion: "標準" } } };
  }

  it("翻三份，採用 verifier 選的；verifier 看得到原文、參考資料與標準", async () => {
    const { asked, model, deps } = setup([good("甲"), good("乙"), good("丙")]);
    const result = await translateTextChunk(deps, input);
    expect(model.calls).toHaveLength(3);
    expect(result?.lines[0]?.text).toBe("乙");
    expect(result?.usage.inputTokens).toBe(3);
    expect(result?.selection).toEqual({ candidates: 3, rejected: [], verdict: { index: 1, scores: [0.1, 0.9, 0.1] } });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.candidates[0]).toBe("[4] 甲\n[6] 狀態視窗打開了。");
    expect(asked[0]?.problem).toContain("[4] 나현이는 형을 불렀다.");
    expect(asked[0]?.problem).toContain("术语：상태창→狀態視窗");
    expect(Object.values(asked[0]?.criteria ?? {})).toEqual(["標準"]);
  });

  it("不合格的先淘汰（段落不對、格式不對），編號對應剩下的候選", async () => {
    const { asked, deps } = setup([misaligned, good("乙"), good("丙")]);
    const result = await translateTextChunk(deps, input);
    expect(asked[0]?.candidates).toHaveLength(2);
    expect(result?.lines[0]?.text).toBe("丙");
    expect(result?.selection?.rejected).toHaveLength(1);

    const broken = setup([new LlmError("不是 JSON", "schema_validation", "fake"), good("乙"), good("丙")]);
    expect((await translateTextChunk(broken.deps, input))?.lines[0]?.text).toBe("丙");
  });

  it("只剩一份或內容都一樣時不呼叫 verifier", async () => {
    const one = setup([misaligned, good("乙"), misaligned]);
    expect((await translateTextChunk(one.deps, input))?.lines[0]?.text).toBe("乙");
    expect(one.asked).toHaveLength(0);

    const same = setup([good("甲")]);
    const result = await translateTextChunk(same.deps, input);
    expect(same.asked).toHaveLength(0);
    expect(result?.selection).toEqual({ candidates: 1, rejected: [] });
  });

  it("整輪不合格就再來一輪，還是不行才失敗", async () => {
    const second = setup([misaligned, misaligned, misaligned, good("甲"), good("乙"), good("丙")]);
    const result = await translateTextChunk(second.deps, input);
    expect(result?.retries).toBe(1);
    expect(result?.lines[0]?.text).toBe("乙");

    const never = setup([misaligned]);
    await expect(translateTextChunk(never.deps, input)).rejects.toThrow(MisalignedOutputError);
    expect(never.model.calls).toHaveLength(6);
  });

  it("verifier 或連線出錯就失敗，不會自己選一份", async () => {
    const { deps } = setup([good("甲"), good("乙")], new VerifierError("壞了", "failed"));
    await expect(translateTextChunk(deps, input)).rejects.toThrow("壞了");

    const offline = setup([good("甲"), new LlmError("斷線", "network", "fake")]);
    await expect(translateTextChunk(offline.deps, input)).rejects.toThrow("斷線");
    expect(offline.model.calls).toHaveLength(2);
  });
});
