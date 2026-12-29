/**
 * A project's own rules (`AGENTS.md`, `CLAUDE.md` and what they import), for
 * the engines that don't read them themselves (`engineTraits(...).readsProjectFiles`).
 * Which files, in what order and how much of them is decided here; reading
 * them, and refusing what may not be read, is the caller's (server
 * shared/rules-loader.ts). Pure, and browser-safe.
 */

/** The most of the rules' own text a prompt carries, every file together. */
export const RULES_CHAR_LIMIT = 100_000;
/** The most of the notes index (`MEMORY.md`) a prompt carries, apart from the rules' own limit. */
export const NOTES_INDEX_LIMIT = 25_000;
/** How many imports deep a rules file is followed. */
export const IMPORT_DEPTH = 5;
/** How many imports are looked up in all, so a file naming thousands can't hold the server up. */
const IMPORT_LOOKUPS = 500;

/**
 * Reads a file by its path in the chat's folder. Null: not there, not text, or
 * not allowed. `onlyCheck` asks only whether it is there: the text isn't used,
 * so the file needn't be opened.
 */
export type RuleReader = (relPath: string, onlyCheck?: boolean) => string | null;

export interface ProjectRules {
  text: string;
  /** The project's files the text came from, in order. */
  files: string[];
  /** Whether the text stopped at `RULES_CHAR_LIMIT`, or at `maxChars`. */
  cut: boolean;
  /** Imports left out for where they are: too deep, or outside the chat's folder. What `read` refused is the caller's to know. */
  skipped: string[];
}

const AGENTS_MD = 'AGENTS.md';
/** The first of these with any text is the project's rules. */
const MAIN_FILES = [AGENTS_MD, 'CLAUDE.md', '.claude/CLAUDE.md'];
const LOCAL_FILE = 'CLAUDE.local.md';

/**
 * The rules for a chat's folder: the user's global ones, the project's main
 * file, then `CLAUDE.local.md`, each file followed by what it imports.
 * `leaveOutAgentsMd` is for an engine that reads `AGENTS.md` itself.
 * `maxChars` is the most the whole text may be, its headings counted, for a
 * model with a small context window. `RULES_CHAR_LIMIT` holds either way.
 */
export function collectRules(i: { read: RuleReader; globalRules: string | null; leaveOutAgentsMd: boolean; maxChars?: number }): ProjectRules {
  const parts: string[] = [];
  const files: string[] = [];
  const skipped = new Set<string>();
  const included = new Set<string>();
  /** The fewest imports deep each file was met at: met again nearer the top, its own imports get another go. */
  const metAt = new Map<string, number>();
  let size = 0;
  /** The same with the headings, and the blank lines between texts. */
  let whole = 0;
  let cut = false;
  let lookups = 0;

  /** Adds a text under its heading, unless the same text is there already. True when it was added. */
  const include = (heading: string, body: string): boolean => {
    if (body === '' || included.has(body)) return false;
    included.add(body);
    const top = `### ${heading}\n\n`;
    const start = whole + (parts.length === 0 ? 0 : 2) + top.length;
    const room = Math.min(RULES_CHAR_LIMIT - size, (i.maxChars ?? Infinity) - start);
    if (body.length > room) cut = true;
    if (room <= 0) return false;
    const kept = cutText(body, room);
    size += kept.length;
    whole = start + kept.length;
    parts.push(top + kept);
    return true;
  };

  const add = (path: string, from: string | null, depth: number): void => {
    if (cut || (metAt.get(path) ?? Infinity) <= depth) return;
    if (from !== null && ++lookups > IMPORT_LOOKUPS) {
      skipped.add(`imports after the first ${IMPORT_LOOKUPS}`);
      return;
    }
    const tooDeep = depth > IMPORT_DEPTH;
    const text = i.read(path, tooDeep);
    if (text === null) {
      metAt.set(path, 0);
      return;
    }
    if (tooDeep) {
      skipped.add(path);
      return;
    }
    metAt.set(path, depth);
    const body = tidy(text);
    if (include(`${path}${from === null ? '' : ` (imported by ${from})`}`, body)) files.push(path);
    for (const imported of importsOf(body)) {
      const resolved = resolveImport(path, imported);
      if (resolved !== null) add(resolved, path, depth + 1);
      else if (looksLikeDocument(imported)) skipped.add(imported);
    }
  };

  if (i.globalRules !== null) {
    const body = tidy(i.globalRules);
    include("The user's own rules, for every project", body);
    // Its imports are named against the user's config folder, which `read` doesn't reach.
    for (const imported of importsOf(body)) if (looksLikeDocument(imported)) skipped.add(`~/.claude: ${imported}`);
  }
  const main = MAIN_FILES.find((path) => {
    const text = tidy(i.read(path) ?? '');
    return text !== '' && !isRulesPointer(path, text);
  });
  if (main === AGENTS_MD && i.leaveOutAgentsMd) metAt.set(AGENTS_MD, 0);
  else if (main !== undefined) add(main, null, 0);
  add(LOCAL_FILE, null, 0);

  return { text: parts.join('\n\n'), files, cut, skipped: [...skipped].filter((path) => !files.includes(path)) };
}

