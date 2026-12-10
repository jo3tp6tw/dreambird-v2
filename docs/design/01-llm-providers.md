# 設計文檔 01：LLM 供應商層

> 狀態：草案 v3（討論中）
> 範圍：只涵蓋「如何呼叫不同 LLM 供應商」。流程設計、API 層、儲存等另立文檔。
>
> v2 變更：請求由「步驟的語意內容」與「profile 的供應商專屬參數」兩部分組成；
> 步驟不可覆寫任何參數，要不同設定就指定另一個 profile。
>
> v3 變更：第一個實作的供應商改為 OpenRouter（見 §13）；錯誤種類新增 `quota`。
>
> v4 變更：新增本機 PolyStrata adapter（見 §14），基礎版，不含快取控制。

## 1. 目標與非目標

### 目標

1. 流程中的步驟（steps）完全不知道供應商是誰，只認得 `LlmModel`。
2. 不同設定對應不同 profile；**同一家供應商可以有多個 profile，各自帶不同的詳細參數**。
3. 每個供應商的差異（請求格式、專屬參數、structured output、錯誤碼、usage）只存在於自己的 adapter 內。
4. 新增或移除一個供應商，不需要改動 adapter 與其 profile 以外的程式。

### 非目標（現階段刻意不做）

- 不引入 Vercel AI SDK、LangChain 等通用抽象層。
- 不做「通用 provider 框架」。等第二、三個 adapter 寫完，真的看到重複再提取。
- 不做設定熱更新、不做資料庫儲存 profile。
- 不涵蓋非 LLM 翻譯服務（DeepL、Google Translate）。若要接入，另立 `Translator` port 的文檔。

## 2. 核心概念：請求由兩部分組成

一次 LLM 呼叫的請求，由兩個來源組合而成：

| 來源 | 決定什麼 | 例子 |
|---|---|---|
| **步驟（語意內容）** | 要問什麼 | system、messages、是否要 JSON 輸出、取消訊號 |
| **profile（調校參數）** | 怎麼問、問誰 | 供應商、模型、temperature、thinking、caching、max tokens… |

**adapter 把這兩者組成該供應商的實際請求。**

```
步驟 ──► LlmModel（已綁定 profile）──► adapter ──► 供應商 API
 語意內容        + profile 的 model 與 options      轉成該家格式
```

步驟不能覆寫 profile 的任何參數。需要不同設定時，**在 flow 裡為該步驟指定另一個 profile**。
例如 `claude-translate`（temperature 1）與 `claude-review`（temperature 0）是兩個 profile，同屬 anthropic，只是 options 不同。

## 3. 分層與依賴方向

```
steps / flows
     │  只依賴
     ▼
ports/llm.ts  ◄──── 實作 ──── adapters/llm/<provider>/
     ▲
     │  包裝
core/llm/（bindModel、middleware）
     ▲
     │  組裝
config/（composition root、profiles）
```

目錄：

```
src/
  ports/
    llm.ts                  # LlmModel、LlmAdapter、結果與錯誤型別
  adapters/
    llm/
      anthropic/            # 只依賴 @anthropic-ai/sdk；匯出 AnthropicOptions 與其 zod schema
      openrouter/           # 第一個實作；用 fetch 直接呼叫，不依賴 SDK（見 §13）
      openai/               # 只依賴 openai；匯出 OpenAIOptions 與其 zod schema
      openai-compatible/    # 相容 OpenAI 協定的服務（DeepSeek、Ollama、vLLM…）
      shared/               # 極小的共用工具（JSON 解析、錯誤輔助），非必要不放
  core/
    llm/
      bind.ts               # 把 profile 與 adapter 綁成 LlmModel
      middleware.ts         # withRetry / withFallback / withTimeout / withUsage
  config/
    profiles/               # ModelProfile 定義與 registry
    ...                     # composition root
  prompts/                  # 依 promptVariant 管理的模板
```

### 硬性規則

1. **adapter 之間不得互相 import。** 共用內容只能放 `ports/` 或 `adapters/llm/shared/`。
2. **steps / flows 不得 import 任何供應商 SDK，也不得 import adapters。**
3. **業務程式碼不得出現 `if (provider === "...")`。** 差異只能出現在 adapter、profile 或 prompt variant。
4. **刪掉任一 adapter 資料夾，其餘程式仍要能編譯**（僅 composition root 與該供應商的 profile 需要一併移除）。
5. **依賴在 composition root 組裝**，不使用模組層級單例。
6. **步驟不能覆寫 profile 參數。** 要不同設定就新增 profile。
7. `config/profiles/` 可以 import adapter 的 Options **型別**（為了型別安全），但 steps / flows 不行。

