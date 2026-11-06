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
