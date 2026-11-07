import type { ChapterAnalysis } from "../core/analysis";

/** 每章的分析檔（文檔 05 §5）。錯誤沿用 NovelStoreError（not-found / invalid / unsafe-path）。 */
export interface AnalysisStore {
  /** 還沒有分析檔時回傳 undefined；小說不存在丟 not-found；格式錯誤丟 invalid。 */
  get(novelId: string, chapterId: string): Promise<ChapterAnalysis | undefined>;
  save(novelId: string, analysis: ChapterAnalysis): Promise<void>;
  /** 刪除這章的分析檔；不存在也不報錯。 */
  remove(novelId: string, chapterId: string): Promise<void>;
}