## 4. Port 定義

port 分兩層：**步驟看到的 `LlmModel`**，與 **adapter 實作的 `LlmAdapter`**。

```ts
import type { ZodType } from "zod";

// ---------- 共用型別 ----------

export type Role = "user" | "assistant";

export interface Message {
  role: Role;
  content: string;
}

export type OutputSpec =
  | { type: "text" }
  | { type: "json"; schema: ZodType<unknown> };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;    // 供應商不支援則省略，不要填 0
}

export type FinishReason = "stop" | "length" | "content_filter" | "other";

export interface GenerateResult {
  text: string;
  object?: unknown;              // output.type === "json" 時，已通過 schema 驗證
  usage: Usage;
  finishReason: FinishReason;
  model: string;                 // 實際使用的模型名稱
  latencyMs: number;
}

export type StreamChunk =
  | { type: "text"; delta: string }
  | { type: "done"; result: GenerateResult };

// ---------- 步驟看到的：LlmModel ----------

/** 步驟只傳「語意內容」。模型與所有調校參數已由 profile 綁定。 */
export interface LlmInput {
  system?: string;
  messages: Message[];
  output?: OutputSpec;           // 預設 text
  signal?: AbortSignal;
  meta?: { traceId?: string; step?: string }; // 僅供日誌與追蹤
}

export interface LlmModel {
  readonly profileId: string;
  generate(input: LlmInput): Promise<GenerateResult>;
  stream?(input: LlmInput): AsyncIterable<StreamChunk>; // 可選，見 §10
}

// ---------- adapter 實作的：LlmAdapter ----------

/** adapter 收到「語意內容 + profile 的 model 與 options」。 */
export interface AdapterRequest<Options> extends LlmInput {
  model: string;
  options: Options;              // 該供應商專屬，型別由各 adapter 自己定義
}

export interface LlmAdapter<Options = unknown> {
  readonly provider: string;
  /** 驗證並轉換 profile 中的原始 options，啟動時呼叫，失敗即中止啟動。 */
  parseOptions(raw: unknown): Options;
  generate(req: AdapterRequest<Options>): Promise<GenerateResult>;
  stream?(req: AdapterRequest<Options>): AsyncIterable<StreamChunk>;
}
```

設計說明：

- `system` 獨立於 `messages`，各 adapter 自行決定如何放入（Anthropic 放頂層，OpenAI 放第一則 message）。
- `LlmInput` 刻意**沒有** `model`、`temperature`、`maxOutputTokens`。這些全部屬於 profile 的 options。
- `signal` 是取消與逾時的唯一管道。
- `parseOptions` 讓每個 adapter 用自己的 zod schema 驗證 profile 的 options，設定錯誤在啟動時就會發現。

### 綁定：profile + adapter → LlmModel

```ts
// core/llm/bind.ts
function bindModel<O>(adapter: LlmAdapter<O>, profile: ModelProfile): LlmModel {
  const options = adapter.parseOptions(profile.options); // 啟動時驗證一次
  return {
    profileId: profile.id,
    generate: (input) =>
      adapter.generate({ ...input, model: profile.model, options }),
  };
}
```

之後 middleware 包在 `LlmModel` 外面（見 §8）。

## 5. 錯誤模型

adapter 必須把供應商錯誤轉成統一型別，上層才能做決策而不認識任何供應商。

```ts
export type LlmErrorKind =
  | "rate_limit"
  | "timeout"
  | "network"
  | "server"             // 5xx、過載
  | "auth"
  | "quota"              // 額度不足、預算用盡；重試沒有用
  | "invalid_request"
  | "context_length"
  | "content_filtered"
  | "schema_validation"  // 回應不符合 output.schema
  | "aborted"
  | "unknown";

export class LlmError extends Error {
  constructor(
    message: string,
    readonly kind: LlmErrorKind,
    readonly provider: string,
    readonly opts: {
      retryable: boolean;
      retryAfterMs?: number;
      status?: number;
      cause?: unknown;
    },
  ) {
    super(message);
  }
}
```

可重試（`retryable: true`）的預設判斷：`rate_limit`、`timeout`、`network`、`server`、`schema_validation`。
不可重試：`auth`、`quota`、`invalid_request`、`context_length`、`content_filtered`、`aborted`。

