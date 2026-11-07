// 找出和一句話（例如章節標題）相關的段落（文檔 05 §5）。
//
// 斷詞不用字典：標點換成空白、照空白切成語節，每個語節切成相鄰兩個字（只有一個字的語節整個當一個詞），
// 不跨空白。語節後面接了助詞語尾也比對得到。排序用 BM25。

const PUNCTUATION = /[\p{P}\p{S}]/gu;

/** 語節（空白分開的單位），標點與符號視為空白。 */
function segments(text: string): string[] {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(PUNCTUATION, " ")
    .split(/\s+/)
    .filter((s) => s !== "");
}

/** 每個語節切成相鄰兩個字；一個字的語節整個當一個詞。 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const segment of segments(text)) {
    const chars = Array.from(segment);
    if (chars.length === 1) tokens.push(segment);
    for (let i = 0; i + 1 < chars.length; i++) tokens.push(`${chars[i]}${chars[i + 1]}`);
  }
  return tokens;
}

/** 去掉空白與標點，用於「段落是否包含整句」的比對（空格寫法不同也算）。 */
export function compact(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(PUNCTUATION, "").replace(/\s+/g, "");
}

export interface Bm25Options {
  k1: number;
  b: number;
}

export const DEFAULT_BM25: Bm25Options = { k1: 1.2, b: 0.75 };

/** 每份文件對查詢的 BM25 分數（與 documents 同順序）。 */
export function bm25Scores(query: string, documents: readonly string[], options: Bm25Options = DEFAULT_BM25): number[] {
  const docs = documents.map(tokenize);
  const n = docs.length;
  if (n === 0) return [];
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / n || 1;

  const terms = [...new Set(tokenize(query))];
  const df = new Map<string, number>();
  for (const term of terms) df.set(term, docs.filter((d) => d.includes(term)).length);

  return docs.map((doc) => {
    const counts = new Map<string, number>();
    for (const token of doc) counts.set(token, (counts.get(token) ?? 0) + 1);
    let score = 0;
    for (const term of terms) {
      const tf = counts.get(term) ?? 0;
      if (tf === 0) continue;
      const freq = df.get(term) ?? 0;
      const idf = Math.log(1 + (n - freq + 0.5) / (freq + 0.5));
      score += (idf * tf * (options.k1 + 1)) / (tf + options.k1 * (1 - options.b + (options.b * doc.length) / avgLength));
    }
    return score;
  });
}

export interface RelatedParagraph {
  /** 在 documents 裡的位置 */
  position: number;
  /** 去掉空白與標點後，段落包含整句查詢 */
  containsQuery: boolean;
  score: number;
}

/**
 * 和查詢相關的段落：先放「包含整句查詢」的段落，剩下的名額給 BM25 分數大於 0 的，最多 limit 個。
 * 都沒有就回傳空陣列。回傳依上述優先順序排列。
 */
export function relatedParagraphs(
  query: string,
  documents: readonly string[],
  limit: number,
  options: Bm25Options = DEFAULT_BM25,
): RelatedParagraph[] {
  const needle = compact(query);
  const scores = bm25Scores(query, documents, options);
  const all = documents.map((doc, position) => ({
    position,
    containsQuery: needle !== "" && compact(doc).includes(needle),
    score: scores[position] ?? 0,
  }));
  const exact = all.filter((p) => p.containsQuery);
  const ranked = all
    .filter((p) => !p.containsQuery && p.score > 0)
    .sort((a, b) => b.score - a.score || a.position - b.position);
  return [...exact, ...ranked].slice(0, limit);
}