/** The rules as a block of the system prompt. */
export function projectRulesPrompt(text: string): string {
  return `# Project rules
The rules kept with this chat's folder. Follow them unless the user says otherwise in this chat.
A subfolder may have its own AGENTS.md or CLAUDE.md: read it before working there.

${text}`;
}

/**
 * The project's notes as a block of the system prompt: the folder they are in
 * and their index. A null index is one that is there but couldn't be read.
 * `readsFiles`: whether the profile has file reading, so a note can be opened.
 */
export function projectNotesPrompt(folder: string, index: string | null, readsFiles: boolean): string {
  return `# Project notes
Notes earlier chats kept about this project, in ${folder}
Their index, MEMORY.md, is below, a line for each note.${readsFiles ? ' When a line bears on the work, read that note first, by its absolute path in that folder.' : ''} A note says what was true when it was written: check it still is.

${index === null ? "The index couldn't be read." : index === '' ? 'There are no notes yet.' : index}`;
}

/** The notes index as a prompt carries it, before it is cut at `NOTES_INDEX_LIMIT`. */
export const tidyNotesIndex = (text: string): string => tidy(text);

const tidy = (text: string): string => text.replace(/\r\n?/g, '\n').trim();

/** The first `max` characters, never ending in half of a character stored as two. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max);
}

/** An import worth saying was left out, not a mention in prose (`@name`, `@/lib/x.ts`). */
const looksLikeDocument = (imported: string): boolean => /\.(md|mdx|markdown|txt)$/i.test(imported);

/** The `@path` imports in a CLAUDE.md, outside fenced code and inline code, as Claude Code reads them. */
export function importsOf(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const plain = line.replace(/`[^`]*`/g, '');
    for (const m of plain.matchAll(/(?:^|\s)@([^\s`]+)/g)) {
      // Punctuation after it, cut by hand: a regex anchored at the end is slow on a long run of dots.
      const word = m[1] ?? '';
      let end = word.length;
      while (end > 0 && '),.;:'.includes(word.charAt(end - 1))) end--;
      if (end > 0) out.push(word.slice(0, end));
    }
  }
  return out;
}

/**
 * Whether a rules file only points to the project's `AGENTS.md`: `@AGENTS.md`
 * at the top, `@../AGENTS.md` in `.claude`. It is never the rules itself.
 */
export function isRulesPointer(path: string, text: string): boolean {
  const line = text.trim();
  return /^@\S+$/.test(line) && resolveImport(path, line.slice(1)) === AGENTS_MD;
}

/**
 * An import's path in the repository, relative to the importing file's folder,
 * or null when it points outside the repository (home, absolute, `..` past the
 * top) or isn't a plain path.
 */
export function resolveImport(from: string, imported: string): string | null {
  if (imported.startsWith('~') || imported.startsWith('/') || /^[A-Za-z]:/.test(imported) || imported.includes('\\') || imported.includes(':')) return null;
  const segments = from.split('/').slice(0, -1);
  for (const s of imported.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(s);
  }
  const path = segments.join('/');
  return path === '' ? null : path;
}