`context_length` 與 `content_filtered` 不重試，但可以透過 profile 的 `fallback` 換到另一個 profile（例如更大 context 的模型）。

## 6. Adapter 規範

每個 adapter 必須：

1. 實作 `LlmAdapter<Options>`，並**匯出自己的 `Options` 型別與 zod schema**。
2. 建構時接收自己的連線設定（apiKey、baseURL 等），**不自己讀環境變數**。連線設定屬於「供應商層級」，與 profile 的 options 分開。
3. 完成請求轉換（`AdapterRequest` → 供應商格式）與回應轉換（供應商格式 → `GenerateResult`）。
4. 把所有拋出的錯誤轉成 `LlmError`。
5. 將 usage 換算成統一格式；供應商沒有的欄位省略。
6. 遵守 `signal`。
7. 不在內部做業務重試（交給 middleware），避免重試次數疊加。

### Options 範例（僅示意，實際欄位由各 adapter 決定）

```ts
// adapters/llm/anthropic/options.ts
export const anthropicOptionsSchema = z.object({
  maxTokens: z.number().int().positive(),
  temperature: z.number().min(0).max(1).optional(),
  thinking: z.object({ budgetTokens: z.number().int() }).optional(),
  promptCaching: z.boolean().default(false),
});
export type AnthropicOptions = z.infer<typeof anthropicOptionsSchema>;

// adapters/llm/openai/options.ts
export const openaiOptionsSchema = z.object({
  maxCompletionTokens: z.number().int().positive(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
  temperature: z.number().min(0).max(2).optional(),
});
export type OpenAIOptions = z.infer<typeof openaiOptionsSchema>;
```

兩家的欄位本來就不同，這正是 options 不放進共通型別的原因。

### Structured output 處理

`output.type === "json"` 時，adapter 自行選擇實作方式，但對外契約一致：
**成功時 `object` 已通過 `schema` 驗證；失敗時拋 `LlmError(kind: "schema_validation")`。**

| 供應商能力 | adapter 做法 |
|---|---|
| 原生 structured output | 使用供應商功能，再用 zod 驗證一次 |
| 只有 JSON mode | 啟用 JSON mode，prompt 附上 schema 說明，再用 zod 驗證 |
| 都沒有 | prompt 要求輸出 JSON，擷取後解析並驗證 |

「不支援所以降級」是 adapter 的內部事務，steps 不需要知道。

## 7. Model Profile

profile 是**資料**，描述「用哪個供應商、哪個模型、怎麼調校」。

```ts
interface ProfileBase {
  id: string;                    // 例如 "claude-translate"
  model: string;
  promptVariant: string;         // 對應 prompts/ 內的版本
  timeoutMs: number;
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  fallback?: string[];           // 失敗時依序嘗試的 profile id
  pricing?: { inputPerMTok: number; outputPerMTok: number }; // 供成本統計
}

// 以 provider 區分，options 型別安全
export type ModelProfile =
  | (ProfileBase & { provider: "anthropic"; options: AnthropicOptions })
  | (ProfileBase & { provider: "openai"; options: OpenAIOptions })
  | (ProfileBase & { provider: "openai-compatible"; options: CompatOptions });
```

- 寫 `provider: "openai"` 卻放 Anthropic 的選項，**編譯會報錯**。
- `bindModel` 時再由 adapter 的 `parseOptions` 做執行期驗證（設定檔、環境變數來源的資料不受編譯期保護）。

### 同供應商多個 profile

不同詳細設定 = 不同 profile，彼此完全獨立：

```ts
const profiles: ModelProfile[] = [
  {
    id: "claude-translate", provider: "anthropic", model: "...",
    options: { maxTokens: 4096, temperature: 1, promptCaching: true },
    promptVariant: "claude", timeoutMs: 60_000,
    retry: { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 8000 },
    fallback: ["gpt-translate"],
  },
  {
    id: "claude-review", provider: "anthropic", model: "...",
    options: { maxTokens: 2048, temperature: 0, thinking: { budgetTokens: 4000 } },
    promptVariant: "claude", timeoutMs: 90_000,
    retry: { maxAttempts: 2, baseDelayMs: 500, maxDelayMs: 4000 },
  },
  // ...
];
```

### 步驟如何指定 profile

由 **flow 設定**把步驟對應到 profile id，步驟本身不寫死：

