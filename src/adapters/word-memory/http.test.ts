import { describe, expect, it } from "vitest";
import { WordMemoryError } from "../../ports/word-memory";
import { createHttpWordMemory } from "./http";

interface Sent {
  url: string;
  method: string;
  body: any;
}

function fakeFetch(respond: (sent: Sent) => { status?: number; body: unknown } | Error) {
  const sent: Sent[] = [];
  const impl = (async (url: unknown, init?: RequestInit) => {
    const record = { url: String(url), method: init?.method ?? "GET", body: JSON.parse(String(init?.body ?? "null")) };
    sent.push(record);
    const answer = respond(record);
    if (answer instanceof Error) throw answer;
    const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(text, { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { impl, sent };
}

describe("前文記憶（HTTP）", () => {
  it("登記：分批送出，key、order、source 原樣帶過去；小說 id 編碼進網址", async () => {
    const { impl, sent } = fakeFetch(() => ({ body: { received: 2, computed: 2, total: 2 } }));
    const memory = createHttpWordMemory({ baseUrl: "http://m/", fetch: impl, batchSize: 2 });
    await memory.remember("novel a", [
      { key: "c1#0", order: [0, 0], source: "가" },
      { key: "c1#1", order: [0, 1], source: "나" },
      { key: "c2#0", order: [1, 0], source: "다" },
    ]);
    expect(sent.map((s) => [s.method, s.url, s.body.paragraphs.length])).toEqual([
      ["PUT", "http://m/novels/novel%20a/paragraphs", 2],
      ["PUT", "http://m/novels/novel%20a/paragraphs", 1],
    ]);
    expect(sent[0]?.body.paragraphs[1]).toEqual({ key: "c1#1", order: [0, 1], source: "나" });
  });

  it("查詢：送出段落、位置、要扣掉的詞；回傳跟段落一一對應", async () => {
    const { impl, sent } = fakeFetch(() => ({
      body: {
        results: [
          [{ word: "레벨", start: 0, end: 2, hits: [{ key: "c1#0", similarity: 0.93 }] }],
          [],
        ],
      },
    }));
    const memory = createHttpWordMemory({ baseUrl: "http://m", fetch: impl });
    const result = await memory.lookup("n", { sources: ["레벨 디자인", "……"], before: [1, 4], excludeWords: ["나현이"], top: 3 });
    expect(sent[0]).toEqual({
      url: "http://m/novels/n/lookup",
      method: "POST",
      body: { sources: ["레벨 디자인", "……"], before: [1, 4], excludeWords: ["나현이"], top: 3 },
    });
    expect(result).toEqual([[{ word: "레벨", hits: [{ key: "c1#0", similarity: 0.93 }] }], []]);
  });

  it("沒有要查的段落就不呼叫", async () => {
    const { impl, sent } = fakeFetch(() => ({ body: {} }));
    const memory = createHttpWordMemory({ baseUrl: "http://m", fetch: impl });
    expect(await memory.lookup("n", { sources: [], before: [0, 0], excludeWords: [] })).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("連不上、非 2xx、回應格式不對都丟 WordMemoryError", async () => {
    const down = createHttpWordMemory({ baseUrl: "http://m", fetch: fakeFetch(() => new Error("ECONNREFUSED")).impl });
    await expect(down.remember("n", [{ key: "a", order: [0, 0], source: "x" }])).rejects.toMatchObject({
      name: "WordMemoryError",
      kind: "unavailable",
    });

    const failing = createHttpWordMemory({ baseUrl: "http://m", fetch: fakeFetch(() => ({ status: 500, body: { error: "boom" } })).impl });
    const error = await failing.lookup("n", { sources: ["x"], before: [0, 0], excludeWords: [] }).catch((e) => e);
    expect(error).toBeInstanceOf(WordMemoryError);
    expect(error.message).toContain("500");

    const wrongCount = createHttpWordMemory({ baseUrl: "http://m", fetch: fakeFetch(() => ({ body: { results: [] } })).impl });
    await expect(wrongCount.lookup("n", { sources: ["x"], before: [0, 0], excludeWords: [] })).rejects.toMatchObject({
      kind: "invalid-response",
    });

    const notJson = createHttpWordMemory({ baseUrl: "http://m", fetch: fakeFetch(() => ({ body: "<html>" })).impl });
    await expect(notJson.lookup("n", { sources: ["x"], before: [0, 0], excludeWords: [] })).rejects.toMatchObject({
      kind: "invalid-response",
    });
  });
});
