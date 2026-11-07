import type { ChapterItem, TranslationItem } from "../core/chapter";
import type { NovelManifest } from "../core/novel";

export type NovelStoreErrorKind =
  | "not-found" // 找不到小說、章節或檔案
  | "invalid" // 格式、清單或對齊錯誤
  | "unsafe-path"; // id 不合法，或路徑逃出小說資料夾

export class NovelStoreError extends Error {
  constructor(
    message: string,
    readonly kind: NovelStoreErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "NovelStoreError";
  }
}

/** 流程與引擎只認得這個介面，不知道資料實際存在哪裡。 */
export interface NovelStore {
  getManifest(novelId: string): Promise<NovelManifest>;
  /** 原文章節（唯讀）。 */
  getSource(novelId: string, chapterId: string): Promise<ChapterItem[]>;
  /** 譯文。還沒翻過回傳 undefined；已存在但與原文不對齊時丟 invalid。 */
  getTranslation(novelId: string, chapterId: string): Promise<TranslationItem[] | undefined>;
  /** 儲存譯文。必須與原文對齊，否則丟 invalid 且不寫入任何東西。 */
  saveTranslation(novelId: string, chapterId: string, items: TranslationItem[]): Promise<void>;
}
