import { z } from "zod";
import { type LookupArgs, type MemoryParagraph, type WordLookup, type WordMemory, WordMemoryError } from "../../ports/word-memory";

// 前文記憶的 HTTP 實作：呼叫 sidecar/server.py（Kiwi 切詞 + BGE 詞向量）。

export interface HttpWordMemoryOptions {
  baseUrl: string;
  /** 單次請求的逾時。第一次登記整部作品的前文時要算很多段，給長一點 */
  timeoutMs?: number;
  /** 一次登記最多送幾段（太多會讓單次請求很久） */
  batchSize?: number;
  /** 測試用：取代全域 fetch */
  fetch?: typeof fetch;
}

const lookupResponseSchema = z.object({
  results: z.array(
    z.array(
      z.object({
        word: z.string().min(1),
        hits: z.array(z.object({ key: z.string(), similarity: z.number() })).min(1),
      }),
    ),
  ),
});

export function createHttpWordMemory(options: HttpWordMemoryOptions): WordMemory {
  const base = options.baseUrl.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 600_000;
  const batchSize = options.batchSize ?? 200;

  async function call(method: "PUT" | "POST", path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new WordMemoryError(`前文記憶服務連不上（${base}）：${error instanceof Error ? error.message : String(error)}`, "unavailable", {
        cause: error,
      });
    }
    const text = await response.text();
    if (!response.ok) {
      throw new WordMemoryError(`前文記憶服務回應 ${response.status}：${text.slice(0, 300)}`, "unavailable");
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new WordMemoryError("前文記憶服務的回應不是 JSON", "invalid-response", { cause: error });
    }
  }

  const novelPath = (novelId: string) => `/novels/${encodeURIComponent(novelId)}`;

  return {
    async remember(novelId: string, paragraphs: readonly MemoryParagraph[]): Promise<void> {
      for (let i = 0; i < paragraphs.length; i += batchSize) {
        const batch = paragraphs.slice(i, i + batchSize).map((p) => ({ key: p.key, order: [...p.order], source: p.source }));
        await call("PUT", `${novelPath(novelId)}/paragraphs`, { paragraphs: batch });
      }
    },

    async lookup(novelId: string, args: LookupArgs): Promise<WordLookup[][]> {
      if (args.sources.length === 0) return [];
      const json = await call("POST", `${novelPath(novelId)}/lookup`, {
        sources: args.sources,
        before: [...args.before],
        excludeWords: args.excludeWords,
        ...(args.top !== undefined && { top: args.top }),
      });
      const parsed = lookupResponseSchema.safeParse(json);
      if (!parsed.success || parsed.data.results.length !== args.sources.length) {
        throw new WordMemoryError("前文記憶服務的回應格式不對", "invalid-response");
      }
      return parsed.data.results.map((words) => words.map((w) => ({ word: w.word, hits: w.hits })));
    },
  };
}
