import { existsSync } from 'node:fs';
import { parse, resolve } from 'node:path';
import { isProtectedAgentPath, pathSegments } from '@otherbench/core/domain/agent-tools.js';

/**
 * Whether a command's text plainly names something Auto doesn't answer for: an AI's setup file, one of git's own, or a
 * place outside the chat's folders. By the text alone, in whichever shell, as `namesSecretFile` does it. A wrong yes
 * costs a card. What a script holds, a pattern stands for or a command puts together as it runs isn't seen here.
 */
export interface Reach {
  cwd: string;
  /** The chat's folders, by every spelling a command could use. */
  folders: readonly string[];
  /** Whether a path that can be looked at, links followed, is outside the folders or a setup file in them. */
  isAmiss: (path: string) => boolean;
}

/** Each of the chat's folders stands as one of these while the text is cut up, as a folder's name can have spaces. */
const FOLDER_MARK = 0xe000;
const MARKS = /[\uE000-\uE0FF]/;

export function reachesOut(command: string, { cwd, folders, isAmiss }: Reach): boolean {
  let text = withoutWrittenText(command)
    // The next line is still the same command.
    .replace(/[`\\^]\r?\n|(?<=[,=+])[ \t]*\r?\n/g, ' ')
    // `@{u}..` is git's, not a folder above.
    .replace(/@\{[\w-]+\}/g, 'x')
    .replace(/\b(https?|wss?|ftp|ssh|git)(\+\w+)?:\/\/[^\s'"`<>]*/gi, (url) => (/[\\/]\.\./.test(url) ? url : ' '))
    // What is left out is not reached.
    .replace(/-(notlike|notmatch|exclude)\s+('[^'\n]*'|"[^"$\n]*"|[\w.*\\/,-]+)/gi, ' ');
  text = withoutPrograms(text);
  // The longest first: one folder can be in another.
  const roots = [...new Set(folders)].sort((a, b) => b.length - a.length);
  roots.forEach((root, i) => (text = text.replace(spellings(root), String.fromCharCode(FOLDER_MARK + i))));

  if (NAMED_PLACE.some((place) => place.test(text)) || LONE_ROOT.test(text) || GOES_HOME.test(text) || (text.match(LONE_DRIVE) ?? []).some((drive) => existsSync(`${drive}\\`))) return true;

  const known = new Map<string, boolean>();
  const isThere = (path: string): boolean => {
    let there = known.get(path);
    if (there === undefined) known.set(path, (there = existsSync(path)));
    return there;
  };
  const isOut = (word: string): boolean => {
    // `!dist` leaves out, as `-Exclude` does.
    if (word === '' || word.startsWith('!')) return false;
    const mark = MARKS.exec(word);
    if (mark !== null) return isAmiss((roots[mark[0].charCodeAt(0) - FOLDER_MARK] ?? '') + word.slice(mark.index + 1));
    const drive = /(?:^-\w*?|^|[^A-Za-z])([A-Za-z]:[\\/].*)/.exec(word)?.[1];
    // `a:\s` is a pattern, unless there is such a drive.
    if (drive !== undefined) return /^.:\\[sSdDwWbBnrt](?![\w.])/.test(drive) && !isThere(drive.slice(0, 3)) ? false : isAmiss(drive);
    if (/^(\\\\|\/\/|\\{4})[\w.?$-]+[\\/]+[^\\/\s]/.test(word) || /^~\w*([\\/]|$)/.test(word)) return true;
    if (/^[\\/]/.test(word)) return isFromRoot(word);
    // `-o../x`
    const path = word.replace(/^-\w(?=\.\.([\\/]|$))/, '')
      // `./...` is Go's for everything in there.
      .replace(/(?<=[\\/])\.{3}$/, '');
    // `HEAD~1` looks like a Windows short name; `isAmiss` knows one that is there.
    if (isSetupName(path)) return true;
    // `-Path:../x`, `HEAD:../x`; and `C:x` is in whichever folder that drive is at.
    if (path.includes(':')) return path.split(':').some(isOut) || (/^[A-Za-z]:./.test(path) && isThere(path));
    const parts = path.split(/[\\/]+/);
    const up = parts.indexOf('..');
    if (up !== -1) return /[$%]/.test(parts.slice(0, up).join('/')) || isAmiss(path);
    // One that is there can be a link to anywhere.
    return isThere(resolve(cwd, parts[0] ?? '')) && isAmiss(path);
  };
  const isFromRoot = (word: string): boolean => {
    const [first = '', second] = word.split(/[\\/]+/).filter((part) => part !== '' && part !== '.');
    if (first === '' || /^\/dev\/(null|std\w+)$/.test(word)) return false;
    // bash on Windows writes `C:\` as `/c/`; `/c` alone is a program's switch.
    if (/^[A-Za-z]$/.test(first)) return second !== undefined && word.startsWith('/') && isThere(`${first}:\\`);
    // Any other is as likely a pattern (`\bfoo`), a switch or a web address (`/api/users`), so the folder has to be there.
    return (word.startsWith('/') && POSIX_FOLDERS.test(first)) || first === '..' || isThere(resolve(parse(cwd).root, first));
  };

  // Also as it reads with the quotes and escapes taken out: `."."/x`.
  const words = [text, text.replace(/[`'"^]/g, '')].flatMap((one) => one.split(/[\s'"\u2018-\u201f`,;|&<>(){}[\]=@#]+/));
  // And what is in quotes as a whole, for a name with a space.
  const quoted = [...text.matchAll(/'([^'\n]{1,400})'|"([^"\n]{1,400})"/g)].map((match) => match[1] ?? match[2] ?? '').filter((one) => /\s/.test(one));
  return [...new Set([...words, ...quoted])].some(isOut);
}

/** By a path's names alone: an AI's setup file, or one of git's own. A `~` counts for nothing. */
export function isSetupName(path: string): boolean {
  return isProtectedAgentPath(path.replaceAll('~', '-')) || pathSegments(path).includes('.git');
}

const HOME_NAMES = 'USERPROFILE|LOCALAPPDATA|APPDATA|HOMEPATH|HOMEDRIVE';
const FOLDER_VARIABLES = 'TEMP|TMP|PUBLIC|ONEDRIVE|PROGRAMDATA|PROGRAMFILES|PROGRAMW6432|ALLUSERSPROFILE|SYSTEMROOT|SYSTEMDRIVE|WINDIR|CODEX_HOME';
/** Places with a name of their own, in any of the shells and in code. A variable that isn't one of these counts only as the start of a path. */
const NAMED_PLACE = [
  new RegExp(`\\b(${HOME_NAMES})\\b|\\$\\{?HOME\\b|%HOME%|\\benv\\b\\W{1,3}HOME\\b`, 'i'),
  new RegExp(`\\benv\\b\\W{1,3}(${FOLDER_VARIABLES})\\b|%(${FOLDER_VARIABLES})%|\\$\\{?env:\\w+\\}?[\\\\/]|%\\w+%[\\\\/]`, 'i'),
  // PowerShell has no case for a variable, and `$temp` is anyone's.
  /\$\{?(TEMP|TMP|TMPDIR)\b/,
  /\bfile:\/\//i,
  /\b(HK(LM|CU|CR|U|CC)|Temp|WSMan|Cert):/i,
];
/** `C:` by itself, when there is such a drive; `{ c: 1 }` isn't one. */
const LONE_DRIVE = /(?<=^|[\s;|&'"])[A-Za-z]:(?=['"]?[ \t]*(-|[;|&)\r\n]|$))/g;
/** `ls /`, but not `-split '/'` or a sum. */
const LONE_ROOT = /(?<!-\w*(?:split|join|replace|match|like|eq|ne))\s(['"]?)[\\/]+\1(?=[ \t]*([;|&)\r\n]|$)|[ \t]+-[A-Za-z])/i;
/** bash and PowerShell 7 go to the home folder. */
const GOES_HOME = /(^|[;&|\n({])[ \t]*cd[ \t]*($|[;&|\r\n)}])/;
const POSIX_FOLDERS = /^(etc|home|root|usr|bin|opt|var|tmp|proc|sys|dev|mnt|srv|cygdrive)$/;

/** A folder's path with either slash, once or doubled, or as bash on Windows writes it (`/e/x`). */
function spellings(folder: string): RegExp {
  const [first = '', ...rest] = folder.replace(/[\\/]+$/, '').split(/[\\/]+/).map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
  const start = /^[A-Za-z]:$/.test(first) ? `(?:${first}|/${first.slice(0, 1)})` : first;
  return new RegExp(`(?<![\\w.:\\\\/-])${[start, ...rest].join('[\\\\/]+')}(?![^\\\\/\\s'"\`;,|&<>()\\]}])`, 'gi');
}

const FULL_PROGRAM = /^([A-Za-z]:[\\/]|\/(usr|bin)\/|\$\{?env:\w+(\(x86\))?\}?[\\/])/i;

/** The text without the programs it starts by their full path. One on another machine stays: Windows signs in to that. */
function withoutPrograms(text: string): string {
  const blank = (all: string, before: string, name: string): string => (FULL_PROGRAM.test(name) && !name.includes('..') && !name.includes('$(') ? `${before} ` : all);
  return text
    .replace(/(&\s*)'([^'\n]*)'/g, blank)
    .replace(/(&\s*)"([^"\n]*)"/g, blank)
    // Without `&` PowerShell takes what is in quotes for text, which it could hand on.
    .replace(/((?:^|[;|&\n])[ \t]*)"([^"\n]*\.(?:exe|cmd|bat|com))"(?!\s*\|)/gi, blank)
    .replace(/((?:^|[;|&\n({])[ \t]*)([^\s'";|&<>(){}]+)/g, blank);
}

const WRITER = /\b(set-content|add-content|out-file|WriteAllText|AppendAllText)\b/i;

/**
 * The text without the blocks (`@'…'@`, `<<'EOF'`) that it only writes to a file: code is full of `'../x'`. One that a
 * program could run as a script stays.
 */
function withoutWrittenText(command: string): string {
  const isWritten = (before: string, after: string): boolean => {
    const statement = before.slice(Math.max(before.lastIndexOf('\n'), before.lastIndexOf(';'), before.lastIndexOf('|')) + 1);
    const next = /^\s*\)?[ \t]*\|\s*([^\s|;]+)/.exec(after)?.[1];
    if (next !== undefined) return WRITER.test(next);
    if (WRITER.test(statement)) return true;
    const name = /^\s*\$(\w+)\s*=\s*$/.exec(statement)?.[1];
    if (name === undefined) return false;
    const uses = after.split(/[;\n]/).filter((line) => new RegExp(`\\$\\{?${name}\\b`, 'i').test(line));
    return uses.length > 0 && uses.every((line) => WRITER.test(line));
  };
  return command
    .replace(/@'[ \t]*\r?\n[^]*?\n'@|@"[ \t]*\r?\n[^$]*?\n"@/g, (block, at: number) => (isWritten(command.slice(0, at), command.slice(at + block.length)) ? ' x ' : block))
    .replace(/^([ \t]*cat[ \t]*>>?[ \t]*[^\s|;&<>]+[ \t]*<<[ \t]*'(\w+)'[ \t]*\r?\n)[^]*?\n\2(?=\r?\n|$)/gm, '$1');
}
