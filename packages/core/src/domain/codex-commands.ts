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
   * Every word git may take for a path, a commit's name among them. Given one outside the repository, `git diff`
   * compares any two files or folders, so each that is a path has to be in the repository.
   */
  gitPaths: string[];
  /**
   * What cmd would hand a program as words of their own: it splits text at spaces whatever quotes are round it, and what
   * comes after can then be a path that wasn't one. Any of these that exists has to be as harmless as one searched.
   */
  loose: string[];
  /** It runs git, which also reads the repository. */
  git: boolean;
  /** It searches the text of every file git keeps. */
  gitGrep: boolean;
  /** What each git command prints the contents of: a secret file that was removed since is still in the older commits. */
  gitPrints: GitPrint[];
}

export interface GitPrint {
  /** Commits, or files named without a `--`. */
  words: string[];
  /** After a `--`: only these are printed. */
  paths: string[];
  /** The path in each `commit:path`, which prints that one file. */
  blobs: string[];
  /** With no `words` it compares what git keeps now with what is there, and no commit. */
  now: boolean;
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
  const both = (key: 'paths' | 'searches' | 'gitPaths' | 'loose'): string[] => [...new Set([...read[key], ...without[key]])];
  return { ...read, gitPrints: [...read.gitPrints, ...without.gitPrints], paths: both('paths'), searches: both('searches'), gitPaths: both('gitPaths'), loose: both('loose') };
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
  const read: ReadCommand = { programs: [], paths: [], searches: [], gitPaths: [], loose: [], git: false, gitGrep: false, gitPrints: [] };
  // To cmd a `;` is only text, and what follows it more arguments for the program before it.
  if (hasSemicolon(command) && !isSafeInCmd(command, commands)) return null;
  let output: Output = 'none';
  for (const [i, one] of commands.entries()) {
    if (one.group !== undefined || one.defines !== undefined || one.inner.length > 0 || one.heredocs.length > 0) return null;
    const [first, ...words] = one.words;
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
      if (name === 'git') read.gitPaths.push(...words.slice(1).flatMap(({ text }) => (text.startsWith('-') ? [] : [text])));
    }
    const result: Result | null = (shell === 'powershell' ? CMDLETS.get(name)?.(words, input) : POSIX.get(name)?.(words)) ?? NATIVE.get(name)?.(words) ?? null;
    if (result === null) return null;
    output = result.output;
    read.programs.push(name);
    read.paths.push(...result.paths);
    if (name === 'rg') read.searches.push(...result.paths);
    if (name === 'git') read.git = true;
    if (result.prints) read.gitPrints.push(result.prints);
    if (name === 'git' && words.some(({ text }) => text === 'grep')) read.gitGrep = true;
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
type Result = { paths: string[]; output: Output; prints?: GitPrint };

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
  // Only where git's own list of formats decides what may follow (PRINTED).
  if (text.includes('%') && !/^--(format|pretty)=/.test(text)) return false;
  // Windows PowerShell passes `-a.b` on as two arguments.
  if (!quoted && /^-[^-].*[.:]/.test(text)) return false;
  // Git's own cat and ls, started by cmd, make file names of patterns themselves, and arguments of the lines in `@file`.
  if (!native && quoted && /[@{}*?]/.test(text)) return false;
  return !/\s/.test(text) || text.split(/\s+/).every((piece, i) => piece === '-' || !((i > 0 && piece.startsWith('-')) || /[\\/:~]|\.\./.test(piece)));
}