```ts
// 示意：flow 設定
{ translate: "claude-translate", review: "claude-review", refine: "claude-translate" }
```

composition root 依此為每個步驟注入對應的 `LlmModel`。

- 現階段 profile 放程式碼或設定檔，由 registry 以 id 查找，不做自動選擇規則。
- 請求端若要選擇流程設定，由 API 層處理，不屬於本文件範圍。

## 8. Middleware（retry / fallback / timeout / usage）

以裝飾器形式包裝 **`LlmModel`**，與供應商無關，放在 `core/llm/`：

```ts
type Middleware = (next: LlmModel) => LlmModel;
```

| middleware | 職責 |
|---|---|
| `withTimeout(profile.timeoutMs)` | 以 `AbortSignal.timeout` 產生 signal 並與呼叫端 signal 合併 |
| `withRetry(profile.retry)` | 只對 `retryable` 的 `LlmError` 重試；尊重 `retryAfterMs`；指數退避加抖動 |
| `withFallback(models)` | 主 model 重試耗盡後，依序嘗試 fallback profile 對應的 `LlmModel` |
| `withUsage(sink)` | 收集 usage、延遲、成本，輸出到日誌 |

**重試與 fallback 的責任只在 middleware，不在 adapter。** 重試策略跟著 profile 走。

組裝順序（外到內）：`usage → fallback → retry → timeout → 綁定後的 model`。
fallback 的每個備援 `LlmModel` 各自帶有自己 profile 的 retry 與 timeout。

**問 3 份再挑一份（`withBestOf`）**：設定 `VERIFIER_URL` 時，包在 retry 外面。同一個問題問 3 次，格式不對的淘汰，內容相同（不看順序）的只留一份；剩兩份以上才由 verifier 挑。verifier 出錯就失敗，不會自己選一份。用量是 3 份的總和，不含 verifier。用在提取人名、提取術語、分類、合併、人名與術語譯名、視角、標題，評分標準在 `prompts/verify-<步驟>/`。正文有自己的做法（文檔 05 §4）；用詞檢查與修改不用。

## 9. Prompt variant

- prompt 模板放 `prompts/`，以「步驟名稱 × variant」索引，例如 `translate/default`、`translate/claude`。
- profile 的 `promptVariant` 決定使用哪一版；找不到時退回 `default`。
- prompt 是版本化的程式碼資產，不散落在 steps 內。
- 步驟取得 prompt 的方式需另行設計（例如由注入的 `PromptProvider` 依 `LlmModel.profileId` 查 variant），細節待流程文檔確定後補上。

## 10. 待討論 / 暫緩的項目

- **串流**：`stream` 為可選。第一版是否需要？需要的話哪些步驟會用？
- **並行上限與速率限制**：是否需要在 middleware 層做每個 provider 的並行/QPS 控制？
- **連線設定的組織方式**：apiKey、baseURL 等供應商層級設定的來源與命名（環境變數對應）。
- **prompt 與 profile 的關聯**：步驟如何拿到對應 variant 的 prompt（見 §9）。
- **非 LLM 翻譯服務**：另立 `Translator` port，不在本文件處理。
- **成本統計的 pricing 來源**：先寫在 profile，之後再看要不要集中管理。

## 11. 新增一個供應商的步驟

1. 在 `adapters/llm/<name>/` 建立資料夾，實作 `LlmAdapter<Options>`，並匯出 `Options` 型別與 zod schema。
2. 完成錯誤對應與 usage 換算，並通過 adapter 契約測試（§12）。
3. 在 composition root 註冊 adapter 與連線設定。
4. 在 `config/profiles/` 新增該供應商的 profile（可以不只一個），必要時新增 prompt variant。
5. 不需要修改 steps、flows、ports。

## 12. 測試策略

- **Fake adapter**：實作 `LlmAdapter`，可預設回應、延遲與錯誤，供 steps/flows 單元測試使用。步驟測試時直接提供假的 `LlmModel` 也可以。
- **Adapter 契約測試**：同一組測試對每個 adapter 跑（文字回應、JSON 回應、錯誤對應、abort、usage、`parseOptions` 拒絕非法設定）。真實呼叫的版本用環境變數開關，預設跳過。
- **Middleware 測試**：用 fake 驗證重試次數、退避、fallback 順序、錯誤是否正確傳遞。
- **Profile 驗證測試**：所有 profile 都能通過對應 adapter 的 `parseOptions`；fallback 引用的 id 都存在且無循環。
- **分層檢查**：以 lint 規則（例如 Biome 的 import 限制或 dependency-cruiser）強制 §3 的依賴規則。

