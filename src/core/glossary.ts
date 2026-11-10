import { z } from "zod";
import { DEFAULT_FUZZY, type FuzzyOptions, similar } from "./fuzzy";

// ---------- 詞表格式（文檔 03 v2） ----------
//
// - 術語：一個詞一筆，之後有譯名。
// - 角色：一個角色 = 一個人，底下有多個「叫法」（全名、只叫名字、暱稱…），每個叫法各有自己的譯名。
//   流程一收進來的每個人名先各自成為一個角色，之後由流程二、三歸成同一個。
// - 性別：男、女、不明。由多筆證據（票）累積，不明代表沒有證據或證據互相矛盾。
// - 進度：每一章完成了哪些流程。

export const STAGES = ["extract", "classify", "merge", "translate"] as const;
export type Stage = (typeof STAGES)[number];

const termSchema = z
  .object({
    source: z.string().min(1),
    translation: z.string().min(1).optional(),
    firstChapter: z.string().min(1),
  })
  .strict();

const formSchema = termSchema;

const genderSchema = z.enum(["male", "female", "unknown"]);

const characterSchema = z
  .object({
    id: z.string().regex(/^p\d+$/, "角色 id 必須是 p 加數字"),
    forms: z.array(formSchema).min(1),
    gender: genderSchema,
    genderVotes: z.object({ male: z.number().int().min(0), female: z.number().int().min(0) }).strict(),
    /** 每一票的原文依據（讓人看得到、也讓同一階段重跑時不會重複計票）。舊檔案沒有這個欄位時視為空。 */
    genderEvidence: z
      .array(
        z
          .object({
            chapter: z.string().min(1),
            gender: z.enum(["male", "female"]),
            quote: z.string().min(1),
            /** 這句依據前後各一段原文（投票當時記下，之後判斷性別衝突時用）。舊檔案沒有。 */
            before: z.string().optional(),
            after: z.string().optional(),
          })
          .strict(),
      )
      .default([]),
    /**
     * 票數男女都有時，由一次額外的判斷決定性別（例如角色中途變性、或合併時把別人併進來）。
     * votes 是判斷當時的票數；票數變了就要重新判斷。
     */
    genderJudgment: z
      .object({
        gender: genderSchema,
        note: z.string(),
        votes: z.object({ male: z.number().int().min(0), female: z.number().int().min(0) }).strict(),
      })
      .strict()
      .optional(),
  })
  .strict();

const progressSchema = z.record(
  z.string().min(1),
  z.object({ stages: z.array(z.enum(STAGES)) }).strict(),
);

export const glossarySchema = z
  .object({
    version: z.literal(2),
    terms: z.array(termSchema),
    characters: z.array(characterSchema),
    chapters: progressSchema,
  })
  .strict()
  .superRefine((g, ctx) => {
    const seen = new Set<string>();
    const sources = [...g.terms.map((t) => t.source), ...g.characters.flatMap((c) => c.forms.map((f) => f.source))];
    for (const source of sources) {
      if (seen.has(source)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `詞重複出現（術語與叫法共用同一個命名空間）：${source}` });
      }
      seen.add(source);
    }
    const ids = new Set<string>();
    for (const c of g.characters) {
      if (ids.has(c.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `角色 id 重複：${c.id}` });
      ids.add(c.id);
    }
  });

export type Glossary = z.infer<typeof glossarySchema>;
export type Term = z.infer<typeof termSchema>;
export type Form = z.infer<typeof formSchema>;
export type Character = z.infer<typeof characterSchema>;
export type Gender = z.infer<typeof genderSchema>;

export function emptyGlossary(): Glossary {
  return { version: 2, terms: [], characters: [], chapters: {} };
}

export function parseGlossary(json: unknown): Glossary {
  return glossarySchema.parse(json);
}

function clone(glossary: Glossary): Glossary {
  return structuredClone(glossary);
}

// ---------- 查詢 ----------

export function hasSource(glossary: Glossary, source: string): boolean {
  return (
    glossary.terms.some((t) => t.source === source) ||
    glossary.characters.some((c) => c.forms.some((f) => f.source === source))
  );
}

