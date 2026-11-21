import { readFile, rm } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedAnswer, stepFromSchemaKeys } from "../testing/scripted-model";
import { createTempNovels } from "../testing/temp-novels";
import { composeApp } from "./compose";
import { type Env, parseEnv } from "./env";

/**
 * 端到端：真的 HTTP 伺服器（本專案的 API）→ 真的 OpenRouter adapter
 * → 本機假的 OpenRouter 伺服器。除了 OpenRouter 本身，全部是真實程式（包含真正的 prompt 檔）。
 */

interface Received {
  headers: IncomingMessage["headers"];
  body: Record<string, any>;
  step: string;
}

type Responder = (res: ServerResponse, received: Received) => void;

class FakeOpenRouter {
  readonly received: Received[] = [];
  /** 依序取用的特殊回應（用完後回到預設的劇本）。回傳 undefined 代表用預設。 */
  overrides: (Responder | undefined)[] = [];
  private server: Server;
  url = "";

  constructor() {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const keys = Object.keys(body.response_format?.json_schema?.schema?.properties ?? {});
      // 人名和術語的譯名步驟輸出格式一樣，從清單的標示分辨
      const user = (body.messages ?? []).find((m: { role: string }) => m.role === "user")?.content ?? "";
      const byKeys = stepFromSchemaKeys(keys);
      const step = byKeys === "translate-names" && String(user).includes("（術語）") ? "translate-terms" : byKeys;
      const received: Received = { headers: req.headers, body, step };
      const index = this.received.push(received) - 1;
      const override = this.overrides[index];
      if (override) return override(res, received);
      this.script(res, received);
    });
  }

  /** 預設：依步驟給出合理的答案 */
  private script: Responder = (res, received) => {
    const user = received.body.messages.find((m: { role: string }) => m.role === "user").content as string;
    const answer = scriptedAnswer(received.step as never, { messages: [{ role: "user", content: user }] });
    completion(answer)(res, received);
  };

  async start() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/api/v1`;
  }
  async stop() {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }
  steps() {
    return this.received.map((r) => r.step);
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Responder => (res) => {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
};

const completion = (content: unknown): Responder =>
  json(200, {
    model: "test/model",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(content) } }],
    usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } },
  });

/** 假伺服器依 schema 欄位判斷的步驟名稱 → 階段名稱 */
function stageName(step: string): string {
  return ({ "classify-characters": "classify", "merge-characters": "merge" } as Record<string, string>)[step] ?? step;
}

let fake: FakeOpenRouter;
let novelsDir: string;
let api: { close: () => void; base: string } | undefined;

async function startApi(overrides: Record<string, string> = {}) {
  const env: Env = parseEnv({
    OPENROUTER_API_KEY: "test-key",
    OPENROUTER_MODEL: "test/model",
    OPENROUTER_BASE_URL: fake.url,
    NOVELS_DIR: novelsDir,
    PROMPTS_DIR: path.resolve("prompts"),
    ...overrides,
  });
  const app = await composeApp(env);
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  api = { close: () => server.close(), base: `http://127.0.0.1:${port}` };
}

beforeEach(async () => {
  fake = new FakeOpenRouter();
  await fake.start();
  novelsDir = await createTempNovels();
});
afterEach(async () => {
  api?.close();
  api = undefined;
  await fake.stop();
  await rm(novelsDir, { recursive: true, force: true });
});

const process = (chapter = "c1") =>
  fetch(`${(api as NonNullable<typeof api>).base}/novels/novel-a/chapters/${chapter}/process`, { method: "POST" });

