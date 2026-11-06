import type { Glossary } from "../core/glossary";

/** 流程只認得這個介面。錯誤沿用 NovelStoreError（not-found / invalid / unsafe-path）。 */
export interface GlossaryStore {
  /** 小說存在但還沒有詞表時回傳空詞表；小說不存在丟 not-found；格式錯誤丟 invalid。 */
  get(novelId: string): Promise<Glossary>;
  save(novelId: string, glossary: Glossary): Promise<void>;
}