export function findCharacter(glossary: Glossary, id: string): Character | undefined {
  return glossary.characters.find((c) => c.id === id);
}

export function findCharacterBySource(glossary: Glossary, source: string): Character | undefined {
  return glossary.characters.find((c) => c.forms.some((f) => f.source === source));
}

// ---------- 性別 ----------

export function computeGender(votes: { male: number; female: number }): Gender {
  if (votes.male > 0 && votes.female === 0) return "male";
  if (votes.female > 0 && votes.male === 0) return "female";
  return "unknown";
}

/** 票數男女都有，代表證據互相衝突 */
export function hasGenderConflict(character: Pick<Character, "genderVotes">): boolean {
  return character.genderVotes.male > 0 && character.genderVotes.female > 0;
}

/** 角色的性別：票數一致就照票數；衝突時用額外判斷的結果（還沒判斷就是不明）。 */
export function resolveGender(character: Pick<Character, "genderVotes" | "genderJudgment">): Gender {
  if (hasGenderConflict(character) && character.genderJudgment) return character.genderJudgment.gender;
  return computeGender(character.genderVotes);
}

/**
 * 票數衝突，而且：還沒判斷過；或判斷之後新來的票跟目前的判斷矛盾
 * （判成女性之後又有男性的票，反之亦然；判成不明的話，有任何新票就再看一次）。
 * 跟目前的判斷一致的新票不用重判。
 */
export function needsGenderJudgment(character: Character): boolean {
  if (!hasGenderConflict(character)) return false;
  const judgment = character.genderJudgment;
  if (!judgment) return true;
  const newMale = character.genderVotes.male - judgment.votes.male;
  const newFemale = character.genderVotes.female - judgment.votes.female;
  if (judgment.gender === "female") return newMale > 0;
  if (judgment.gender === "male") return newFemale > 0;
  return newMale > 0 || newFemale > 0;
}

/** 記下性別判斷的結果 */
export function applyGenderJudgment(glossary: Glossary, id: string, judgment: { gender: Gender; note: string }): Glossary {
  const next = clone(glossary);
  const character = findCharacter(next, id);
  if (!character) return glossary;
  character.genderJudgment = { ...judgment, votes: { ...character.genderVotes } };
  character.gender = resolveGender(character);
  return next;
}

// ---------- 流程一：加入提取的詞 ----------

export interface Extraction {
  terms: string[];
  characters: string[];
}

export interface AddedWords {
  terms: string[];
  characters: string[];
}

function nextCharacterId(glossary: Glossary): string {
  const max = glossary.characters.reduce((n, c) => Math.max(n, Number(c.id.slice(1))), 0);
  return `p${max + 1}`;
}

/** 已經存在的詞（任何一種）忽略；新的人名各自成為一個角色，性別不明。 */
export function addExtraction(
  glossary: Glossary,
  extraction: Extraction,
  chapterId: string,
): { glossary: Glossary; added: AddedWords } {
  const next = clone(glossary);
  const added: AddedWords = { terms: [], characters: [] };

  // 人名先於術語：同一個字串同時被收成人名和術語時，以人名為準
  for (const source of extraction.characters) {
    if (hasSource(next, source)) continue;
    next.characters.push({
      id: nextCharacterId(next),
      forms: [{ source, firstChapter: chapterId }],
      gender: "unknown",
      genderVotes: { male: 0, female: 0 },
      genderEvidence: [],
    });
    added.characters.push(source);
  }
  for (const source of extraction.terms) {
    if (hasSource(next, source)) continue;
    next.terms.push({ source, firstChapter: chapterId });
    added.terms.push(source);
  }
  return { glossary: next, added };
}

// ---------- 命中（文字裡出現了哪些詞） ----------

export interface WordHits {
  terms: Term[];
  /** 文字裡出現了至少一個叫法的角色，presentForms 是出現的那些叫法 */
  characters: { character: Character; presentForms: string[] }[];
}