## 13. OpenRouter adapter

依據 OpenRouter 官方文件（quickstart、API 參考、錯誤、限流、structured outputs、provider routing、prompt caching、reasoning、usage）整理。實作位於 `adapters/llm/openrouter/`。

### 13.1 端點與連線

- 使用 `POST {baseUrl}/chat/completions`，`baseUrl` 預設 `https://openrouter.ai/api/v1`。**不使用 Responses API**（其 structured output 與 Anthropic 逐區塊快取的支援較弱）。
- 認證 `Authorization: Bearer <key>`。連線設定（`apiKey`、`baseUrl`、`referer`、`title`）由建構子傳入；key 由 composition root 從環境變數 `OPENROUTER_API_KEY` 讀取，adapter 本身不讀環境變數。
- 選填 header：`HTTP-Referer`、`X-OpenRouter-Title`。
- 用 `fetch` 直接呼叫，不安裝 SDK；回應用 zod 解析。

### 13.2 Options（profile 的 `options`）

```ts
{
  maxTokens: number;                           // 必填；reasoning 也計入此額度
  temperature?: number;                        // 0–2
  reasoning?: { effort?: "minimal"|"low"|"medium"|"high"|"xhigh" ; maxTokens?: number }; // 二擇一
  cacheControl?: { ttl?: "5m" | "1h" };        // 頂層 cache_control（Anthropic 等）
  sessionId?: string;                          // 讓路由黏住同一供應商以維持快取
  provider?: {
    order?: string[]; only?: string[]; ignore?: string[];
    allowFallbacks?: boolean;
    dataCollection?: "allow" | "deny";
    zdr?: boolean;
    sort?: "price" | "throughput" | "latency";
  };
  requireParameters?: boolean;                 // 預設：輸出為 JSON 時 true
}
```

刻意不支援：`models`（OpenRouter 自己的模型 fallback）。模型間 fallback 一律走本文件 §8 的 `withFallback`，因為前者會以實際使用的模型計價，且文件未說明 `require_parameters` 是否對備援模型重新套用。

### 13.3 模型名稱

- profile 的 `model` 必須是**固定的 slug**（例如 `anthropic/claude-sonnet-5.5`）。
- **禁止 `~xxx-latest` 別名**：翻譯一整本書的過程中模型不能悄悄更換，否則文風會前後不一致。adapter 在每次 `generate` 時檢查 `model` 不以 `~` 開頭，否則丟 `invalid_request`（不發出請求）。

### 13.4 請求轉換

- `system` → 第一則 `role: "system"` message；`messages` 原樣轉入。
- `output.type === "json"` → `response_format: { type: "json_schema", json_schema: { name, strict: true, schema } }`，schema 由 zod 轉為 JSON Schema；同時送出 `provider.require_parameters: true`（若 options 未明確設為 false）。**沒有 `require_parameters`，不支援的端點會靜默忽略 `response_format`。**
- 回應一律再用 zod 驗證：`strict` 在部分供應商只是提示。失敗 → `LlmError(schema_validation)`。
- `cacheControl` → 頂層 `cache_control: { type: "ephemeral", ttl? }`；`sessionId` → `session_id`。
- 不送 `models`、`stream`（第一版不做串流）。

### 13.5 回應轉換

- 文字來自 `choices[0].message.content`。
- `finish_reason`：`stop`→`stop`、`length`→`length`、`content_filter`→`content_filter`、其他→`other`。
- usage：`prompt_tokens`→`inputTokens`、`completion_tokens`→`outputTokens`、`prompt_tokens_details.cached_tokens`→`cachedInputTokens`（沒有則省略）。`usage.cost` 目前不進統一型別，留待成本統計設計（§10）。
- `model` 取回應的 `model` 欄位（實際服務的模型）。

### 13.6 錯誤對應

**HTTP 200 也可能是錯誤**：回應只有 `error`、沒有 `choices`，或 `choices[0].finish_reason === "error"` 且帶 `error`。一律先檢查。

以 `error.metadata.error_type` 為主、HTTP 狀態碼為輔：

