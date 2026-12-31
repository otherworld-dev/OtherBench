import { readShellLine, type ShellCommand, type ShellWord } from './shell-line.js';

/**
 * Which of Codex's shell commands only read files. Codex has no file-reading tool of its own: it reads with
 * `Get-Content`, `rg` and `git`, and a card for each would make "ask on changes" ask about everything.
 *
 * It is a short list of commands and options known to be harmless. Whatever isn't on it, or could be read two ways,
 * is an ordinary command and gets a card: a wrong "no" costs a click, a wrong "yes" runs something unasked.
 *
 * Codex doesn't tell its hook which shell it will use, and the model can pick `cmd` or `bash` over PowerShell (seen
 * with 0.180.0), so a command counts only if it is harmless in all three. That is why much that PowerShell would take
 * as plain text is refused here: `|` or `&` in quotes (cmd acts on them), a quote inside quotes (it shifts where cmd
 * and Windows PowerShell think an argument ends), an option or path inside an argument with spaces (cmd splits it), a
 * word only partly in quotes (Windows PowerShell can make it two arguments), and a backslash outside quotes (bash drops it).
 *
 * Pure text. The caller still has to check the paths, that no program of the same name lies in the folder the command
 * runs in (cmd looks there first), and for git that the repository's own settings name no program.
 */
export interface ReadCommand {
  /** The commands it names, in lower case. */
  programs: string[];
  /** What it reads or lists, as written; `.` for the folder it runs in. A pattern gives the folder it is in. */
  paths: string[];
  /** Those of `paths` that ripgrep searches with everything in them, when they are folders. */
  searches: string[];
  /**
   * What cmd would hand a program as words of their own: it splits text at spaces whatever quotes are round it, and what
   * comes after can then be a path that wasn't one. Any of these that exists has to be as harmless as one searched.
   */
  loose: string[];
  /** It runs git, which also reads the repository. */
  git: boolean;
}

export type CommandShell = 'powershell' | 'posix';

export function isReadOnlyCommand(command: string, shell: CommandShell): boolean {
  return readCommand(command, shell) !== null;
}

const MAX_LENGTH = 4_000;

/** What a command that only reads names, or null for any other command. */
export function readCommand(command: string, shell: CommandShell): ReadCommand | null {
  const read = readLine(command, shell);
  if (read === null || !command.includes('^')) return read;
  // Many programs are started through cmd (`rg.cmd`), which drops a caret: `^--pre=x` is then an option and `.^./x` a
  // folder above. So it has to be harmless without them too, and what either names is judged.
  const without = readLine(command.replaceAll('^', ''), shell);
  if (without === null) return null;
  const both = (key: 'paths' | 'searches' | 'loose'): string[] => [...new Set([...read[key], ...without[key]])];
  return { ...read, paths: both('paths'), searches: both('searches'), loose: both('loose') };
}

function readLine(command: string, shell: CommandShell): ReadCommand | null {
  if (command.length > MAX_LENGTH || command.trim() === '' || !isPlain(command)) return null;
  // cmd puts a variable's value, or a piece of it, in place of what is between two of these, wherever they are.
  if (command.split('%').length > 2) return null;
  let commands: ShellCommand[];
  try {
    commands = readShellLine(command, shell);
  } catch {
    return null;
  }
  const read: ReadCommand = { programs: [], paths: [], searches: [], loose: [], git: false };
  // To cmd a `;` is only text, and what follows it more arguments for the program before it.
  if (hasSemicolon(command) && !isSafeInCmd(command, commands)) return null;
  let output: Output = 'none';
  for (const [i, one] of commands.entries()) {
    if (one.group !== undefined || one.defines !== undefined || one.inner.length > 0 || one.heredocs.length > 0) return null;
    // isPlain has seen to it that a word is quoted whole or not at all.
    const [first, ...words] = one.words.map((word): Word => ({ ...word, single: shell === 'powershell' && word.quoted && command.includes(`'${word.text}'`) }));
    // PowerShell reads a quoted first word as text, not as a command.
    if (first === undefined || first.quoted || !first.literal) return null;
    const name = shell === 'powershell' ? first.text.toLowerCase() : first.text;
    const input: Output = i > 0 && one.before === '|' ? output : 'none';
    // cmd and bash may have a program of a one-word name; `Get-Content` they don't.
    if (!name.includes('-')) {
      if (!words.every((word) => isOneArgument(word, NATIVE.has(name)))) return null;
      // To bash's `ls`, a second word is no pattern but another folder.
      const loose = looseWords(words, name === 'cat' || name === 'ls');
      if (loose === null) return null;
      read.loose.push(...loose);
    }
    const result: Result | null = (shell === 'powershell' ? CMDLETS.get(name)?.(words, input) : POSIX.get(name)?.(words)) ?? NATIVE.get(name)?.(words) ?? null;
    if (result === null) return null;
    output = result.output;
    read.programs.push(name);
    read.paths.push(...result.paths);
    if (name === 'rg') read.searches.push(...result.paths);
    if (name === 'git') read.git = true;
  }
  return read.programs.length > 0 ? { ...read, paths: [...new Set(read.paths)] } : null;
}

