import { posix } from "node:path";
import { z } from "zod";

/** id（小說與章節）：英數字開頭，之後可含 . _ -。同時也是安全的路徑片段。 */
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isSafeId(value: string): boolean {
  return SAFE_ID.test(value);
}

/** 清單裡的 file：相對於小說資料夾、用 / 分隔、不含 .. 、以 .json 結尾。 */
export function isSafeRelativeFile(file: string): boolean {
  if (file.includes("\\")) return false;
  if (posix.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return false;
  if (!file.endsWith(".json")) return false;
  const segments = file.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;
  return posix.normalize(file) === file;
}

const idSchema = z.string().regex(SAFE_ID, "id 只能由英數字與 . _ - 組成，且以英數字開頭");
const fileSchema = z
  .string()
  .refine(isSafeRelativeFile, "file 必須是相對路徑、用 / 分隔、不含 ..、以 .json 結尾");

export const manifestSchema = z
  .object({
    id: idSchema,
    chapters: z.array(z.object({ id: idSchema, file: fileSchema })).min(1),
  })
  .superRefine((manifest, ctx) => {
    const ids = new Set<string>();
    const names = new Set<string>();
    manifest.chapters.forEach((chapter, i) => {
      if (ids.has(chapter.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["chapters", i, "id"],
          message: `章節 id 重複: ${chapter.id}`,
        });
      }
      ids.add(chapter.id);

      const name = posix.basename(chapter.file);
      if (names.has(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["chapters", i, "file"],
          message: `檔名重複: ${name}（譯文檔以檔名對應，檔名不能重複）`,
        });
      }
      names.add(name);
    });
  });

export type NovelManifest = z.infer<typeof manifestSchema>;
export type ChapterRef = NovelManifest["chapters"][number];

export function parseManifest(json: unknown): NovelManifest {
  return manifestSchema.parse(json);
}

export const TRANSLATIONS_DIR = "translations";

/** 原文檔對應的譯文檔位置（相對於小說資料夾）：translations/<原文檔檔名>。 */
export function translationFile(file: string): string {
  return posix.join(TRANSLATIONS_DIR, posix.basename(file));
}

export interface ChapterPosition {
  /** 在清單中的位置，從 0 起算 */
  index: number;
  chapter: ChapterRef;
  previous?: ChapterRef;
  next?: ChapterRef;
}

/** 依清單順序找出某章節及其前後章。找不到回傳 undefined。 */
export function locateChapter(
  manifest: NovelManifest,
  chapterId: string,
): ChapterPosition | undefined {
  const index = manifest.chapters.findIndex((c) => c.id === chapterId);
  const chapter = manifest.chapters[index];
  if (index < 0 || !chapter) return undefined;

  const position: ChapterPosition = { index, chapter };
  const previous = manifest.chapters[index - 1];
  const next = manifest.chapters[index + 1];
  if (previous) position.previous = previous;
  if (next) position.next = next;
  return position;
}
