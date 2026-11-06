import type { ChapterItem } from "./chapter";
import { textLines } from "./text";

export interface PassageSource {
  id: string;
  items: readonly ChapterItem[];
}

export interface PassageTarget {
  /** 角色 id */
  id: string;
  /** 這個角色目前的各種叫法 */
  forms: readonly string[];
}

export interface Passage {
  chapterId: string;
  text: string;
}

export interface PassageOptions {
  maxPassages: number;
  maxPerTarget: number;
  /** 前後各帶幾行（只算 title / paragraph） */
  window: number;
  maxChars: number;
}

export const DEFAULT_PASSAGE_OPTIONS: PassageOptions = {
  maxPassages: 10,
  maxPerTarget: 2,
  window: 1,
  maxChars: 500,
};

interface Candidate {
  chapterOrder: number;
  chapterId: string;
  from: number; // 在該章 lines 陣列中的位置
  to: number;
  present: Set<string>;
  text: string;
}

/**
 * 依「這些詞出現的位置」取參考文本，供判斷是不是同一個人。
 * 優先挑兩個以上的角色同時出現在附近的位置（最直接的證據），
 * 再補上每個角色最早出現的幾處。結果依章節順序排列。
 */
export function collectPassages(
  chapters: readonly PassageSource[],
  targets: readonly PassageTarget[],
  options: PassageOptions = DEFAULT_PASSAGE_OPTIONS,
): Passage[] {
  const candidates: Candidate[] = [];

  chapters.forEach((chapter, chapterOrder) => {
    const lines = textLines(chapter.items);
    const presentAt = lines.map((line) => {
      const present = new Set<string>();
      for (const t of targets) if (t.forms.some((f) => line.text.includes(f))) present.add(t.id);
      return present;
    });

    lines.forEach((_, i) => {
      if ((presentAt[i] as Set<string>).size === 0) return;
      const from = Math.max(0, i - options.window);
      const to = Math.min(lines.length - 1, i + options.window);
      const present = new Set<string>();
      for (let k = from; k <= to; k++) for (const id of presentAt[k] as Set<string>) present.add(id);
      const text = lines
        .slice(from, to + 1)
        .map((l) => l.text)
        .join("\n");
      candidates.push({ chapterOrder, chapterId: chapter.id, from, to, present, text });
    });
  });

  const chosen: Candidate[] = [];
  const overlaps = (c: Candidate) =>
    chosen.some((o) => o.chapterOrder === c.chapterOrder && c.from <= o.to && o.from <= c.to);
  const take = (c: Candidate): boolean => {
    if (chosen.length >= options.maxPassages || overlaps(c)) return false;
    chosen.push(c);
    return true;
  };

  // 1. 同時出現兩個以上角色的位置（依出現的角色數多的優先，再依先後）
  const together = candidates
    .filter((c) => c.present.size >= 2)
    .sort((a, b) => b.present.size - a.present.size || a.chapterOrder - b.chapterOrder || a.from - b.from);
  for (const c of together) {
    if (chosen.length >= Math.ceil(options.maxPassages / 2)) break;
    take(c);
  }

  // 2. 每個角色最早出現的幾處
  for (const t of targets) {
    let count = chosen.filter((c) => c.present.has(t.id)).length;
    for (const c of candidates) {
      if (count >= options.maxPerTarget) break;
      if (!c.present.has(t.id)) continue;
      if (take(c)) count++;
    }
  }

  return chosen
    .sort((a, b) => a.chapterOrder - b.chapterOrder || a.from - b.from)
    .map((c) => ({ chapterId: c.chapterId, text: Array.from(c.text).slice(0, options.maxChars).join("") }));
}
