/**
 * 多章詞表流程的暫存：一個階段裡每次呼叫模型的結果，存起來讓中途失敗後重跑時不必再呼叫一次。
 * 暫存綁著一個指紋（這個階段開始時的詞表、章節範圍、原文、切塊設定）；指紋不同時舊的暫存作廢。
 * 錯誤沿用 NovelStoreError。
 */
export interface BatchCheckpoint {
  /** 沒有暫存時回傳 undefined。 */
  get(key: string): Promise<unknown | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

export interface BatchCheckpointStore {
  /** 打開一個階段的暫存；指紋跟上次不同時先清掉舊的。 */
  open(novelId: string, stage: string, fingerprint: string): Promise<BatchCheckpoint>;
  /** 清掉一個階段的暫存（階段完成後）。 */
  clear(novelId: string, stage: string): Promise<void>;
}
