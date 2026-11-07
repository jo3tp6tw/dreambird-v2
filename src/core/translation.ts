import { type ChapterItem, type TranslationItem, itemType } from "./chapter";

export class AlignmentError extends Error {
  constructor(
    message: string,
    /** 第一個不對齊的位置（長度不同時為 undefined） */
    readonly index?: number,
  ) {
    super(message);
    this.name = "AlignmentError";
  }
}

/**
 * 檢查譯文與原文一一對應：
 * 長度相同，且每個位置的類型（key）相同。skip 的內容不檢查。
 */
export function assertAligned(source: readonly ChapterItem[], translation: readonly TranslationItem[]): void {
  if (source.length !== translation.length) {
    throw new AlignmentError(
      `譯文長度 ${translation.length} 與原文長度 ${source.length} 不同`,
    );
  }

  for (let i = 0; i < source.length; i++) {
    const s = source[i];
    const t = translation[i];
    if (!s || !t) continue; // 長度已檢查，不會發生；僅為通過 noUncheckedIndexedAccess

    const sourceType = itemType(s);
    const translationType = itemType(t);
    if (sourceType !== translationType) {
      throw new AlignmentError(
        `第 ${i} 個 object 類型不同：原文是 ${sourceType}，譯文是 ${translationType}`,
        i,
      );
    }
  }
}