describe("端到端：整條流程", () => {
  it("兩章依序跑完：送給 OpenRouter 的請求正確、詞表寫進磁碟、歸組與譯名接得起來", async () => {
    await startApi();
    expect((await process("c1")).status).toBe(200);
    const second = await process("c2");
    expect(second.status).toBe(200);
    const report = await second.json();
    expect(report.classify.merges).toEqual([{ ids: ["p1", "p2"], merged: "p1" }]);
    expect(report.usage.cachedInputTokens).toBeGreaterThan(0);

    // 各步驟依序發出請求；每章 提取人名 → 提取術語 → (分類) → 合併 → 人名譯名 → 術語譯名
    expect(fake.steps()).toEqual([
      "extract-names", "extract-terms", "merge-characters", "translate-names", "translate-terms", // 第 1 章
      "extract-names", "extract-terms", "classify-characters", "merge-characters", "translate-names", // 第 2 章（沒有新術語）
    ]);

    // 請求內容
    const first = fake.received[0] as Received;
    expect(first.headers.authorization).toBe("Bearer test-key");
    expect(first.body.model).toBe("test/model");
    expect(first.body.max_tokens).toBe(32768);
    expect(first.body.temperature).toBe(0);
    expect(first.body.reasoning).toEqual({ effort: "high" });
    expect(first.body.cache_control).toEqual({ type: "ephemeral" });
    expect(first.body.response_format.json_schema.strict).toBe(true);
    expect(first.body.provider).toEqual({ require_parameters: true });

    // 每個步驟用的是各自真正的 prompt 檔
    const systemOf = (step: string) =>
      fake.received.find((r) => r.step === step)?.body.messages[0].content as string;
    expect(systemOf("extract-names")).toContain("人名表");
    expect(systemOf("extract-terms")).toContain("術語表");
    expect(systemOf("classify-characters")).toContain("候選角色");
    expect(systemOf("merge-characters")).toContain("性別");
    expect(systemOf("translate-names")).toContain("被收進人名表的詞");
    expect(systemOf("translate-terms")).toContain("還沒有譯名的術語");

    // 翻譯請求帶有同角色已翻譯的叫法
    const lastTranslate = fake.received.at(-1)?.body.messages[1].content as string;
    expect(lastTranslate).toContain("同一角色的其他叫法：나현이→娜賢");

    // 呼叫紀錄：每一次送給 OpenRouter 的內容都有留下，而且與假伺服器實際收到的完全一致
    const base = (api as NonNullable<typeof api>).base;
    const stages = ["extract-names", "extract-terms", "classify", "merge", "translate-names", "translate-terms"] as const;
    const recorded = (
      await Promise.all(
        ["c1", "c2"].flatMap((chapter) =>
          stages.map(async (stage) => {
            const res = await fetch(`${base}/novels/novel-a/chapters/${chapter}/stages/${stage}/trace`);
            return ((await res.json()) as { entries: any[] }).entries.map((e) => ({ chapter, ...e }));
          }),
        ),
      )
    ).flat();
    expect(recorded).toHaveLength(fake.received.length); // 一次呼叫一筆，沒有漏、沒有多

    for (const [i, received] of fake.received.entries()) {
      const wire = received.body.messages as { role: string; content: string }[];
      const entry = recorded.find(
        (e) => e.request.messages[0]?.content === wire.find((m) => m.role === "user")?.content && e.stage === stageName(received.step),
      );
      expect(entry, `第 ${i + 1} 個請求應該有紀錄`).toBeDefined();
      expect(entry.request.system).toBe(wire.find((m) => m.role === "system")?.content); // 真正的 prompt 檔內容
      expect(entry.profile).toMatchObject({ id: received.step, model: "test/model", options: { maxTokens: 32768, reasoning: { effort: "high" } } });
      expect(entry.response.usage.inputTokens).toBe(120);
      expect(JSON.stringify(entry.profile)).not.toContain("test-key"); // 紀錄裡沒有金鑰
    }

    // 翻譯那次的紀錄裡看得到「同一角色已有的譯名」這個參考
    const tracedTranslate = recorded.filter((e) => e.stage === "translate-names" && e.chapter === "c2").at(-1);
    expect(tracedTranslate.request.messages[0].content).toContain("同一角色的其他叫法：나현이→娜賢");
    expect(tracedTranslate.unit).toEqual({ index: 0, total: 1 });

    // 磁碟上的詞表與透過 HTTP 讀回的一致
    const saved = JSON.parse(await readFile(path.join(novelsDir, "novel-a", "glossary.json"), "utf8"));
    expect(saved.characters).toHaveLength(1);
    expect(saved.characters[0]).toMatchObject({
      gender: "female",
      forms: [
        { source: "나현이", translation: "娜賢" },
        { source: "백나현", translation: "白娜賢" },
      ],
    });
    const viaHttp = await (await fetch(`${(api as NonNullable<typeof api>).base}/novels/novel-a/glossary`)).json();
    expect(viaHttp).toEqual(saved);
  });
});