export function findHits(glossary: Glossary, text: string): WordHits {
  return {
    terms: glossary.terms.filter((t) => text.includes(t.source)),
    characters: glossary.characters.flatMap((character) => {
      const presentForms = character.forms.map((f) => f.source).filter((s) => text.includes(s));
      return presentForms.length > 0 ? [{ character, presentForms }] : [];
    }),
  };
}

// ---------- 流程二、三：歸組 ----------

export type MergeRefusal = "unknown-id" | "too-few";

/**
 * 把幾個角色合併成一個（歸組：把不同的叫法放在同一個角色底下）。
 * - 留下編號最小（最早出現）的那個角色。
 * - 各叫法的譯名原樣保留，合併不會改動任何譯名；已經有譯名的角色也可以合併。
 * - 叫法、性別票數與依據合併，性別重新計算。
 */
export function mergeCharacters(
  glossary: Glossary,
  ids: readonly string[],
): { glossary: Glossary; merged?: string; refused?: MergeRefusal } {
  const unique = [...new Set(ids)];
  if (unique.length < 2) return { glossary, refused: "too-few" };
  if (unique.some((id) => !findCharacter(glossary, id))) return { glossary, refused: "unknown-id" };

  const members = unique
    .map((id) => findCharacter(glossary, id) as Character)
    .sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));

  const base = members[0] as Character;
  const others = members.slice(1);

  const next = clone(glossary);
  const target = findCharacter(next, base.id) as Character;
  for (const other of others) {
    const source = findCharacter(next, other.id) as Character;
    target.forms.push(...source.forms);
    target.genderVotes.male += source.genderVotes.male;
    target.genderVotes.female += source.genderVotes.female;
    for (const evidence of source.genderEvidence) {
      const duplicate = target.genderEvidence.some(
        (e) => e.chapter === evidence.chapter && e.gender === evidence.gender && e.quote === evidence.quote,
      );
      if (!duplicate) target.genderEvidence.push(evidence);
    }
  }
  target.gender = resolveGender(target);
  const removed = new Set(others.map((o) => o.id));
  next.characters = next.characters.filter((c) => !removed.has(c.id));
  return { glossary: next, merged: target.id };
}

/**
 * 投一票。附上依據時，同一章、同一性別、同一句依據只算一票（重跑同一階段不會重複計票）。
 */
export function addGenderVote(
  glossary: Glossary,
  id: string,
  gender: "male" | "female",
  evidence?: { chapter: string; quote: string; before?: string; after?: string },
): Glossary {
  const next = clone(glossary);
  const character = findCharacter(next, id);
  if (!character) return glossary;
  if (evidence) {
    const quote = evidence.quote.trim();
    const duplicate = character.genderEvidence.some(
      (e) => e.chapter === evidence.chapter && e.gender === gender && e.quote === quote,
    );
    if (duplicate) return glossary;
    character.genderEvidence.push({
      chapter: evidence.chapter,
      gender,
      quote,
      ...(evidence.before && { before: evidence.before }),
      ...(evidence.after && { after: evidence.after }),
    });
  }
  character.genderVotes[gender] += 1;
  character.gender = resolveGender(character);
  return next;
}

/**
 * 候選組：新角色的叫法和其他角色的叫法「看起來像」，連通的角色成為一組。
 * 只回傳至少含一個新角色、且至少兩個角色的組。
 */
