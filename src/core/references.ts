import { DEFAULT_FUZZY, longestCommonSubstring, normalizeForm, similar } from "./fuzzy";
import type { Word } from "./glossary";

// 譯名步驟要附給模型的「參考」怎麼挑。
// 預設（DEFAULT_REFERENCES）是實驗 exp/term-refs 的設計 D：2 字模糊配對 + 包含關係 + 小塊原文中已譯術語。
// ORIGINAL_REFERENCES 是之前的行為（只有 2 字模糊配對），留著做對照。

export interface ReferenceStrategy {
  /** 術語找相關詞時，至少要有幾個連續的共同字（人名固定沿用 DEFAULT_FUZZY） */
  termMinShared: number;
  /** 術語：一個詞完整出現在另一個詞裡面，也算相關（갤 ↔ 갤러리、갤질） */
  containment: boolean;
  /** 另外附上：這個小塊原文裡出現、已有譯名的術語 */
  chunkTerms: boolean;
  /** 每個詞最多附幾個相關詞；0 = 不限 */
  maxRelated: number;
  /** 小塊術語最多附幾個；0 = 不限 */
  maxChunkTerms: number;
}

export const ORIGINAL_REFERENCES: ReferenceStrategy = {
  termMinShared: 2,
  containment: false,
  chunkTerms: false,
  maxRelated: 0,
  maxChunkTerms: 0,
};

export const DEFAULT_REFERENCES: ReferenceStrategy = {
  termMinShared: 2,
  containment: true,
  chunkTerms: true,
  maxRelated: 10,
  maxChunkTerms: 30,
};

type Translated = Word & { translation: string };

function contains(a: string, b: string): boolean {
  const na = normalizeForm(a);
  const nb = normalizeForm(b);
  return na !== "" && nb !== "" && (na.includes(nb) || nb.includes(na));
}

/** 分數越高越相關：包含關係優先，其次是最長共同子字串。 */
function score(source: string, other: string): number {
  const shared = longestCommonSubstring(normalizeForm(source), normalizeForm(other));
  return (contains(source, other) ? 1000 : 0) + shared;
}

/** 取前 limit 個，但輸出時維持原本的順序（詞表順序）。 */
function topK<T>(items: readonly T[], limit: number, rank: (item: T) => number): T[] {
  if (limit <= 0 || items.length <= limit) return [...items];
  const keep = new Set(
    items
      .map((item, i) => ({ item, i, s: rank(item) }))
      .sort((a, b) => b.s - a.s || a.i - b.i)
      .slice(0, limit)
      .map((x) => x.item),
  );
  return items.filter((item) => keep.has(item));
}

/** 已翻譯、且跟這個詞相關的其他詞（只當參考）。同角色的叫法不算（另外以「同一角色的其他叫法」提供）。 */
export function relatedFor(
  word: Pick<Word, "source" | "kind" | "characterId">,
  translated: readonly Translated[],
  strategy: ReferenceStrategy = DEFAULT_REFERENCES,
): Translated[] {
  const candidates = translated.filter((w) => {
    if (w.source === word.source) return false;
    if (word.characterId && w.characterId === word.characterId) return false;
    if (word.kind === "person") return similar(w.source, word.source, DEFAULT_FUZZY);
    if (similar(w.source, word.source, { ...DEFAULT_FUZZY, minShared: strategy.termMinShared })) return true;
    return strategy.containment && contains(w.source, word.source);
  });
  return topK(candidates, strategy.maxRelated, (w) => score(word.source, w.source));
}

/** 這個小塊原文裡出現、已有譯名的術語。長的（比較具體的）優先。 */
export function chunkTermsFor(
  text: string,
  translated: readonly Translated[],
  strategy: ReferenceStrategy = DEFAULT_REFERENCES,
): Translated[] {
  if (!strategy.chunkTerms) return [];
  const hits = translated.filter((w) => w.kind === "term" && text.includes(w.source));
  return topK(hits, strategy.maxChunkTerms, (w) => Array.from(w.source).length);
}

export interface ComponentIssue {
  source: string;
  translation: string;
  component: string;
  componentTranslation: string;
}

/**
 * 一致性檢查：術語 A 包含已翻譯的術語 B（例如 갤질 包含 갤），但 A 的譯名裡沒有 B 的譯名。
 * 不一定是錯（可能需要意譯），只列出來給人看。
 */
export function componentIssues(translated: readonly Translated[]): ComponentIssue[] {
  const terms = translated.filter((w) => w.kind === "term");
  const issues: ComponentIssue[] = [];
  for (const a of terms) {
    for (const b of terms) {
      if (a === b) continue;
      const na = normalizeForm(a.source);
      const nb = normalizeForm(b.source);
      if (na === nb || !na.includes(nb)) continue;
      if (!a.translation.includes(b.translation)) {
        issues.push({ source: a.source, translation: a.translation, component: b.source, componentTranslation: b.translation });
      }
    }
  }
  return issues;
}
