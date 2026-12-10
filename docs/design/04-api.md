# 設計文檔 04：API

> 狀態：v1（已實作）
> 範圍：HTTP API、組裝層、啟動設定。只提供 API，沒有 CLI。

## 1. 執行

```bash
pnpm start
```

啟動時必填的環境變數：`OPENROUTER_API_KEY`、`OPENROUTER_MODEL`（固定的模型 slug，不可用 `~latest`）。
key 只從環境變數讀取，不寫進任何檔案。缺少或不合法時，啟動當下就列出所有問題並失敗。

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `OPENROUTER_API_KEY` | （必填） | |
| `OPENROUTER_MODEL` | （必填） | 所有流程使用的模型 |
| `OPENROUTER_BASE_URL` | OpenRouter 官方 | |
| `OPENROUTER_REFERER`、`OPENROUTER_TITLE` | 無 | 選填的歸因標頭 |
| `EXTRACT_MAX_TOKENS` | 32768 | 單次回應上限（含 reasoning；profile 的 reasoning 為 high，額度要給足） |
| `PROFILES_FILE` | 無 | 每個步驟單獨設定的 JSON 檔（見下） |
| `WORD_MEMORY_URL` | 無 | 前文記憶服務（`sidecar/server.py`）的位址。有設定時，翻譯後會檢查用詞是否跟前文一致（文檔 05 §5）；沒設定就不檢查 |
| `VERIFIER_URL` | 無 | verifier 服務（`poly-strata/verifier/serve_verify.py`）的位址。有設定時，詞表各步驟、視角、正文、標題每次都做 3 份再挑一份（正文見文檔 05 §4，其他見文檔 01 §8）；用詞檢查與修改不用。沒設定就只做一份 |
| `NOVELS_DIR` | `./data/novels` | 小說根資料夾 |
| `PROMPTS_DIR` | `./prompts` | |
| `PORT` | 3000 | |
| `HOST` | `127.0.0.1` | **目前沒有認證，預設只綁本機** |

## 2. 端點

| 方法與路徑 | 說明 |
|---|---|
| `GET /health` | 存活檢查 |
| `GET /novels/:novelId/glossary` | 讀取詞表；還沒有則回空詞表 |
| `POST /novels/:novelId/glossary/batch` | 多章模式（選用，文檔 03 §8.5）：本體 `{ "from", "to", "concurrency"?, "through"?, "bigMaxChars"?, "smallMaxChars"? }`，把這段章節一起跑階段一到四；`through: "translate-terms"` 時接著跑五、六（文檔 03 §8.6）。回傳 `ran`（這次跑的階段）、`reports`（每章的報告）、`reusedCalls`（取用暫存的次數）、`usage` |
| `POST /novels/:novelId/translate/batch` | 多章翻譯（選用，文檔 05 §9.5）：本體 `{ "from", "to", "concurrency"?, "check"?, "bigMaxChars"?, "smallMaxChars"? }`，把這段章節一起翻譯（視角、正文初譯＋用詞檢查、複查、標題）；`check: false` 不檢查，直接採用初譯。回傳格式同多章詞表流程 |
| `POST /novels/:novelId/chapters/:chapterId/process` | 對該章節把還沒完成的階段依序跑完（提取、分類、合併與定性別、譯名；同步，跑完才回應） |
| `POST /novels/:novelId/chapters/:chapterId/translate` | 翻譯（文檔 05）：把還沒完成的視角、翻譯正文、複查、翻譯標題依序跑完；翻譯沒完成時從斷掉的小塊繼續。本體可帶 `check: false`（不檢查用詞，直接採用初譯；預設會檢查）。這一章的詞表流程要先完成（否則 `glossary_not_done`）；標題翻譯要求前一章的標題已翻譯（否則 `previous_not_done`） |
| `GET /novels/:novelId/chapters/:chapterId/translation` | 讀取譯文；還沒有則 404 |
| `GET /novels/:novelId/chapters/:chapterId/analysis` | 讀取分析檔：視角、暫時術語、翻譯進度與章節術語；還沒有則 404 |
| `GET /novels/:novelId/chapters/:chapterId/stages` | 十個階段（詞表六個、翻譯四個）各自是否完成、有沒有存下報告；翻譯進行中附已完成的小塊數 |
| `GET /novels/:novelId/chapters/:chapterId/stages/:stage` | 單獨查看某個階段的報告（`extract-names`、`extract-terms`、`classify`、`merge`、`translate-names`、`translate-terms`、`pov`、`translate-text`、`review-text`、`translate-title`） |
| `GET /novels/:novelId/chapters/:chapterId/stages/:stage/trace` | 這個階段每一次呼叫模型的紀錄：送出的 system 與 messages、使用的設定、回應或錯誤 |
| `POST /novels/:novelId/chapters/:chapterId/stages/:stage` | 單獨執行某個階段；已完成的要重跑時帶 `{ "rerun": true }` |
| `DELETE /novels/:novelId/chapters/:chapterId/stages/:stage` | 重設：把這個階段和之後的階段改回未完成 |