export function candidateGroups(
  glossary: Glossary,
  newIds: ReadonlySet<string>,
  options: FuzzyOptions = DEFAULT_FUZZY,
): string[][] {
  const characters = glossary.characters;
  const parent = new Map<string, string>(characters.map((c) => [c.id, c.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    return root;
  };
  const union = (a: string, b: string) => parent.set(find(a), find(b));

  for (let i = 0; i < characters.length; i++) {
    for (let j = i + 1; j < characters.length; j++) {
      const a = characters[i] as Character;
      const b = characters[j] as Character;
      if (!newIds.has(a.id) && !newIds.has(b.id)) continue; // 兩個舊角色之間不重新判斷
      const related = a.forms.some((fa) => b.forms.some((fb) => similar(fa.source, fb.source, options)));
      if (related) union(a.id, b.id);
    }
  }

  const groups = new Map<string, string[]>();
  for (const c of characters) {
    const root = find(c.id);
    groups.set(root, [...(groups.get(root) ?? []), c.id]);
  }
  return [...groups.values()].filter((ids) => ids.length >= 2 && ids.some((id) => newIds.has(id)));
}

// ---------- 流程四：譯名 ----------

export interface Word {
  source: string;
  kind: "term" | "person";
  characterId?: string;
  translation?: string;
}

export function allWords(glossary: Glossary): Word[] {
  return [
    ...glossary.terms.map((t) => ({ source: t.source, kind: "term" as const, ...(t.translation && { translation: t.translation }) })),
    ...glossary.characters.flatMap((c) =>
      c.forms.map((f) => ({
        source: f.source,
        kind: "person" as const,
        characterId: c.id,
        ...(f.translation && { translation: f.translation }),
      })),
    ),
  ];
}

/** 已翻譯、且跟這個詞看起來像的其他詞（只當參考）。 */
export function relatedTranslated(
  glossary: Glossary,
  source: string,
  options: FuzzyOptions = DEFAULT_FUZZY,
): Word[] {
  return allWords(glossary).filter(
    (w) => w.translation !== undefined && w.source !== source && similar(w.source, source, options),
  );
}

/** 寫入譯名。已經有譯名的不改（給了就固定）。 */
export function setTranslation(
  glossary: Glossary,
  source: string,
  translation: string,
): { glossary: Glossary; applied: boolean } {
  const next = clone(glossary);
  const term = next.terms.find((t) => t.source === source);
  if (term) {
    if (term.translation !== undefined) return { glossary, applied: false };
    term.translation = translation;
    return { glossary: next, applied: true };
  }
  for (const c of next.characters) {
    const form = c.forms.find((f) => f.source === source);
    if (form) {
      if (form.translation !== undefined) return { glossary, applied: false };
      form.translation = translation;
      return { glossary: next, applied: true };
    }
  }
  return { glossary, applied: false };
}

// ---------- 進度 ----------

export function completedStages(glossary: Glossary, chapterId: string): Stage[] {
  return glossary.chapters[chapterId]?.stages ?? [];
}

export function isChapterDone(glossary: Glossary, chapterId: string): boolean {
  const done = completedStages(glossary, chapterId);
  return STAGES.every((s) => done.includes(s));
}

export function isStageDone(glossary: Glossary, chapterId: string, stage: Stage): boolean {
  return completedStages(glossary, chapterId).includes(stage);
}

/** 這一章有沒有任何階段完成過。 */
export function hasProgress(glossary: Glossary, chapterId: string): boolean {
  return completedStages(glossary, chapterId).length > 0;
}

/** 在這個階段之前的階段（依流程順序）。 */
export function stagesBefore(stage: Stage): Stage[] {
  return STAGES.slice(0, STAGES.indexOf(stage));
}

/** 在這個階段之後的階段（依流程順序）。 */
export function stagesAfter(stage: Stage): Stage[] {
  return STAGES.slice(STAGES.indexOf(stage) + 1);
}

/**
 * 重設：清掉這個階段和之後所有階段的完成標記（只動進度，不回復已寫入的資料）。
 * 已翻譯的譯名仍然固定，不會因為重設而被改掉。
 */
export function resetStages(glossary: Glossary, chapterId: string, from: Stage): Glossary {
  const next = clone(glossary);
  const remaining = (next.chapters[chapterId]?.stages ?? []).filter((s) => STAGES.indexOf(s) < STAGES.indexOf(from));
  if (remaining.length === 0) delete next.chapters[chapterId];
  else next.chapters[chapterId] = { stages: remaining };
  return next;
}

export function markStage(glossary: Glossary, chapterId: string, stage: Stage): Glossary {
  const next = clone(glossary);
  const stages = new Set(next.chapters[chapterId]?.stages ?? []);
  stages.add(stage);
  next.chapters[chapterId] = { stages: STAGES.filter((s) => stages.has(s)) };
  return next;
}
