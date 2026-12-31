import { resolve } from 'node:path';

const MOVE_COMMAND = /(?:^|[;&|\n({'"])[ \t]*(?:cd|chdir|pushd|sl|(?:set|push)-location)(?![\w"'=:-])([^;&|\n)}]*)/gi;
const MOVE_OPTION = /(?:\bgit(?:\.exe)?(?:[ \t]+(?:-c[ \t]+[^\s-]\S*|--?\w[\w-]*(?:=\S*)?))*?[ \t]+-C|\s--prefix)(?![\w-])=?([^;&|\n)}]*)/g;
const TARGET = /^[ \t]*(?:(?:-(?:literal)?path|\/d|--)[ \t]+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'"]+))/i;
const MAX_FOLDERS = 8;

/**
 * Every folder a command's words could be meant from: the one it starts in, and those it goes to (`cd x`, `git -C x`,
 * `--prefix x`), each from all before it. Null when it goes to one that is amiss, or that its text doesn't plainly say.
 */
export function foldersOf(text: string, cwd: string, isAmiss: (path: string) => boolean, full: (word: string) => string): string[] | null {
  const folders = new Set([cwd]);
  for (const [, rest = ''] of [...text.matchAll(MOVE_COMMAND), ...text.matchAll(MOVE_OPTION)]) {
    const given = TARGET.exec(rest);
    const target = given?.[1] ?? given?.[2] ?? given?.[3];
    if (target === undefined) {
      if (/^[\s'"]*$/.test(rest)) continue;
      return null;
    }
    // git takes more than one, each from the one before.
    if (/[$%~*?`(@]|^-/.test(target) || /^[ \t]*\S+[ \t]+-C\s/.test(rest)) return null;
    for (const from of [...folders]) {
      const to = resolve(from, full(target));
      if (isAmiss(to)) return null;
      folders.add(to);
    }
    if (folders.size > MAX_FOLDERS) return null;
  }
  return [...folders];
}