/** Outside quotes; none of those has another in it (isPlain). */
function hasSemicolon(line: string): boolean {
  return /;/.test(line.replace(/"[^"]*"|'[^']*'/g, ''));
}

/**
 * With PowerShell's own commands alone, which cmd doesn't have. Of the programs only `git status`, as it stands, may have
 * a `;` after it: cmd makes that `status;`, which git doesn't know, so it does nothing with the rest.
 */
function isSafeInCmd(line: string, commands: ShellCommand[]): boolean {
  if (commands.every(({ words }) => words[0]?.text.includes('-'))) return true;
  return !/;\s*$/.test(line) && commands.slice(0, -1).every(({ words }) => words.length === 2 && words[0]?.text === 'git' && words[1]?.text === 'status');
}

/** What a command hands to the next in its pipe: text, or files that a later command could open. */
type Output = 'none' | 'text' | 'files';
type Word = ShellWord & {
  /** In single quotes, which cmd takes for part of the word: what is in them names one file there and another elsewhere. */
  single: boolean;
};
type Result = { paths: string[]; output: Output };

/** No character in it that any of the shells could act on, but for spaces, plain quotes, new lines, `;` and `|`. */
function isPlain(line: string): boolean {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i] ?? '';
    const next = line[i + 1] ?? '';
    // `&` and `>` in quotes too: cmd doesn't know single quotes, and Codex hands it double ones escaped.
    if ('`&<>'.includes(c)) return false;
    // PowerShell takes several other dashes, quotes and spaces for its own.
    if (c > '~' && !/[\p{L}\p{N}]/u.test(c)) return false;
    if (c < ' ' && c !== '\t' && !(quote === '' && (c === '\n' || (c === '\r' && next === '\n')))) return false;
    if (c === '^' && /["'\r\n|]/.test(next)) return false;
    if (quote !== '') {
      if (c === quote) {
        // `"a"--pre=x` is two arguments to Windows PowerShell, and one to the others.
        if (!/^[\s;|]?$/.test(next)) return false;
        quote = '';
      } else if (c === '|' || c === '"' || (quote === '"' && (c === '$' || (c === '\\' && next === '"')))) return false;
      continue;
    }
    if (c === '"' || c === "'") {
      if (!/^[\s;|]?$/.test(line[i - 1] ?? '')) return false;
      quote = c;
    } else if ('$(){}@#'.includes(c)) return false;
    else if (c === '|' && /^\s*\|/.test(line.slice(i + 1))) return false;
    // See isSafeInCmd: it has to be part of the word before it.
    else if (next === ';' && /[ \t]/.test(c)) return false;
    // In PowerShell's own commands alone, which no other shell has (see isOneArgument), and only as part of a path.
    else if (c === '\\' && !(/[\p{L}\p{N}_.:]/u.test(line[i - 1] ?? '') && /[\p{L}\p{N}_.\s*[]|^$/u.test(next))) return false;
  }
  return quote === '';
}

/** One argument for every shell and program: nothing in it that one of them would read as something else, or split into an option or a path. */
function isOneArgument(word: ShellWord, native: boolean): boolean {
  const { text, quoted } = word;
  if (text === '' || text.includes('"') || text.endsWith('\\')) return false;
  // bash drops a backslash outside quotes: `.\./x` is `../x`, and `.e\nv` is `.env`.
  if (!quoted && text.includes('\\')) return false;
  // Windows PowerShell takes a comma for a list's: it hands on `,--pre=x` without it, and to a script (`rg.ps1`) `a,b` as two.
  if (!quoted && (native ? text.includes(',') : /^,|,$/.test(text))) return false;
  if (text.includes('%')) return false;
  // cmd leaves the quotes on: `"-n"` is then no option but the pattern, and what was the pattern a path.
  if (quoted && text.startsWith('-')) return false;
  // Windows PowerShell passes `-a.b` on as two arguments.
  if (!quoted && /^-[^-].*[.:]/.test(text)) return false;
  // Git's own cat and ls, started by cmd, make file names of patterns themselves, and arguments of the lines in `@file`.
  if (!native && quoted && /[@{}*?]/.test(text)) return false;
  return !/\s/.test(text) || text.split(/\s+/).every((piece, i) => piece === '-' || !((i > 0 && piece.startsWith('-')) || /[\\/:~]|\.\./.test(piece)));
}

/** `ReadCommand.loose` for one program: nothing when no argument has a space in it, unless it is to be `all` of them, or null when one can't be judged as a path. */
function looseWords(words: Word[], all: boolean): string[] | null {
  if (!all && !words.some(({ text }) => /\s/.test(text))) return [];
  const loose: string[] = [];
  for (const { text, single } of words) {
    if (single && all) return null;
    if (single) loose.push(...`'${text}'`.split(/\s+/));
    if (/\s/.test(text)) loose.push(text.trim(), ...text.split(/\s+/).filter((piece) => piece !== ''));
    else if (!text.startsWith('-')) {
      if (plainPath(text, 'powershell') === null) return null;
      loose.push(text);
    }
  }
  return loose;
}

/** A path a command can be judged by, or null: on another machine, in another PowerShell drive (`Env:`), a file's hidden stream, or the home folder. */
function plainPath(text: string, shell: CommandShell): string | null {
  if (text === '' || text !== text.trim() || /["^%]/.test(text) || text.startsWith('~') || text.startsWith('-')) return null;
  // `a/../b` is `b` only when `a` is no link.
  if (shell === 'posix') return /[^./][^/]*\/+\.\.(\/|$)/.test(text) ? null : text;
  const rest = /^[A-Za-z]:[\\/]/.test(text) ? text.slice(3) : text;
  return rest.includes(':') || /^[\\/]/.test(rest) ? null : text;
}

// --- PowerShell's own commands ---

/**
 * `path`: may hold a pattern in its last part when the command only lists. `literal`: a path with no patterns.
 * `glob`: a pattern for names. `props`: names of properties, never an expression.
 */
type Kind = 'path' | 'literal' | 'glob' | 'text' | 'int' | 'ints' | 'word' | 'props' | 'action';

interface Cmdlet {
  switches?: string[];
  values?: Record<string, Kind>;
  positional?: Kind[];
  /** What it takes from a pipe. Files given to a command that opens them could be any. */
  takes?: Output[];
  /** `same`: what it was given. */
  gives: Output | 'same';
  lists?: true;
  /** With no path it reads the folder it runs in. */
  here?: true;
}

const ACTIONS: Record<string, Kind> = { '-erroraction': 'action', '-ea': 'action' };
const TEXT_OR_FILES: Output[] = ['none', 'text', 'files'];
const FORMAT: Cmdlet = { switches: ['-autosize', '-wrap', '-hidetableheaders'], values: { '-property': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'text' };

/**
 * By their whole names, which cmd and bash have no program for. The short ones can be one there (`sls deploy`, `gci
 * write a.txt`, `sort /o`), but for `cat`, `ls` and `pwd`, which only read wherever they are found.
 */
const CMDLET_LIST: [names: string[], cmdlet: Cmdlet][] = [
  [['get-content', 'cat'], { switches: ['-raw'], values: { '-path': 'path', '-literalpath': 'literal', '-totalcount': 'int', '-head': 'int', '-first': 'int', '-tail': 'int', '-last': 'int', '-encoding': 'word' }, positional: ['path'], gives: 'text' }],
  [['get-childitem', 'ls'], { switches: ['-recurse', '-file', '-directory', '-force', '-hidden', '-name'], values: { '-path': 'path', '-literalpath': 'literal', '-filter': 'glob', '-include': 'glob', '-exclude': 'glob', '-depth': 'int' }, positional: ['path', 'glob'], gives: 'files', lists: true, here: true }],
  [['get-item'], { switches: ['-force'], values: { '-path': 'path', '-literalpath': 'literal' }, positional: ['path'], gives: 'files', lists: true }],
  [['test-path'], { values: { '-path': 'path', '-literalpath': 'literal', '-pathtype': 'word' }, positional: ['path'], gives: 'text', lists: true }],
  [['resolve-path'], { switches: ['-relative'], values: { '-path': 'path', '-literalpath': 'literal' }, positional: ['path'], gives: 'files', lists: true }],
  [['get-location', 'pwd'], { gives: 'files' }],
  [['select-string'], { switches: ['-simplematch', '-casesensitive', '-notmatch', '-allmatches', '-list', '-quiet'], values: { '-pattern': 'text', '-path': 'path', '-literalpath': 'literal', '-context': 'ints', '-encoding': 'word' }, positional: ['text', 'path'], takes: ['none', 'text'], gives: 'text' }],
  [['select-object'], { switches: ['-unique'], values: { '-first': 'int', '-last': 'int', '-skip': 'int', '-index': 'ints', '-property': 'props', '-expandproperty': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'same' }],
  [['sort-object'], { switches: ['-descending', '-unique', '-casesensitive'], values: { '-property': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'same' }],
  [['measure-object'], { switches: ['-line', '-word', '-character', '-sum', '-average', '-maximum', '-minimum'], values: { '-property': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'text' }],
  [['format-table'], FORMAT],
  [['format-list'], FORMAT],
  [['out-string'], { switches: ['-stream'], values: { '-width': 'int' }, takes: TEXT_OR_FILES, gives: 'text' }],
  [['write-output'], { positional: ['text'], gives: 'text' }],
];

const CMDLETS = new Map(CMDLET_LIST.flatMap(([names, cmdlet]) => names.map((name) => [name, (words: ShellWord[], input: Output) => readCmdlet(cmdlet, words, input)] as const)));

function readCmdlet(cmdlet: Cmdlet, given: ShellWord[], input: Output): Result | null {
  if (!(cmdlet.takes ?? ['none']).includes(input)) return null;
  const words = joinLists(given);
  const paths: string[] = [];
  const take = (kind: Kind | undefined, word: ShellWord | undefined): boolean => {
    if (kind === undefined || word === undefined) return false;
    const found = valueOf(kind, word, cmdlet.lists === true);
    if (found === null) return false;
    paths.push(...found);
    return true;
  };
  let position = 0;
  let hasPath = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as ShellWord;
    let kind: Kind | undefined;
    if (word.text.startsWith('-')) {
      // Whole names only. `-Pat"h"` and a quoted `-x` could be a name or a value.
      if (word.quoted) return null;
      const name = word.text.toLowerCase();
      if (cmdlet.switches?.includes(name)) continue;
      kind = cmdlet.values?.[name] ?? ACTIONS[name];
      const value = words[++i];
      if (value?.text.startsWith('-') || !take(kind, value)) return null;
    } else {
      kind = cmdlet.positional?.[position++];
      if (!take(kind, word)) return null;
    }
    hasPath ||= kind === 'path' || kind === 'literal';
  }
  // A search of what it was given and of files too can't be told apart from one of either.
  if (hasPath && input !== 'none') return null;
  if (!hasPath && cmdlet.here) paths.push('.');
  return { paths, output: cmdlet.gives === 'same' ? input : cmdlet.gives };
}

/** `a, b` as the one argument `a,b` that PowerShell takes it for. */
function joinLists(words: ShellWord[]): ShellWord[] {
  const out: ShellWord[] = [];
  for (const word of words) {
    const last = out.at(-1);
    if (last && (last.text.endsWith(',') || word.text.startsWith(','))) out[out.length - 1] = { text: last.text + word.text, literal: last.literal && word.literal, quoted: last.quoted || word.quoted };
    else out.push(word);
  }
  return out;
}

const VALUES: Record<Exclude<Kind, 'path' | 'literal'>, RegExp> = {
  glob: /^[^\\/:]+$/,
  text: /^[^]+$/,
  int: /^\d{1,9}$/,
  ints: /^\d{1,9}(,\d{1,9})*$/,
  word: /^[A-Za-z][A-Za-z0-9]*$/,
  props: /^[\w*]+(,[\w*]+)*$/,
  action: /^(silentlycontinue|continue|ignore|stop)$/i,
};

/** The paths in an argument, none for one that isn't a path, or null when it isn't what this kind of argument may be. */
function valueOf(kind: Kind, word: ShellWord, lists: boolean): string[] | null {
  if (kind !== 'path' && kind !== 'literal') return VALUES[kind].test(word.text) ? [] : null;
  const pieces = word.text.split(',');
  // PowerShell counts a number in a list and names what that comes to: `0x10,a` is the files 16 and a. By itself it stays as written.
  if (pieces.length > 1 && pieces.some((piece) => /^[+.]?\d/.test(piece))) return null;
  // In quotes the comma may be part of one name.
  if (pieces.length > 1 && word.quoted) pieces.push(word.text);
  const paths = pieces.map((piece) => {
    const path = plainPath(piece, 'powershell');
    if (path === null || !/[*?[\]]/.test(path)) return path;
    if (kind === 'literal') return /[*?]/.test(path) ? null : path;
    // A pattern could stand for a secret file or a link, so it may list but not read.
    const [, folder = '', last = ''] = /^(.*[\\/])?([^\\/]*)$/.exec(path) ?? [];
    return !lists || /[*?[\]]/.test(folder) || last === '' ? null : folder || '.';
  });
  return paths.includes(null) ? null : (paths as string[]);
}

// --- POSIX ---

const POSIX = new Map<string, (words: ShellWord[]) => Result | null>([
  ['cat', (words) => readFiles(words, /^-[nbsE]+$/)],
  ['head', (words) => readFiles(words, /^-(n?\d+)$/)],
  ['tail', (words) => readFiles(words, /^-(n?\d+)$/)],
  ['wc', (words) => readFiles(words, /^-[lwcm]+$/)],
  ['ls', (words) => readFiles(words, /^-[laARhtr1FdS]+$/, true)],
  ['pwd', (words) => (words.length === 0 ? { paths: [], output: 'text' } : null)],
]);

function readFiles(words: ShellWord[], options: RegExp, here = false): Result | null {
  const paths: string[] = [];
  for (const { text, literal } of words) {
    if (!literal) return null;
    if (text.startsWith('-')) {
      if (!options.test(text)) return null;
      continue;
    }
    const path = plainPath(text, 'posix');
    if (path === null) return null;
    paths.push(path);
  }
  return { paths: paths.length === 0 && here ? ['.'] : paths, output: 'text' };
}

// --- Programs ---

const NATIVE = new Map<string, (words: Word[]) => Result | null>([
  ['rg', readRipgrep],
  ['git', readGit],
]);

interface Options {
  /** Options that take no value, or hold it (`-A3`, `--max-count=5`). */
  alone: RegExp;
  /** Options whose value is the next word. */
  valued?: ReadonlySet<string>;
}

/** A program's options, the patterns for names among them, and the rest of its words. Null when an option isn't known. */
function sortWords(words: Word[], { alone, valued }: Options): { options: string[]; globs: string[]; rest: Word[] } | null {
  const options: string[] = [];
  const globs: string[] = [];
  const rest: Word[] = [];
  let ended = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as Word;
    const { text, literal } = word;
    // bash puts file names in place of a pattern, and a name can look like an option.
    if (!literal) return null;
    if (!ended && text === '--') ended = true;
    else if (ended || !text.startsWith('-') || text === '-') rest.push(word);
    else if (valued?.has(text)) {
      const value = words[++i];
      // One that looks like an option is one, to a shell that splits the words before it otherwise.
      if (value?.literal !== true || value.text.startsWith('-')) return null;
      if (/^(-t|--type)$/.test(text) && !/^[A-Za-z\d]+$/.test(value.text)) return null;
      options.push(text);
      // In single quotes `*.ts` is not that to cmd.
      if (/^(-g|--i?glob)$/.test(text) && (value.single || !/^\*\.[A-Za-z\d]+$/.test(value.text))) globs.push(value.text);
    } else if (alone.test(text)) {
      options.push(text);
      const glob = /^--i?glob=([^]*)$/.exec(text)?.[1];
      if (glob !== undefined) globs.push(glob);
    } else return null;
  }
  return { options, globs, rest };
}

const RG: Options = {
  // Not among them: --pre and --hostname-bin (they run a program), -z (runs one per file), -L (leaves the folder by its links), -f;
  // nor what makes it read the hidden and ignored files it passes over: --hidden, --no-ignore, -u, -..
  // `-t sh` and `-t all` read an `.env` too, as does `-g "*.local"`: those two pass since the caller sees to it that none is there.
  alone:
    /^(-[nilcwvFoHNIUPSsxaq0]+|-[ABCm]\d+|--(files|no-config|line-number|no-line-number|ignore-case|smart-case|case-sensitive|fixed-strings|word-regexp|line-regexp|files-with-matches|files-without-match|count|count-matches|only-matching|heading|no-heading|with-filename|no-filename|column|multiline|multiline-dotall|pcre2|json|stats|trim|vimgrep|invert-match|no-messages|text|quiet|type-list)|--(glob|iglob|regexp)=.+|--(type-not|max-count|max-depth|after-context|before-context|context|color|max-columns|sort|sortr)=[\w-]+)$/,
  valued: new Set(['-g', '-t', '--type', '-T', '-e', '-A', '-B', '-C', '-m', '--glob', '--iglob', '--regexp', '--type-not', '--max-count', '--max-depth', '--after-context', '--before-context', '--context', '--color', '--max-columns', '--sort', '--sortr']),
};

/**
 * A pattern that can't stand for a name with a dot in front. ripgrep reads a hidden file that a pattern matches, so
 * `*.local` and `src/*` read an `.env`. One that leaves files out (`!dist`) brings none in. `*.ts` is let by before this.
 */
const TAME_GLOB = /^(![^!].*|(?!.*\*\*)\/?(\w[\w.*?-]*\/)*\w[\w.*?-]*)$/;

function readRipgrep(words: Word[]): Result | null {
  const sorted = sortWords(words, RG);
  if (sorted === null || !sorted.globs.every((glob) => TAME_GLOB.test(glob))) return null;
  const needsPattern = !sorted.options.some((option) => /^(-e|--regexp|--files|--type-list)(=|$)/.test(option));
  if (needsPattern && sorted.rest.length === 0) return null;
  const paths = sorted.rest.slice(needsPattern ? 1 : 0).map(({ text, single }) => (single ? null : plainPath(text, 'powershell')));
  if (paths.includes(null)) return null;
  return { paths: paths.length > 0 ? (paths as string[]) : ['.'], output: 'text' };
}

/**
 * All that git may be asked for unasked: these words, whole, and nothing else. What git reads and prints turns on its
 * options, on what a word turns out to name and on what older commits hold, too much to judge. So no path and no commit,
 * nothing that prints from history but messages, names and counts, and no format; those get a card, which a grant can answer.
 * Nor what changed in files: git follows a junction put in place of a folder it keeps, and prints what is behind that.
 */
const GIT_FORMS: Record<string, readonly string[]> = {
  status: ['-s', '--short', '-b', '--branch', '--porcelain'],
  // And `-5` or `-n 5`.
  log: ['--oneline', '--stat', '--name-only'],
  diff: ['--stat', '--name-only', '--name-status', '--staged', '--cached'],
  branch: ['-a', '--all', '-r', '--remotes', '-v', '-vv', '--list', '--show-current'],
  'rev-parse': ['HEAD', '--short', '--abbrev-ref', '--show-toplevel', '--git-dir', '--is-inside-work-tree'],
};

function readGit(given: Word[]): Result | null {
  if (given.some(({ quoted }) => quoted)) return null;
  const texts = given.map(({ text }) => text);
  const [name = '', ...options] = texts[0] === '--no-pager' ? texts.slice(1) : texts;
  const allowed = Object.hasOwn(GIT_FORMS, name) ? GIT_FORMS[name] : undefined;
  if (allowed === undefined) return null;
  for (let i = 0; i < options.length; i++) {
    const option = options[i] ?? '';
    if (allowed.includes(option) || (name === 'log' && /^-\d{1,9}$/.test(option))) continue;
    if (name !== 'log' || option !== '-n' || !/^\d{1,9}$/.test(options[++i] ?? '')) return null;
  }
  if (name === 'diff' && !options.some((option) => ['--stat', '--name-only', '--name-status'].includes(option))) return null;
  return { paths: [], output: 'text' };
}

// --- Secrets ---

/**
 * Whether a command's text names a secret file: `.env`, `.env.*` or the certificates folder (`isSecretAgentPath`).
 * By the text alone, for any command, whatever it does with the name. `process.env` in code is no file.
 */
export function namesSecretFile(command: string): boolean {
  const text = command.replace(/(process|import\.meta|import\\\.meta)(\\?\.|\?\.)env\b/g, '');
  // Also as it reads with the quotes and escapes taken out: `.e"nv"`.
  return [text, text.replace(/[`'"^]/g, '')].some((t) => /(^|[^\w.-])\.env(?![\w-])/i.test(t) || /\.claude[. ]*[\\/]+(\.[\\/]+)*certificates/i.test(t));
}