請求本體可省略；若有，可帶 `{ "bigMaxChars"?: number, "smallMaxChars"?: number }` 覆寫大小塊上限。
成功時回傳報告：每個階段的結果（新增的詞、歸組、性別判斷、譯名、被丟棄的項目與原因、仍沒有譯名的詞）、之前已完成而略過的階段，以及用量合計。

### 呼叫紀錄（trace）

每一次呼叫模型都會留下一筆紀錄，存在 `<novelId>/traces/<chapterId>/<stage>.jsonl`（一行一筆，只附加，不覆蓋）。目的是事後能直接核對「模型當時到底拿到什麼」，而不是只看結果去推測。

- **記錄的位置**在重試與逾時的最內層，所以**每一次嘗試**（包含失敗後重試的每一次）各留一筆。
- 每筆包含：時間、`runId`（同一次執行共用，重跑時可以分辨）、階段、第幾個單位（大塊／小塊／候選組）、步驟名稱、使用的 profile（id、模型、options，**不含金鑰**）、送出的 `system` 與 `messages`（完整原文）、輸出格式（`text` 或 `json`），以及回應（原文、結構化結果、用量、結束原因、實際模型、延遲）或錯誤（種類、可否重試、狀態碼）。
- 記錄失敗不會讓流程失敗，只在 console 警告。
- 紀錄會包含小說原文與提示內容，請當成跟小說同等敏感的資料。
- 不在章節流程裡的呼叫（沒有章節情境）不記錄。

### 單獨管理每個階段

- 每個階段完成時會把報告存到 `<novelId>/reports/<chapterId>/<stage>.json`，可以事後單獨查看；整章處理也一樣。
- **單獨執行**的規則：
  - 前一章要先處理完。
  - 這個階段之前的階段要先完成（`stage_order`）。
  - 已完成的階段要明確帶 `rerun: true` 才能重跑（否則 `already_done`）。
  - 要重跑的階段之後如果還有完成的階段，要先重設它們（`later_stages_done`）。
  - 之後的章節只要已經開始處理，就不能再重跑或重設這一章（`later_chapters_processed`）。
- **重跑是安全的**：提取會略過已有的詞；分類只重試還沒歸組的新角色；合併的性別票以原文依據去重，不會重複計票；譯名只翻還沒有譯名的詞。
- **重設只動進度，不回復資料**；已給的譯名仍然固定。要修正已寫入的內容，直接編輯 `glossary.json`（格式錯誤會在下次讀取時被明確拒絕）。
- 每個階段使用自己的 profile 與 prompt 檔，可以單獨設定（見下）。

### 每個步驟單獨設定

環境變數 `PROFILES_FILE` 可以指向一個 JSON 檔，只列出要覆寫的步驟與欄位，沒列的沿用預設：

```json
{
  "extract-names":   { "model": "provider/model-a", "maxTokens": 64000, "reasoning": { "effort": "medium" } },
  "classify":        { "promptVariant": "claude" },
  "merge":           { "timeoutMs": 900000, "retry": { "maxAttempts": 5, "baseDelayMs": 1000, "maxDelayMs": 30000 } },
  "translate-terms": { "temperature": 0.7, "reasoning": null },
  "translate-text": { "maxTokens": 64000 }
}
```

