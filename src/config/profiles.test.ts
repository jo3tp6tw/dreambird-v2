import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { composeApp } from "./compose";
import { parseEnv } from "./env";
import { FLOW_PROFILES, applyOverrides, buildProfiles, findProfile, parseProfileOverrides } from "./profiles";

const defaults = () => buildProfiles({ model: "default/model", maxTokens: 1000 });

describe("每個步驟單獨設定", () => {
  it("預設：四個步驟各有自己的 profile，用同一個模型與設定", () => {
    const profiles = defaults();
    expect(profiles.map((p) => p.id)).toEqual(Object.values(FLOW_PROFILES));
    expect(new Set(profiles.map((p) => p.model))).toEqual(new Set(["default/model"]));
    expect(findProfile(profiles, "merge-characters").options).toMatchObject({ reasoning: { effort: "high" } });
  });

  it("只覆寫列出的步驟與欄位，沒列的沿用預設", () => {
    const profiles = applyOverrides(
      defaults(),
      parseProfileOverrides({
        "extract-names": { model: "big/model", maxTokens: 64000, reasoning: { effort: "medium" }, promptVariant: "claude", timeoutMs: 900000 },
        "translate-terms": { temperature: 0.7, reasoning: null, retry: { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 100 } },
      }),
    );
    const extract = findProfile(profiles, "extract-names");
    expect(extract).toMatchObject({ model: "big/model", promptVariant: "claude", timeoutMs: 900000 });
    expect(extract.options).toMatchObject({ maxTokens: 64000, reasoning: { effort: "medium" }, temperature: 0 });

    const translate = findProfile(profiles, "translate-terms");
    expect(translate.model).toBe("default/model");
    expect(translate.options).not.toHaveProperty("reasoning"); // null = 不送 reasoning
    expect(translate.options.temperature).toBe(0.7);
    expect(translate.retry.maxAttempts).toBe(5);

    // 其他兩個沒動
    expect(findProfile(profiles, "classify-characters")).toEqual(findProfile(defaults(), "classify-characters"));
  });

  it("不改動傳入的 profile", () => {
    const original = defaults();
    const before = structuredClone(original);
    applyOverrides(original, { "extract-names": { maxTokens: 5 } });
    expect(original).toEqual(before);
  });

  it("拒絕未知的步驟、未知的欄位、不合法的值", () => {
    expect(() => parseProfileOverrides({ nope: {} })).toThrow(/步驟設定檔格式有誤/);
    expect(() => parseProfileOverrides({ "extract-names": { unknown: 1 } })).toThrow();
    expect(() => parseProfileOverrides({ "extract-names": { maxTokens: -1 } })).toThrow();
    expect(() => parseProfileOverrides({ "extract-names": { reasoning: { effort: "ultra" } } })).toThrow();
    expect(() => parseProfileOverrides({ "extract-names": { retry: { maxAttempts: 0, baseDelayMs: 1, maxDelayMs: 1 } } })).toThrow();
  });
});

describe("polystrata（本機）", () => {
  const local = () => buildProfiles({ provider: "polystrata", model: "qwen3.6", maxTokens: 1000 });

  it("逾時 30 分鐘，其他供應商維持 10 分鐘", () => {
    expect(new Set(local().map((p) => p.timeoutMs))).toEqual(new Set([1_800_000]));
    expect(new Set(defaults().map((p) => p.timeoutMs))).toEqual(new Set([600_000]));
  });

  it("預設 profile 用 polystrata 的 options，沒有快取欄位", () => {
    const profiles = local();
    expect(new Set(profiles.map((p) => p.provider))).toEqual(new Set(["polystrata"]));
    expect(findProfile(profiles, "extract-names").options).toEqual({
      maxTokens: 1000,
      temperature: 0,
      reasoningEffort: "high",
    });
  });

  it("覆寫：reasoning 對應到 reasoningEffort；minimal 退為 low；null 代表不送", () => {
    const profiles = applyOverrides(
      local(),
      parseProfileOverrides({
        "extract-names": { reasoning: { effort: "minimal" }, maxTokens: 64 },
        "translate-terms": { reasoning: null },
      }),
    );
    expect(findProfile(profiles, "extract-names").options).toMatchObject({ reasoningEffort: "low", maxTokens: 64 });
    expect(findProfile(profiles, "translate-terms").options).not.toHaveProperty("reasoningEffort");
  });

  it("OpenRouter 專屬的 provider 路由偏好用在 polystrata 上要明確失敗", () => {
    expect(() => applyOverrides(local(), { "extract-names": { provider: { sort: "price" } } })).toThrow("openrouter");
  });
});

