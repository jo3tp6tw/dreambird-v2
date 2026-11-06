/** 模糊配對的設定。語言相關的部分放在這裡，不寫死在流程裡。 */
export interface FuzzyOptions {
  /** 接在名字後面的語尾（韓文的 이、아、야 等），配對時先去掉 */
  vocativeSuffixes: readonly string[];
  /** 至少要有幾個連續的共同字才算像 */
  minShared: number;
}

export const DEFAULT_FUZZY: FuzzyOptions = {
  vocativeSuffixes: ["이", "아", "야"],
  minShared: 2,
};

function chars(text: string): string[] {
  return Array.from(text);
}

/** 去掉空白，並去掉結尾的語尾（名字至少 3 個字才去，避免把 2 個字的名字削掉）。 */
export function normalizeForm(form: string, options: FuzzyOptions = DEFAULT_FUZZY): string {
  const compact = form.replace(/\s+/g, "");
  const list = chars(compact);
  const last = list[list.length - 1];
  if (list.length >= 3 && last !== undefined && options.vocativeSuffixes.includes(last)) {
    return list.slice(0, -1).join("");
  }
  return compact;
}

/** 最長共同子字串的長度（以字元計）。 */
export function longestCommonSubstring(a: string, b: string): number {
  const x = chars(a);
  const y = chars(b);
  if (x.length === 0 || y.length === 0) return 0;
  let best = 0;
  let previous = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const current = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) {
      if (x[i - 1] === y[j - 1]) {
        const length = (previous[j - 1] ?? 0) + 1;
        current[j] = length;
        if (length > best) best = length;
      }
    }
    previous = current;
  }
  return best;
}

/**
 * 兩個詞「看起來像」：正規化後相同，或有至少 minShared 個連續的共同字。
 * 只是候選，不代表同一個人或同一個東西。
 */
export function similar(a: string, b: string, options: FuzzyOptions = DEFAULT_FUZZY): boolean {
  const na = normalizeForm(a, options);
  const nb = normalizeForm(b, options);
  if (na === "" || nb === "") return false;
  if (na === nb) return true;
  return longestCommonSubstring(na, nb) >= options.minShared;
}