/** `ReadCommand.loose` for one program: nothing when no argument has a space in it, unless it is to be `all` of them, or null when one can't be judged as a path. */
function looseWords(words: ShellWord[], all: boolean): string[] | null {
  if (!all && !words.some(({ text }) => /\s/.test(text))) return [];
  const loose: string[] = [];
  for (const { text } of words) {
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

const CMDLET_LIST: [names: string[], cmdlet: Cmdlet][] = [
  [['get-content', 'gc', 'cat'], { switches: ['-raw'], values: { '-path': 'path', '-literalpath': 'literal', '-totalcount': 'int', '-head': 'int', '-first': 'int', '-tail': 'int', '-last': 'int', '-encoding': 'word' }, positional: ['path'], gives: 'text' }],
  [['get-childitem', 'gci', 'ls'], { switches: ['-recurse', '-file', '-directory', '-force', '-hidden', '-name'], values: { '-path': 'path', '-literalpath': 'literal', '-filter': 'glob', '-include': 'glob', '-exclude': 'glob', '-depth': 'int' }, positional: ['path', 'glob'], gives: 'files', lists: true, here: true }],
  [['get-item', 'gi'], { switches: ['-force'], values: { '-path': 'path', '-literalpath': 'literal' }, positional: ['path'], gives: 'files', lists: true }],
  [['test-path'], { values: { '-path': 'path', '-literalpath': 'literal', '-pathtype': 'word' }, positional: ['path'], gives: 'text', lists: true }],
  [['resolve-path'], { switches: ['-relative'], values: { '-path': 'path', '-literalpath': 'literal' }, positional: ['path'], gives: 'files', lists: true }],
  [['get-location', 'pwd'], { gives: 'files' }],
  [['select-string', 'sls'], { switches: ['-simplematch', '-casesensitive', '-notmatch', '-allmatches', '-list', '-quiet'], values: { '-pattern': 'text', '-path': 'path', '-literalpath': 'literal', '-context': 'ints', '-encoding': 'word' }, positional: ['text', 'path'], takes: ['none', 'text'], gives: 'text' }],
  [['select-object', 'select'], { switches: ['-unique'], values: { '-first': 'int', '-last': 'int', '-skip': 'int', '-index': 'ints', '-property': 'props', '-expandproperty': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'same' }],
  // Not by its other name: `sort` is a program that writes files.
  [['sort-object'], { switches: ['-descending', '-unique', '-casesensitive'], values: { '-property': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'same' }],
  [['measure-object', 'measure'], { switches: ['-line', '-word', '-character', '-sum', '-average', '-maximum', '-minimum'], values: { '-property': 'props' }, positional: ['props'], takes: TEXT_OR_FILES, gives: 'text' }],
  [['format-table', 'ft'], FORMAT],
  [['format-list', 'fl'], FORMAT],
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

const NATIVE = new Map<string, (words: ShellWord[]) => Result | null>([
  ['rg', readRipgrep],
  ['git', readGit],
]);

interface Options {
  /** Options that take no value, or hold it (`-A3`, `--max-count=5`). */
  alone: RegExp;
  /** Options whose value is the next word. */
  valued?: ReadonlySet<string>;
}

/** A program's options and the rest of its words, `dashes` being how many of those came before a `--`. Null when an option isn't known. */
function sortWords(words: ShellWord[], { alone, valued }: Options): { options: string[]; globs: string[]; rest: string[]; dashes: number } | null {
  const options: string[] = [];
  const globs: string[] = [];
  const rest: string[] = [];
  let dashes = -1;
  for (let i = 0; i < words.length; i++) {
    const { text, literal } = words[i] as ShellWord;
    // bash puts file names in place of a pattern, and a name can look like an option.
    if (!literal) return null;
    if (dashes === -1 && text === '--') dashes = rest.length;
    else if (dashes !== -1 || !text.startsWith('-') || text === '-') rest.push(text);
    else if (valued?.has(text)) {
      const value = words[++i];
      // One that looks like an option is one, to a shell that splits the words before it otherwise.
      if (value?.literal !== true || value.text.startsWith('-')) return null;
      // Git's: what isn't a number it might not take for the value.
      if (text === '-n' && !/^\d+$/.test(value.text)) return null;
      options.push(text);
      if (/^(-g|--i?glob)$/.test(text)) globs.push(value.text);
    } else if (alone.test(text)) {
      options.push(text);
      const glob = /^--i?glob=([^]*)$/.exec(text)?.[1];
      if (glob !== undefined) globs.push(glob);
    } else return null;
  }
  return { options, globs, rest, dashes: dashes === -1 ? rest.length : dashes };
}

const RG: Options = {
  // Not among them: --pre and --hostname-bin (they run a program), -z (runs one per file), -L (leaves the folder by its links), -f;
  // nor what makes it read the hidden and ignored files it passes over: --hidden, --no-ignore, -u, -., and -t (`-t sh` and `-t all` read `.env`).
  alone:
    /^(-[nilcwvFoHNIUPSsxaq0]+|-[ABCm]\d+|--(files|no-config|line-number|no-line-number|ignore-case|smart-case|case-sensitive|fixed-strings|word-regexp|line-regexp|files-with-matches|files-without-match|count|count-matches|only-matching|heading|no-heading|with-filename|no-filename|column|multiline|multiline-dotall|pcre2|json|stats|trim|vimgrep|invert-match|no-messages|text|quiet|type-list)|--(glob|iglob|regexp)=.+|--(type-not|max-count|max-depth|after-context|before-context|context|color|max-columns|sort|sortr)=[\w-]+)$/,
  valued: new Set(['-g', '-T', '-e', '-A', '-B', '-C', '-m', '--glob', '--iglob', '--regexp', '--type-not', '--max-count', '--max-depth', '--after-context', '--before-context', '--context', '--color', '--max-columns', '--sort', '--sortr']),
};

/**
 * A pattern that can't stand for a name with a dot in front. ripgrep reads a hidden file that a pattern matches, so
 * `*.local` and `src/*` read an `.env`. One that leaves files out (`!dist`) brings none in.
 */
const TAME_GLOB = /^(![^!].*|(?!.*\*\*)\/?(\w[\w.*?-]*\/)*\w[\w.*?-]*)$/;

function readRipgrep(words: ShellWord[]): Result | null {
  const sorted = sortWords(words, RG);
  if (sorted === null || !sorted.globs.every((glob) => TAME_GLOB.test(glob))) return null;
  const needsPattern = !sorted.options.some((option) => /^(-e|--regexp|--files|--type-list)(=|$)/.test(option));
  if (needsPattern && sorted.rest.length === 0) return null;
  const paths = sorted.rest.slice(needsPattern ? 1 : 0).map((path) => plainPath(path, 'powershell'));
  if (paths.includes(null)) return null;
  return { paths: paths.length > 0 ? (paths as string[]) : ['.'], output: 'text' };
}

// Not among them: --output, --ext-diff, --textconv, --show-signature (they write or run something), --no-index (reads any file).
/**
 * What `git log` may be told to print: a name git knows, or one placeholder. No text of the model's own, and no second
 * `%`: cmd puts a variable's value in place of what is between two, and that value can hold a space and so begin an
 * option (`%ProgramFiles:~10,1%--output=x` wrote a file). Not `%G`, in any form: it runs the program that checks signatures.
 */
const PRINTED = '(oneline|short|medium|full|fuller|reference|email|raw|(t?format:)?%(H|h|T|t|P|p|a[nNeEdDrtiIs]|c[nNeEdDrtiIs]|d|D|s|f|b|B))';
const DIFF =
  '-[pswbzMCiRr]|-U?\\d+|-n\\d+|--(oneline|stat|shortstat|numstat|name-only|name-status|summary|patch|no-patch|raw|graph|decorate|no-decorate|all|branches|tags|remotes|no-color|cached|staged|merge-base|no-ext-diff|no-textconv|no-renames|find-renames|first-parent|no-merges|merges|reverse|follow|abbrev-commit|ignore-all-space|ignore-space-change|ignore-blank-lines|exit-code|quiet|check|word-diff|topo-order|date-order|full-index|root)|--(color|decorate|max-count|skip|unified|abbrev|diff-filter|date|word-diff|find-renames)=[\\w:-]+|--(since|until|after|before|author|committer|grep)=.+|--(format|pretty)=' +
  PRINTED;
const DIFF_OPTIONS: Options = { alone: new RegExp(`^(${DIFF})$`), valued: new Set(['-n', '-S', '-G']) };

const GIT: Record<string, Options & { takes: 'nothing' | 'revisions' | 'pattern' }> = {
  status: { alone: /^(-[sbz]+|-u(no|normal|all)?|--(short|branch|long|porcelain|ignored|show-stash|untracked-files)|--(porcelain|untracked-files|ignored)=\w+)$/, takes: 'revisions' },
  diff: { ...DIFF_OPTIONS, takes: 'revisions' },
  log: { ...DIFF_OPTIONS, takes: 'revisions' },
  show: { ...DIFF_OPTIONS, takes: 'revisions' },
  branch: { alone: /^(-[arv]+|-vv|--(all|remotes|list|show-current|no-color))$/, takes: 'nothing' },
  tag: { alone: /^(-l|--list)$/, takes: 'nothing' },
  remote: { alone: /^(-v|--verbose)$/, takes: 'nothing' },
  'rev-parse': { alone: /^--(show-toplevel|show-prefix|abbrev-ref|short|verify|git-dir|is-inside-work-tree)$/, takes: 'revisions' },
  'ls-files': { alone: /^(-[cmodsz]+|--(cached|modified|others|deleted|stage|exclude-standard|full-name))$/, takes: 'revisions' },
  blame: { alone: /^(-[wsel]+|-L\d+,\+?\d+)$/, takes: 'revisions' },
  // Not -O, which opens a pager, nor --untracked, which reads what git doesn't keep.
  grep: { alone: /^(-[niwlcvhHFEP]+|-[ABC]\d+|--(line-number|ignore-case|word-regexp|files-with-matches|count|fixed-strings))$/, valued: new Set(['-e']), takes: 'pattern' },
};

/** These make it print contents, whatever else is asked for: `-U3` with `--stat` does (tried with 2.55). */
const PRINTS = /^(-p|-U\d*|--patch|--check|--unified=.*|--word-diff(=.*)?)$/;
/** With one of these, and none of those, `show` and `diff` print names and counts alone. */
const NAMES_ONLY = /^(-s|--(stat|shortstat|numstat|name-only|name-status|summary|raw|no-patch|quiet))$/;
/** An object by its number: it can be a file's contents, which `show` prints even with `--stat`. */
const OBJECT = /(^|\.\.)[\da-f]{4,64}($|\.\.)/i;

/** What `show`, `diff` or `log` prints the contents of: undefined for nothing, null when that can't be judged. */
function printed(name: string, options: string[], before: string[], paths: string[]): GitPrint | undefined | null {
  const contents = options.some((option) => PRINTS.test(option)) || (name !== 'log' && !options.some((option) => NAMES_ONLY.test(option)));
  if ((contents || name === 'show') && before.some((word) => OBJECT.test(word))) return null;
  if (!contents) return name === 'show' && before.some((word) => word.includes(':')) ? blobsOf(before, paths) : undefined;
  // It prints a file under the names it had before, `.env` perhaps.
  if (options.includes('--follow')) return null;
  if (name === 'log') return { words: before, paths, blobs: [], now: false };
  const print = blobsOf(before, paths);
  return print && { ...print, now: name === 'diff' && print.blobs.length === 0 && !options.some((option) => /^--(cached|staged|merge-base)$/.test(option)) };
}

function blobsOf(before: string[], paths: string[]): GitPrint | null {
  const blobs = before.flatMap((word) => (word.includes(':') ? [word.slice(word.indexOf(':') + 1)] : []));
  if (blobs.some((path) => path.split('/').includes('..'))) return null;
  return { words: before.filter((word) => !word.includes(':')), paths, blobs, now: false };
}

function readGit(given: ShellWord[]): Result | null {
  // cmd makes several words of one with spaces, and any of those could be a commit.
  if (given.some(({ text }) => /\s/.test(text))) return null;
  const words = given[0]?.text === '--no-pager' ? given.slice(1) : given;
  const name = words[0]?.text ?? '';
  const command = Object.hasOwn(GIT, name) ? GIT[name] : undefined;
  const sorted = command && sortWords(words.slice(1), command);
  if (!command || !sorted) return null;
  let { rest, dashes } = sorted;
  if (command.takes === 'nothing' && rest.length > 0) return null;
  if (command.takes === 'pattern' && !sorted.options.includes('-e')) {
    if (rest.length === 0) return null;
    rest = rest.slice(1);
    dashes = Math.max(0, dashes - 1);
  }
  // What stands there may be a commit, whose files aren't those of now.
  if (command.takes === 'pattern' && dashes > 0) return null;
  const paths: string[] = [];
  for (const [i, text] of rest.entries()) {
    // `.claude` holds the certificates folder, in an older commit too (`HEAD:.claude`).
    if (/\.claude[. ]*[\\/]*$/i.test(text)) return null;
    // Before a `--` it may be a commit (`HEAD~1`, `main..dev`, `HEAD:a.txt`) or a path. Given a path outside the
    // repository, `git diff` compares files anywhere, so one that could lead out of it is judged as a path; so is
    // `C:a`, a file in whatever folder that drive is at.
    if (i < dashes && /^\w[\w./^~:+=,-]*$/.test(text) && !/^[A-Za-z]:/.test(text) && !text.split('/').includes('..')) continue;
    const path = plainPath(text, 'powershell');
    // Git takes a pattern in quotes too, and `.e*` is `.env`.
    if (path === null || /[*?[\]]/.test(path)) return null;
    paths.push(path);
  }
  const prints = /^(show|diff|log)$/.test(name) ? printed(name, sorted.options, rest.slice(0, dashes), rest.slice(dashes)) : undefined;
  return prints === null ? null : { paths, output: 'text', ...(prints ? { prints } : {}) };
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