describe("LLM_PROVIDER（環境變數）", () => {
  it("預設 openrouter，缺 key 或模型就失敗", () => {
    expect(parseEnv({ OPENROUTER_API_KEY: "k", OPENROUTER_MODEL: "m" }).LLM_PROVIDER).toBe("openrouter");
    expect(() => parseEnv({ OPENROUTER_MODEL: "m" })).toThrow("OPENROUTER_API_KEY");
  });

  it("polystrata 不需要 OpenRouter 的設定，但需要模型名稱", () => {
    expect(parseEnv({ LLM_PROVIDER: "polystrata", POLYSTRATA_MODEL: "qwen3.6" }).LLM_PROVIDER).toBe("polystrata");
    expect(() => parseEnv({ LLM_PROVIDER: "polystrata" })).toThrow("POLYSTRATA_MODEL");
    expect(() => parseEnv({ LLM_PROVIDER: "other" })).toThrow();
  });

  it("composeApp 以 polystrata 啟動，不需要任何 OpenRouter 設定", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "poly-"));
    try {
      const env = parseEnv({
        LLM_PROVIDER: "polystrata",
        POLYSTRATA_MODEL: "qwen3.6",
        NOVELS_DIR: path.join(dir, "novels"),
        PROMPTS_DIR: path.resolve("prompts"),
      });
      await expect(composeApp(env)).resolves.toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("config/profiles.qwen4.json", () => {
  it("每個步驟都套用 Qwen4 思考模式的建議值", async () => {
    const overrides = parseProfileOverrides(JSON.parse(await readFile("config/profiles.qwen4.json", "utf8")));
    const profiles = applyOverrides(buildProfiles({ provider: "polystrata", model: "m", maxTokens: 1 }), overrides);
    for (const p of profiles) {
      expect(p.options).toEqual({
        maxTokens: 16384,
        temperature: 1,
        topP: 0.95,
        topK: 20,
        presencePenalty: 0,
        reasoningEffort: "high",
        thinkingTokenBudget: 12288,
      });
    }
  });
});

describe("VERIFIER_URL", () => {
  it("有設定時可以啟動（評分標準的 prompt 檔存在）", async () => {
    const env = parseEnv({ LLM_PROVIDER: "polystrata", POLYSTRATA_MODEL: "m", VERIFIER_URL: "http://127.0.0.1:3330" });
    await expect(composeApp(env)).resolves.toBeDefined();
  });
});

describe("PROFILES_FILE（啟動時載入）", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "profiles-"));
    await mkdir(path.join(dir, "novels"), { recursive: true });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const env = (extra: Record<string, string>) =>
    parseEnv({
      OPENROUTER_API_KEY: "k",
      OPENROUTER_MODEL: "m",
      NOVELS_DIR: path.join(dir, "novels"),
      PROMPTS_DIR: path.resolve("prompts"),
      ...extra,
    });

  it("設定檔合法時可以啟動", async () => {
    const file = path.join(dir, "profiles.json");
    await writeFile(file, JSON.stringify({ merge: { model: "other/model" } }));
    await expect(composeApp(env({ PROFILES_FILE: file }))).resolves.toBeDefined();
  });

  it("找不到、不是 JSON、格式不對的設定檔，啟動就失敗並說明原因", async () => {
    await expect(composeApp(env({ PROFILES_FILE: path.join(dir, "missing.json") }))).rejects.toThrow("讀不到");

    const bad = path.join(dir, "bad.json");
    await writeFile(bad, "{not json");
    await expect(composeApp(env({ PROFILES_FILE: bad }))).rejects.toThrow("不是合法的 JSON");

    const wrong = path.join(dir, "wrong.json");
    await writeFile(wrong, JSON.stringify({ "extract-names": { maxTokens: "many" } }));
    await expect(composeApp(env({ PROFILES_FILE: wrong }))).rejects.toThrow("格式有誤");
  });
});

