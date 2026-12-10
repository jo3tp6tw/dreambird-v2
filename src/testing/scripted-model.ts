import type { LlmInput } from "../ports/llm";

/**
 * 流程測試用的「劇本」：不依賴真的模型，依步驟與輸入給出合理的答案。
 * 劇本只認得幾個固定的詞，所以測試用的小說也只用這幾個詞。
 */
export const SCRIPT = {
  terms: ["상태창"],
  people: ["나현이", "백나현"],
  translations: { 나현이: "娜賢", 백나현: "白娜賢", 상태창: "狀態視窗" } as Record<string, string>,
};

export type StepName =
  | "extract-names"
  | "extract-terms"
  | "classify-characters"
  | "merge-characters"
  | "translate-names"
  | "translate-terms";

function lineWith(text: string, needle: string): string | undefined {
  return text.split("\n").find((l) => l.includes(needle));
}

function sectionAfter(text: string, marker: string): string {
  const at = text.indexOf(marker);
  return at < 0 ? "" : text.slice(at + marker.length);
}

export function scriptedAnswer(step: StepName, input: LlmInput): unknown {
  const user = input.messages[0]?.content ?? "";

  if (step === "extract-names" || step === "extract-terms") {
    const known = user.includes("【文本】") ? user.slice(0, user.indexOf("【文本】")) : "";
    const text = sectionAfter(user, "【文本】");
    const fresh = (w: string) => text.includes(w) && !known.includes(w);
    return step === "extract-names" ? { characters: SCRIPT.people.filter(fresh) } : { terms: SCRIPT.terms.filter(fresh) };
  }

  if (step === "classify-characters") {
    const list = user.slice(0, user.indexOf("【参考文本】"));
    const ids = [...list.matchAll(/\[(p\d+)\]/g)].map((m) => m[1] as string);
    const hasMatch = lineWith(sectionAfter(user, "【参考文本】"), "백나현");
    return ids.length >= 2 && hasMatch ? { same: [{ ids }] } : { same: [] };
  }

  if (step === "merge-characters") {
    const list = user.slice(0, user.indexOf("【文本】"));
    const text = sectionAfter(user, "【文本】");
    const hasClue = lineWith(text, "그녀");
    const target = list.split("\n").find((l) => l.includes("백나현"));
    const id = target ? /\[(p\d+)\]/.exec(target)?.[1] : undefined;
    return { same: [], genders: hasClue && id ? [{ id, gender: "female" }] : [] };
  }

  // translate-names／translate-terms：清單裡只會有其中一種
  const list = user.slice(0, user.indexOf("【文本】"));
  const translations = list
    .split("\n")
    .map((l) => /^\d+\. (.+?)（/.exec(l)?.[1])
    .filter((w): w is string => w !== undefined && w in SCRIPT.translations)
    .map((source) => ({ source, translation: SCRIPT.translations[source] as string }));
  return { translations };
}

/** 依 meta.step 分派的 handler，給 createHandlerModel 用。 */
export function scriptedHandler(input: LlmInput): unknown {
  if (input.meta?.step === "pick-doubtful") return { recheck: [] }; // 複查預設什麼都不挑
  return scriptedAnswer(input.meta?.step as StepName, input);
}

/** HTTP 版（e2e）用：依 json schema 的欄位判斷是哪個步驟。 */
export function stepFromSchemaKeys(keys: readonly string[]): StepName {
  // 人名和術語的譯名步驟格式一樣，劇本的答案也一樣（照清單回答），用哪個名字都可以
  if (keys.includes("translations")) return "translate-names";
  if (keys.includes("genders")) return "merge-characters";
  if (keys.includes("same")) return "classify-characters";
  return keys.includes("characters") ? "extract-names" : "extract-terms";
}
