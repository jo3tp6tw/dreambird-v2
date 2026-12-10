import { STAGES, type Stage } from "./glossary";

// 所有階段：詞表的六個（文檔 03）+ 翻譯的四個（文檔 05）。
// 報告與呼叫紀錄以階段分檔，兩種都用這份清單。

export const TRANSLATION_STAGES = ["pov", "translate-text", "review-text", "translate-title"] as const;
export type TranslationStage = (typeof TRANSLATION_STAGES)[number];

export const ALL_STAGES = [...STAGES, ...TRANSLATION_STAGES] as const;
export type AnyStage = Stage | TranslationStage;

export function isAnyStage(value: string): value is AnyStage {
  return (ALL_STAGES as readonly string[]).includes(value);
}

export function isTranslationStage(value: string): value is TranslationStage {
  return (TRANSLATION_STAGES as readonly string[]).includes(value);
}
