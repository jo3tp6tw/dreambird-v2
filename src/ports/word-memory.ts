// 前文記憶：記住已經翻過的段落（只有原文），查某一段裡的名詞在前文哪些段落出現過、哪幾次最像。
// 翻譯後的檢查流程用它找出要對照的前文段落（文檔 05 §6）。
//
// 它只管原文：不保存譯文，也不保存任何「這個詞該怎麼翻」的結果。
// 查到的段落由流程自己去讀當時的譯文，每次都重新比對。

/** 段落在作品裡的順序：[第幾章（從 0 起）, 章內的段落編號]。 */
export type ParagraphOrder = readonly [chapter: number, paragraph: number];

export interface MemoryParagraph {
  /** 流程自己定的識別字串，查到時原樣拿回來 */
  key: string;
  order: ParagraphOrder;
  source: string;
}

export interface WordHit {
  key: string;
  /** 詞向量的相似度（0 到 1，越大越像） */
  similarity: number;
}

export interface WordLookup {
  word: string;
  /** 前文裡這個詞出現過的段落，最像的在前；不會是空的（前文沒出現過的詞不列出） */
  hits: WordHit[];
}

export interface LookupArgs {
  /** 要查的段落（原文） */
  sources: readonly string[];
  /** 只看順序在這之前的段落（前文） */
  before: ParagraphOrder;
  /** 詞表裡的人名與術語：跟它們位置重疊的名詞不查，也不算出現過 */
  excludeWords: readonly string[];
  /** 每個詞最多回傳幾段 */
  top?: number;
}

export type WordMemoryErrorKind = "unavailable" | "invalid-response";

export class WordMemoryError extends Error {
  constructor(
    message: string,
    readonly kind: WordMemoryErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "WordMemoryError";
  }
}

export interface WordMemory {
  /** 登記段落；同一個 key 再登記會覆蓋。已經算過的原文不會重算。 */
  remember(novelId: string, paragraphs: readonly MemoryParagraph[]): Promise<void>;
  /** 回傳的陣列跟 sources 一一對應；每個元素是那一段裡在前文出現過的名詞。 */
  lookup(novelId: string, args: LookupArgs): Promise<WordLookup[][]>;
}
