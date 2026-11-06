import type { LlmAdapter, LlmModel } from "../../ports/llm";

/** bindModel 需要的 profile 欄位；完整的 profile 型別由 config 層定義。 */
export interface BindableProfile {
  id: string;
  model: string;
  /** 該供應商專屬的原始選項，由 adapter 自己驗證 */
  options: unknown;
}

/** 把 profile 與 adapter 綁成步驟使用的 LlmModel。options 在這裡驗證一次。 */
export function bindModel<O>(adapter: LlmAdapter<O>, profile: BindableProfile): LlmModel {
  const options = adapter.parseOptions(profile.options);
  return {
    profileId: profile.id,
    generate: (input) => adapter.generate({ ...input, model: profile.model, options }),
  };
}
