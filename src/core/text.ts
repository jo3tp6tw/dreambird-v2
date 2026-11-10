import { type ChapterItem, itemType } from "./chapter";

export interface TextLine {
  /** 在原章節中的 index */
  index: number;
  text: string;
}

/** 只取 title 與 paragraph（skip 不算文字），保留原 index。 */
export function textLines(items: readonly ChapterItem[]): TextLine[] {
  const lines: TextLine[] = [];
  items.forEach((item, index) => {
    const type = itemType(item);
    if (type === "title") lines.push({ index, text: (item as { title: string }).title });
    else if (type === "paragraph") lines.push({ index, text: (item as { paragraph: string }).paragraph });
  });
  return lines;
}

/** 一串 object 的純文字（title 與 paragraph，以換行相接），用於命中與出處檢查。 */
export function itemsText(items: readonly ChapterItem[]): string {
  return textLines(items)
    .map((l) => l.text)
    .join("\n");
}

/**
 * 某句依據所在那一段的前一段與後一段（只算文字段落，skip 不算）；各自最多 maxChars 字
 * （前一段留尾巴、後一段留開頭，離依據近的部分比較有用）。找不到那一段就都是 undefined。
 */
export function surroundingText(
  items: readonly ChapterItem[],
  quote: string,
  maxChars = 200,
): { before?: string; after?: string } {
  const lines = textLines(items);
  const first = quote.split(/\n+/)[0]?.trim() ?? "";
  if (first === "") return {};
  const at = lines.findIndex((l) => quoteIn(l.text, first));
  if (at < 0) return {};
  const prev = lines[at - 1]?.text.trim();
  const next = lines[at + 1]?.text.trim();
  return {
    ...(prev && { before: prev.length > maxChars ? `…${prev.slice(-maxChars)}` : prev }),
    ...(next && { after: next.length > maxChars ? `${next.slice(0, maxChars)}…` : next }),
  };
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const EDGE_PUNCTUATION = /^[\s"'“”‘’「」『』\[\]()（）…·.,，。、!?！？-]+|[\s"'“”‘’「」『』\[\]()（）…·.,，。、!?！？-]+$/g;

/** 依據檢查：引用的句子是否真的在文本裡。空白差異與頭尾的標點引號不算。 */
export function quoteIn(haystack: string, quote: string): boolean {
  const hay = collapse(haystack);
  const raw = collapse(quote);
  if (raw === "") return false;
  if (hay.includes(raw)) return true;
  const trimmed = raw.replace(EDGE_PUNCTUATION, "");
  return trimmed.length >= 2 && hay.includes(trimmed);
}
