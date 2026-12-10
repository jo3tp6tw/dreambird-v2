// 驗證者：同一件事有好幾份候選答案時，挑出最好的一份（文檔 05 §4「翻多份再挑」）。

export interface SelectArgs {
  /** 任務與它的輸入 */
  problem: string;
  /** 給驗證者的補充說明 */
  note: string;
  /** 評分標準：名稱 → 說明。每多一條，比較次數就多一倍 */
  criteria: Readonly<Record<string, string>>;
  /** 至少兩份 */
  candidates: readonly string[];
  signal?: AbortSignal;
}

export interface Selection {
  /** 選中的是 candidates 的第幾份（從 0 起） */
  index: number;
  /** 跟 candidates 一一對應，越高越好 */
  scores: number[];
}

export type VerifierErrorKind = "unavailable" | "failed" | "invalid-response" | "aborted";

export class VerifierError extends Error {
  constructor(
    message: string,
    readonly kind: VerifierErrorKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "VerifierError";
  }
}

export interface Verifier {
  /** 挑不出來（連不上、模型沒給出可讀的分數）就丟 VerifierError，不會隨便選一份。 */
  select(args: SelectArgs): Promise<Selection>;
}