describe("vllm 每步驟自己的連線", () => {
  const base = buildProfiles({ provider: "vllm", model: "ornith", maxTokens: 100 });

  it("baseUrl / apiKey / thinkingKwarg 只套到指定的步驟，其他步驟沒有 connection", () => {
    const out = applyOverrides(
      base,
      parseProfileOverrides({
        "translate-text": { model: "DeepSeek-V4.1-Flash", baseUrl: "http://ds:8010/v1", thinkingKwarg: "thinking" },
      }),
    );
    const text = findProfile(out, FLOW_PROFILES["translate-text"]);
    expect(text.model).toBe("DeepSeek-V4.1-Flash");
    expect(text.provider === "vllm" && text.connection).toEqual({ baseUrl: "http://ds:8010/v1", thinkingKwarg: "thinking" });
    const other = findProfile(out, FLOW_PROFILES.check);
    expect(other.provider === "vllm" && other.connection).toBeUndefined();
  });

  it("非 vllm 的 provider 設 baseUrl 會被拒絕，網址格式不對也會被拒絕", () => {
    const or = buildProfiles({ provider: "openrouter", model: "m", maxTokens: 1 });
    expect(() => applyOverrides(or, parseProfileOverrides({ check: { baseUrl: "http://x/v1" } }))).toThrow(/只適用於 vllm/);
    expect(() => parseProfileOverrides({ check: { baseUrl: "不是網址" } })).toThrow();
  });
});

describe("vllm：其他模型的取樣參數（例如 DeepSeek-V4.1-Flash）", () => {
  const base = buildProfiles({ provider: "vllm", model: "DeepSeek-V4.1-Flash", maxTokens: 100 });

  it("topK、presencePenalty 設 null 會移除預設值；思考強度可以是整數或 max", () => {
    const overrides = parseProfileOverrides({
      "extract-names": { temperature: 1, topP: 0.95, topK: null, presencePenalty: null, reasoning: { effort: 70 } },
      merge: { reasoning: { effort: "max" } },
    });
    const profiles = applyOverrides(base, overrides);
    const names = findProfile(profiles, FLOW_PROFILES["extract-names"]);
    expect(names.provider === "vllm" && names.options).toEqual({
      maxTokens: 100,
      temperature: 1,
      topP: 0.95,
      reasoningEffort: 70,
    });
    const merge = findProfile(profiles, FLOW_PROFILES.merge);
    expect(merge.provider === "vllm" && merge.options.reasoningEffort).toBe("max");
    // 沒覆寫的步驟維持預設
    const terms = findProfile(profiles, FLOW_PROFILES["extract-terms"]);
    expect(terms.provider === "vllm" && terms.options).toMatchObject({ topK: 20, presencePenalty: 1.5 });
  });

  it("整數與 max 的思考強度只適用於 vllm；範圍外的整數被拒絕", () => {
    const or = buildProfiles({ model: "x/y", maxTokens: 100 });
    expect(() => applyOverrides(or, parseProfileOverrides({ merge: { reasoning: { effort: 70 } } }))).toThrow(/只適用於 vllm/);
    expect(() => applyOverrides(or, parseProfileOverrides({ merge: { reasoning: { effort: "max" } } }))).toThrow(/只適用於 vllm/);
    expect(() => parseProfileOverrides({ merge: { reasoning: { effort: 0 } } })).toThrow();
  });
});
