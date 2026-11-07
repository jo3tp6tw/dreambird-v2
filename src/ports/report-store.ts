import type { AnyStage } from "../core/stages";

/** 每個階段這章做了什麼（報告）。流程只認得這個介面。錯誤沿用 NovelStoreError。 */
export interface StageRecord {
  stage: AnyStage;
  chapterId: string;
  /** ISO 時間 */
  completedAt: string;
  report: unknown;
}

export interface ReportStore {
  /** 覆蓋同一章、同一階段先前的報告。 */
  save(novelId: string, chapterId: string, record: StageRecord): Promise<void>;
  /** 還沒有報告時回傳 undefined；小說不存在丟 not-found。 */
  get(novelId: string, chapterId: string, stage: AnyStage): Promise<StageRecord | undefined>;
}
