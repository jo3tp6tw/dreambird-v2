import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/** 在 root 底下建立一本小說：每章是一個標準格式的 object 陣列。章節 id 為 c1、c2…。 */
export async function writeNovel(root: string, novelId: string, chapters: unknown[][]): Promise<void> {
  const dir = path.join(root, novelId);
  await mkdir(path.join(dir, "chapters"), { recursive: true });
  const refs = chapters.map((_, i) => ({ id: `c${i + 1}`, file: `chapters/${String(i + 1).padStart(3, "0")}.json` }));
  await writeFile(path.join(dir, "novel.json"), JSON.stringify({ id: novelId, chapters: refs }));
  for (const [i, items] of chapters.entries()) {
    await writeFile(path.join(dir, "chapters", `${String(i + 1).padStart(3, "0")}.json`), JSON.stringify(items));
  }
}

/** 測試用：暫存的小說根目錄，裡面有 novel-a（三章）。用字配合 scripted-model 的劇本。 */
export async function createTempNovels(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "novels-"));
  await writeNovel(root, "novel-a", [
    [{ title: "1화" }, { paragraph: "나현이는 창가에 앉아 있었다." }, { skip: "***" }, { paragraph: "상태창이 열렸다." }],
    [{ title: "2화" }, { paragraph: "마지막으로 백나현. 이쪽은 1학년이었다." }, { paragraph: "그녀는 상태창을 닫았다." }],
    [{ title: "3화" }, { paragraph: "백나현은 조용히 웃었다." }],
  ]);
  return root;
}