本機 Qwen4（PolyStrata）用的設定在 `config/profiles.qwen4.json`：取樣值是官方模型頁對思考模式的建議。

步驟名稱：`extract-names`、`extract-terms`、`classify`、`merge`、`gender`、`translate-names`、`translate-terms`、`pov`、`translate-text`、`check`、`revise`、`pick`、`fix`、`translate-title`。

可用欄位：`model`、`promptVariant`、`timeoutMs`、`retry`、`maxTokens`、`temperature`、`reasoning`（`null` = 不送）、`provider`（OpenRouter 的供應商路由偏好）。未知的步驟或欄位、不合法的值，啟動時就失敗並說明原因。

整體規則：前一章沒處理完不能處理下一章（409）；整章處理已完成的章節不能再用 `process`（409）；某個階段失敗後重跑，會從失敗的階段繼續。

呼叫者只傳 `novelId` 與 `chapterId`，檔案位置由小說資料夾的清單決定（文檔 02）。

## 3. 錯誤

回應格式固定：`{ "error": { "code", "message", "chunk"?, "totalChunks"? } }`。

| 狀態碼 | code | 情況 |
|---|---|---|
| 400 | `bad_request` | 請求本體不合法、id 不安全 |
| 404 | `not_found` | 小說、章節不存在，或沒有這個路徑 |
| 409 | `busy` | 這本小說已有章節正在處理 |
| 409 | `previous_not_done` | 前一章還沒處理完 |
| 409 | `already_done` | 這一章（或這個階段）已經完成 |
| 409 | `stage_order` | 這個階段之前的階段還沒完成 |
| 409 | `later_stages_done` | 要重跑的階段之後的階段已完成，要先重設 |
| 409 | `later_chapters_processed` | 之後的章節已經開始處理，不能再動這一章 |
| 409 | `batch_range` | 多章模式：範圍顛倒、`concurrency` 不合法，或範圍內各章的進度不一致 |
| 422 | `invalid_data` | 章節檔、清單或詞表檔格式錯誤 |
| 429 | `llm_rate_limit` | 供應商限流（帶 `Retry-After`） |
| 502 | `llm_*` | 供應商錯誤：`auth`、`quota`、`schema_validation`、`server`… |
| 504 | `llm_timeout` | 超過逾時 |
| 500 | `internal_error` | 未預期錯誤，不回傳細節 |

流程中途失敗時，`stage`（`extract-names`／`extract-terms`／`classify`／`merge`／`translate-names`／`translate-terms`／`pov`／`translate-text`／`review-text`／`translate-title`）指出是哪個階段，`unit`／`totalUnits` 指出是該階段的第幾個單位；已完成的階段已經存進詞表，重跑會從失敗的階段繼續。

## 4. 組裝層

`src/config/compose.ts` 是唯一知道所有具體實作的地方：

```
env → OpenRouter adapter ─┐
profile（config/profiles）─┴─► bindModel ─► withTimeout ─► withRetry ─► LlmModel
prompts/extract-names/<variant>.txt ──► prompt
fs NovelStore、fs GlossaryStore
                                         └──► createApp(...)（api/app.ts 只認 ports）
```

- profile 在 `src/config/profiles.ts`：模型、逾時、重試、options（`maxTokens`、`temperature: 0`、快取）。步驟對應到哪個 profile 由 `FLOW_PROFILES` 決定。
- 缺 prompt 檔、profile options 不合法，都在組裝階段失敗，不會等到第一個請求。

## 5. 並行與限制

- 同一本小說同時只允許一個提取（記憶體內的鎖，單一行程有效）。多行程部署時需要另外處理。
- 客戶端斷線時，取消訊號會傳到 LLM 呼叫。
- 提取是同步請求；章節很長、大塊很多時，請求會持續很久。需要時再改成工作佇列（目前刻意不做）。

## 6. 暫不做

- 認證與授權。
- 上傳章節與建立小說的 API（外部直接放進小說資料夾）。
- 翻譯流程的端點。
- 非同步工作與進度查詢。
