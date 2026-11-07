import { z } from "zod";

/**
 * 輸入格式：一個 JSON 檔 = 一個章節，內容是陣列，一個 object = 一句。
 * 每個 object 剛好有一個 key，key 就是類型：
 *   { "title": "..." }      標題
 *   { "paragraph": "..." }  正文
 *   { "skip": ... }         不處理（不是文字等），內容不限
 */
const titleSchema = z.object({ title: z.string() }).strict();
const paragraphSchema = z.object({ paragraph: z.string() }).strict();
const skipSchema = z
  .object({ skip: z.unknown() })
  .strict()
  .refine((o) => "skip" in o, { message: "skip 的 key 必須存在" });

export const chapterItemSchema = z.union([titleSchema, paragraphSchema, skipSchema]);

export const chapterSchema = z.array(chapterItemSchema);

export type ChapterItem = z.infer<typeof chapterItemSchema>;
export type ItemType = "title" | "paragraph" | "skip";

export function parseChapter(json: unknown): ChapterItem[] {
  return chapterSchema.parse(json);
}

/**
 * 譯文檔：格式與章節檔相同，只差在標題可以是 null（還沒翻，標題另外由別的流程翻譯）。
 */
const translatedTitleSchema = z.object({ title: z.string().nullable() }).strict();

export const translationItemSchema = z.union([translatedTitleSchema, paragraphSchema, skipSchema]);

export type TranslationItem = z.infer<typeof translationItemSchema>;

export function parseTranslation(json: unknown): TranslationItem[] {
  return z.array(translationItemSchema).parse(json);
}

export function itemType(item: ChapterItem | TranslationItem): ItemType {
  if ("title" in item) return "title";
  if ("paragraph" in item) return "paragraph";
  return "skip";
}