| error_type（或狀態碼） | kind | retryable |
|---|---|---|
| `rate_limit_exceeded`／429 | `rate_limit` | 是 |
| `provider_overloaded`／503、`provider_unavailable`／502、`server`／500 | `server` | 是 |
| `timeout`／504／408 | `timeout` | 是 |
| `authentication`／401、`permission_denied`／403（非內容、非預算） | `auth` | 否 |
| `payment_required`／402 | `quota`（見下） | 視情況 |
| 403 且 `metadata.limit_source` 為預算類 | `quota` | 否 |
| `context_length_exceeded`、`string_too_long`、`token_limit_exceeded` | `context_length` | 否 |
| `content_policy_violation`、`refusal`、403 且含 `reasons`（moderation） | `content_filtered` | 否 |
| `invalid_request`、`invalid_prompt`、`not_found`、400、404、413、422 | `invalid_request` | 否 |
| 其他 | `unknown` | 否 |

- **402**：若 `metadata.limit_source === "openrouter_in_flight_budget"` 且有 `Retry-After`，視為可重試並帶 `retryAfterMs`；其餘 402（額度不足）不可重試。
- `Retry-After`（秒）轉成 `retryAfterMs`。
- **空輸出 + `finish_reason: "length"`**（常因 reasoning 吃光 `maxTokens`）：不是供應商錯誤，也不該重試；以 `finishReason: "length"` 回傳，由步驟決定如何處理。若要求 JSON 則因無法解析而成為 `schema_validation`，錯誤訊息要註明可能是 `maxTokens` 不足。
- 網路層錯誤（fetch 失敗）→ `network`（可重試）；`signal` 觸發 → `aborted`。
- 500 的訊息被 OpenRouter 遮蔽，無細節可用。

### 13.7 已知限制與待實測

- 文件未寫明「不支援 json_schema」與「schema 無效」的狀態碼與錯誤格式，需用真實 key 實測後補充對應。
- `:free` 模型限流為每分鐘 20 次、每日 50 或 1000 次；付費模型靠 429 加退避。
- OpenRouter 內部也會換供應商（provider fallback）；實際服務的供應商不在統一的 `GenerateResult` 內，需要時再擴充。
- `provider.order` 設定後會停用快取的黏性路由；要兼顧快取請改用 `sessionId`。
- 每把 key 建議在 OpenRouter 後台設定額度上限。

## 14. PolyStrata adapter（本機，基礎版）

實作位於 `adapters/llm/polystrata/`。PolyStrata 是本機的推理伺服器（Strata 的分支，不是 llama.cpp），提供 OpenAI 相容的 `POST /v1/chat/completions`。

- **選用**：環境變數 `LLM_PROVIDER=polystrata`（預設 `openrouter`）。連線設定 `POLYSTRATA_BASE_URL`（預設 `http://127.0.0.1:8080/v1`）、`POLYSTRATA_API_KEY`（選填）、`POLYSTRATA_MODEL`（必填，伺服器 config 的 `model_name`）。
- **Options**：`maxTokens`（必填）、`temperature`、`reasoningEffort`（`none|low|medium|high|xhigh`）、`topP`、`topK`、`presencePenalty`、`thinkingTokenBudget`。
- **seed**：`temperature` 不是 0 時，每次請求帶隨機的 `seed`（伺服器沒收到時用固定的 0，同一個提示可能得到一樣的答案）。
- **JSON 輸出**：送 `response_format: json_schema`，但伺服器是「提示加驗證」（無約束式解碼），所以仍在客戶端用 zod 再驗一次。伺服器驗證失敗回 502 `structured_output_failed` → `schema_validation`。
- **錯誤**：連不上 → `network`；409 `model_busy`、429 → 可重試。其餘對應見 `errors.ts`。超過 context 的訊息格式未實測，以字樣判斷。
- **同一時間只處理一個請求**，其餘排隊；retry 與 timeout 仍由 middleware 負責。
- **逾時**：預設 30 分鐘（`timeoutMs`，含排隊）。adapter 用 `undici` 取消 Node 內建 fetch 的 5 分鐘無回應限制，所以只有 `timeoutMs` 會中止請求。
- **刻意不做**：快取控制。伺服器有 `strata_prefix`（釘住共用前綴，同時只能一個）與 slot save/restore，但先觀察引擎預設的前綴重用行為，再決定是否調整訊息順序（穩定內容在前）與流程順序。
- **待實測**：引擎預設是否重用前綴、`usage.prompt_tokens_details.cached_tokens` 的實際值、context 超長的錯誤格式。
