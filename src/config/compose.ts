import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Hono } from "hono";
import { createFsAnalysisStore } from "../adapters/analysis-store/fs";
import { createFsGlossaryStore } from "../adapters/glossary-store/fs";
import { createOpenRouterAdapter } from "../adapters/llm/openrouter";
import { createPolyStrataAdapter } from "../adapters/llm/polystrata";
import { createFsNovelStore } from "../adapters/novel-store/fs";
import { createFsReportStore } from "../adapters/report-store/fs";
import { createFsTraceStore } from "../adapters/trace-store/fs";
import { createHttpWordMemory } from "../adapters/word-memory/http";
import { createApp } from "../api/app";
import { bindModel } from "../core/llm/bind";
import { compose, withRetry, withTimeout } from "../core/llm/middleware";
import { withTrace } from "../core/llm/trace";
import type { PipelineDeps } from "../flows/process-chapter";
import type { TranslationDeps } from "../flows/translate-chapter";
import type { LlmAdapter, LlmModel } from "../ports/llm";
import type { TraceStore } from "../ports/trace-store";
import { loadPrompt } from "../prompts/load";
import type { StepDeps } from "../steps/step";
import type { Env } from "./env";
import {
  FLOW_PROFILES,
  type FlowStep,
  type ModelProfile,
  type ProfileOverrides,
  applyOverrides,
  buildProfiles,
  findProfile,
  parseProfileOverrides,
} from "./profiles";

export interface ComposeOptions {
  /** 測試用：取代全域 fetch */
  fetch?: typeof fetch;
}

/**
 * profile + adapter → 套好 middleware 的 LlmModel。
 * 順序（外到內）：retry → timeout → trace → 綁定後的 model。
 * trace 在最內層，所以每一次嘗試（含失敗的重試）都會留下一筆呼叫紀錄。
 */
export function buildModel(
  profile: ModelProfile,
  adapters: Partial<Record<ModelProfile["provider"], LlmAdapter<unknown>>>,
  traces?: TraceStore,
): LlmModel {
  const adapter = adapters[profile.provider];
  if (!adapter) throw new Error(`沒有註冊 ${profile.provider} 的 adapter`);
  const bound = bindModel(adapter, profile);
  const middlewares = [
    withRetry(profile.retry),
    withTimeout(profile.timeoutMs),
    ...(traces
      ? [
          withTrace(({ novelId, chapterId, entry }) => traces.append(novelId, chapterId, entry), {
            id: profile.id,
            model: profile.model,
            options: profile.options,
          }),
        ]
      : []),
  ];
  return compose(...middlewares)(bound);
}

/**
 * composition root：唯一知道所有具體實作的地方。
 * 缺 prompt 檔、profile 的 options 不合法等問題，在這裡（啟動階段）就會失敗。
 */
export async function composeApp(env: Env, options: ComposeOptions = {}): Promise<Hono> {
  // parseEnv 已確認所選供應商需要的欄位都有值
  const provider = env.LLM_PROVIDER;
  const adapters: Partial<Record<ModelProfile["provider"], LlmAdapter<unknown>>> =
    provider === "openrouter"
      ? {
          openrouter: createOpenRouterAdapter({
            apiKey: env.OPENROUTER_API_KEY as string,
            ...(env.OPENROUTER_BASE_URL && { baseUrl: env.OPENROUTER_BASE_URL }),
            ...(env.OPENROUTER_REFERER && { referer: env.OPENROUTER_REFERER }),
            ...(env.OPENROUTER_TITLE && { title: env.OPENROUTER_TITLE }),
            ...(options.fetch && { fetch: options.fetch }),
          }) as LlmAdapter<unknown>,
        }
      : {
          polystrata: createPolyStrataAdapter({
            ...(env.POLYSTRATA_BASE_URL && { baseUrl: env.POLYSTRATA_BASE_URL }),
            ...(env.POLYSTRATA_API_KEY && { apiKey: env.POLYSTRATA_API_KEY }),
            ...(options.fetch && { fetch: options.fetch }),
          }) as LlmAdapter<unknown>,
        };

  const defaults = buildProfiles({
    provider,
    model: (provider === "openrouter" ? env.OPENROUTER_MODEL : env.POLYSTRATA_MODEL) as string,
    maxTokens: env.EXTRACT_MAX_TOKENS,
  });
  const overrides = env.PROFILES_FILE ? await readOverrides(env.PROFILES_FILE) : {};
  const profiles = applyOverrides(defaults, overrides);
  const promptsDir = path.resolve(env.PROMPTS_DIR);

  const novelsDir = path.resolve(env.NOVELS_DIR);
  const traces = createFsTraceStore(novelsDir);

  const stepDeps = async (step: FlowStep): Promise<StepDeps> => {
    const profile = findProfile(profiles, FLOW_PROFILES[step]);
    return {
      model: buildModel(profile, adapters, traces),
      systemPrompt: await loadPrompt(promptsDir, FLOW_PROFILES[step], profile.promptVariant),
    };
  };

  const steps: PipelineDeps["steps"] & TranslationDeps["steps"] = {
    extractNames: await stepDeps("extract-names"),
    extractTerms: await stepDeps("extract-terms"),
    classify: await stepDeps("classify"),
    merge: await stepDeps("merge"),
    gender: await stepDeps("gender"),
    translateNames: await stepDeps("translate-names"),
    translateTerms: await stepDeps("translate-terms"),
    pov: await stepDeps("pov"),
    translateText: await stepDeps("translate-text"),
    check: await stepDeps("check"),
    revise: await stepDeps("revise"),
    translateTitle: await stepDeps("translate-title"),
  };

  return createApp({
    novels: createFsNovelStore(novelsDir),
    glossaries: createFsGlossaryStore(novelsDir),
    analyses: createFsAnalysisStore(novelsDir),
    reports: createFsReportStore(novelsDir),
    traces,
    steps,
    ...(env.WORD_MEMORY_URL && {
      memory: createHttpWordMemory({ baseUrl: env.WORD_MEMORY_URL, ...(options.fetch && { fetch: options.fetch }) }),
    }),
  });
}

async function readOverrides(file: string): Promise<ProfileOverrides> {
  let text: string;
  try {
    text = await readFile(path.resolve(file), "utf8");
  } catch (error) {
    throw new Error(`讀不到步驟設定檔（PROFILES_FILE）：${file}`, { cause: error });
  }
  let json: unknown;
  try {
    json = JSON.parse(text.replace(/^﻿/, ""));
  } catch (error) {
    throw new Error(`步驟設定檔不是合法的 JSON：${file}`, { cause: error });
  }
  return parseProfileOverrides(json);
}
