import type { Stage } from "../core/glossary";
import type { FinishReason, Message, Usage } from "./llm";

/** 一次呼叫模型的完整紀錄：送出什麼、收到什麼。每一次嘗試（含重試）各一筆。 */
export interface TraceEntry {
  /** ISO 時間 */
  at: string;
  /** 同一次執行（整章處理或單獨階段）共用的代碼，重跑時可以分辨 */
  runId: string;
  stage: Stage;
  /** 該階段的第幾個單位（大塊、小塊或候選組），從 0 開始 */
  unit?: { index: number; total: number };
  step?: string;
  /** 使用的設定（不含任何金鑰） */
  profile: { id: string; model?: string; options?: unknown };
  request: {
    system?: string;
    messages: Message[];
    output: "text" | "json";
  };
  response?: {
    text: string;
    /** 模型的思考過程（供應商有回傳才有） */
    reasoning?: string;
    object?: unknown;
    usage: Usage;
    finishReason: FinishReason;
    model: string;
    latencyMs: number;
  };
  error?: { name: string; message: string; kind?: string; retryable?: boolean; status?: number };
}

/** 錯誤沿用 NovelStoreError。 */
export interface TraceStore {
  /** 附加一筆（不覆蓋舊的）。 */
  append(novelId: string, chapterId: string, entry: TraceEntry): Promise<void>;
  /** 依時間順序讀回這一章、這個階段的全部紀錄；沒有則回傳空陣列。 */
  read(novelId: string, chapterId: string, stage: Stage): Promise<TraceEntry[]>;
}