describe("端到端：供應商的各種回應", () => {
  it("429（帶 Retry-After）時 middleware 重試後成功", async () => {
    fake.overrides = [
      json(429, { error: { code: 429, message: "slow", metadata: { error_type: "rate_limit_exceeded" } } }, { "retry-after": "0" }),
    ];
    await startApi();
    expect((await process("c1")).status).toBe(200);
    expect(fake.steps().slice(0, 2)).toEqual(["extract-names", "extract-names"]);
  });

  it("壞掉的 JSON：重試用盡後 502，指出是哪個階段", async () => {
    const bad = json(200, { model: "m", choices: [{ finish_reason: "stop", message: { content: "不是 JSON" } }] });
    fake.overrides = [bad, bad, bad];
    await startApi();

    const res = await process("c1");
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatchObject({ code: "llm_schema_validation", stage: "extract-names", unit: 0 });
    expect(fake.received).toHaveLength(3); // profile 的 maxAttempts
  }, 30_000);

  it("額度不足（402）不重試；失敗後重跑會從失敗的階段繼續", async () => {
    // 前三個請求（第 1 章的 提取人名、提取術語、合併）之後，人名譯名階段遇到 402
    fake.overrides = [
      undefined,
      undefined,
      undefined,
      json(402, { error: { code: 402, message: "no credits", metadata: { error_type: "payment_required" } } }),
    ];
    await startApi();

    const failed = await process("c1");
    expect(failed.status).toBe(502);
    expect((await failed.json()).error).toMatchObject({ code: "llm_quota", stage: "translate-names" });
    expect(fake.steps()).toEqual(["extract-names", "extract-terms", "merge-characters", "translate-names"]); // 沒有重試

    const retried = await process("c1");
    expect(retried.status).toBe(200);
    expect((await retried.json()).alreadyCompleted).toEqual(["extract-names", "extract-terms", "classify", "merge"]);
  });

  it("金鑰無效（401）→ llm_auth，不重試", async () => {
    fake.overrides = [json(401, { error: { code: 401, message: "bad key", metadata: { error_type: "authentication" } } })];
    await startApi();
    const res = await process("c1");
    expect((await res.json()).error.code).toBe("llm_auth");
    expect(fake.received).toHaveLength(1);
  });
});

describe("啟動檢查", () => {
  it("缺少必要的環境變數時，列出所有問題", () => {
    expect(() => parseEnv({})).toThrow(/OPENROUTER_API_KEY[\s\S]*OPENROUTER_MODEL/);
  });

  it("預設值：只綁本機、port 3000、reasoning 用的大額度", () => {
    const env = parseEnv({ OPENROUTER_API_KEY: "k", OPENROUTER_MODEL: "m" });
    expect(env).toMatchObject({ HOST: "127.0.0.1", PORT: 3000, EXTRACT_MAX_TOKENS: 32768 });
  });

  it("缺任何一個步驟的 prompt 檔時，組裝階段就失敗", async () => {
    await expect(
      composeApp(parseEnv({ OPENROUTER_API_KEY: "k", OPENROUTER_MODEL: "m", PROMPTS_DIR: path.join(novelsDir, "no-prompts") })),
    ).rejects.toThrow("prompt");
  });

  it("模型使用 ~ 別名時，請求會被拒絕且不會送出", async () => {
    await startApi({ OPENROUTER_MODEL: "~anthropic/claude-sonnet-latest" });
    const res = await process("c1");
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("llm_invalid_request");
    expect(fake.received).toHaveLength(0);
  });
});
