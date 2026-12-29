import { posix, win32 } from 'node:path';
import { readShellLine, type ShellCommand, type ShellKind, type ShellWord } from './shell-line.js';

/**
 * The git safety rules (docs/features/git-rules.md): what the maintainer's
 * git-guard hook refuses in Claude Code, for a shell command from any AI.
 *
 *   - no commit straight to main or master;
 *   - no force push, in any spelling and `--mirror` too, but for `--force-with-lease=<ref>:<sha>`;
 *   - `claude-files`, `archive/*` and `private/*` never go to GitHub.
 *
 * It judges the command line as text and asks only `GitFacts` about the
 * repository, before anything runs. It catches ordinary commands, not one
 * written to hide: a script file, encoded text or a variable holding `git`
 * gets past. What can't be worked out is refused only for a commit, or a push
 * whose branch matters.
 */

/** What the rules ask about a repository. Each may throw: the folder is missing, or git can't be run. `signal` ends a question nobody waits for any more. */
export interface GitFacts {
  /** Whether it has a commit yet; false in a folder that is in no repository. */
  hasHead(dir: string, signal?: AbortSignal): Promise<boolean>;
  /** The branch it is on; null for a detached HEAD. */
  branch(dir: string, signal?: AbortSignal): Promise<string | null>;
  /** The top folder of the work tree `dir` is in: tells which folders a branch switch counts for. */
  root?(dir: string, signal?: AbortSignal): Promise<string>;
  /** Whether `git checkout <name>` would switch to a branch of that name, rather than restore a file. */
  hasBranch?(dir: string, name: string, signal?: AbortSignal): Promise<boolean>;
}

export interface GitRuleOptions {
  /** The shell that runs the line; a POSIX one when not said. */
  shell?: ShellKind;
  /** It runs in OtherBench's sandbox: its paths are `/mnt/<drive>/...`, and `cwd` is still this machine's folder. */
  sandbox?: boolean;
  /** What `~` is there. */
  home?: string;
  /** The reply's: once it is stopped, git is asked nothing more and what is running is stopped. */
  signal?: AbortSignal;
}

export const GIT_BRANCH_UNCHECKED = "OtherBench couldn't check which branch this is on.";
const HOW_TO_CHECK = "Run it on its own from the repository's folder, or give the folder and the branch as plain text rather than a variable.";
const UNREADABLE = "OtherBench couldn't read this command well enough to check it against its git safety rules. Run the git commit or push on its own, as a plain command.";

const TOO_LONG = 'This command line is too long for OtherBench to check against its git safety rules. Run the git commit or push on its own, as a short command.';

/** Bounds on one judgement, which happens before any approval: how much is read, how many commands are walked, and what git is asked. */
const MAX_LENGTH = 100_000;
const MAX_READ = 4 * MAX_LENGTH;
const MAX_COMMANDS = 2000;
const MAX_QUESTIONS = 40;
const DEADLINE_MS = 10_000;
/** Longer than any real folder's name. */
const MAX_PATH_LENGTH = 4096;

class TooLong extends Error {}

/** A line without its quotes, escapes and joined lines: `g"i"t` is still git. */
const unquoted = (command: string): string => command.replace(/["'`^\\\u2018-\u201b\u201c-\u201e]|\r?\n/g, '');

/** Whether a line could run git at all: the check that costs nothing. */
export function mayRunGit(command: string): boolean {
  return /git/i.test(command) || /git/i.test(unquoted(command)) || /\$'[^']*\\[xuU0-7]/.test(command);
}

function mayCommitOrPush(command: string): boolean {
  const words = /\b(commit|cherry-pick|revert|merge|am|push)\b/i;
  // An escape in `$'...'` can stand for any letter.
  return words.test(command) || words.test(unquoted(command)) || /\$'[^']*\\/.test(command);
}

/** Why this command line may not run, or null. The rules of the maintainer's git-guard hook. `cwd` null: it starts in a folder that isn't known here. */
export async function gitRuleRefusal(command: string, cwd: string | null, facts: GitFacts, options: GitRuleOptions = {}): Promise<string | null> {
  if (!mayRunGit(command)) return null;
  if (command.length > MAX_LENGTH) return mayCommitOrPush(command) ? TOO_LONG : null;
  const questions = new Questions(facts, options.signal);
  try {
    // An environment that points git elsewhere would move `git rev-parse --show-toplevel` too.
    const steered = /GIT_(DIR|WORK_TREE|COMMON_DIR|CEILING|DISCOVERY|CONFIG)/i.test(command);
    return await new Judge(cwd, questions, options, steered).line(command);
  } catch (err) {
    // Anything unexpected: a line that may commit or push doesn't run, any other does.
    if (!mayCommitOrPush(command)) return null;
    return err instanceof TooLong ? TOO_LONG : UNREADABLE;
  } finally {
    questions.end();
  }
}

/** Puts the rules' questions to git: each once, so many in all, within one time limit, and none after a stop. */
class Questions {
  /** Something was asked and not answered for one of those reasons: no commit can be cleared from here on. */
  stopped = false;
  private readonly answers = new Map<string, Promise<unknown>>();
  private readonly controller = new AbortController();
  private readonly over: Promise<never>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly stop = (): void => {
    this.stopped = true;
    this.controller.abort();
  };

  constructor(
    private readonly facts: GitFacts,
    private readonly signal: AbortSignal | undefined
  ) {
    this.over = new Promise((_, reject) => this.controller.signal.addEventListener('abort', () => reject(new Error('Git was not asked any longer.')), { once: true }));
    this.over.catch(() => {});
    if (signal?.aborted) this.stop();
    else signal?.addEventListener('abort', this.stop, { once: true });
  }

  end(): void {
    clearTimeout(this.timer);
    this.signal?.removeEventListener('abort', this.stop);
  }

  hasHead(dir: string): Promise<boolean> {
    return this.ask(`head\0${dir}`, (signal) => this.facts.hasHead(dir, signal));
  }

  branch(dir: string): Promise<string | null> {
    return this.ask(`branch\0${dir}`, (signal) => this.facts.branch(dir, signal));
  }

  async root(dir: string): Promise<string> {
    const { facts } = this;
    if (!facts.root) throw new Error('The top folder is not known.');
    return this.ask(`root\0${dir}`, (signal) => facts.root?.(dir, signal) ?? Promise.reject(new Error('The top folder is not known.')));
  }

  async hasBranch(dir: string, name: string): Promise<boolean> {
    if (!this.facts.hasBranch) return true;
    return this.ask(`has\0${dir}\0${name}`, async (signal) => (await this.facts.hasBranch?.(dir, name, signal)) ?? true);
  }

  private ask<T>(key: string, question: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const known = this.answers.get(key) as Promise<T> | undefined;
    if (known) return known;
    if (this.stopped || this.answers.size >= MAX_QUESTIONS) {
      this.stopped = true;
      return Promise.reject(new Error('Too much to ask git.'));
    }
    this.timer ??= setTimeout(this.stop, DEADLINE_MS);
    const answer = Promise.race([(async () => question(this.controller.signal))(), this.over]);
    this.answers.set(key, answer);
    return answer;
  }
}

/** Where the shell is; a subshell gets its own copy. */
interface Place {
  /** Null: it can't be worked out. */
  dir: string | null;
  /** The folder GIT_DIR points git at instead, once it is set. */
  gitDir?: string | null;
  /** `dir` is unknown, but it is a folder `mktemp -d` just made (`made`), or a repository `git init` then made in it (`repo`). */
  fresh?: 'made' | 'repo' | undefined;
  /** With `fresh`: the folder the shell is still in if `mktemp` failed, since `cd ""` works and stays put. */
  freshFrom?: string | null;
  /** The folder the shell was in when this command began: where its substitutions run, whatever `git -C` or `env -C` say. */
  shellDir?: string | null;
  /** What `pushd` put aside. Never changed in place, so a copy of a Place is a copy. */
  stack?: Pushed | undefined;
}

interface Pushed {
  dir: string | null;
  below: Pushed | undefined;
}

/** A function the line defines: its body, and where it was defined. */
interface ShellFunction {
  body: ShellCommand[];
  place: Place;
  called: boolean;
  /** Being judged now: a function that calls itself adds nothing. */
  running: boolean;
}

/** A branch the line itself switches to, makes or starts. Kept for the whole line: a subshell's switch lasts too. */
interface Switched {
  dir: string;
  /** `branch`: that repository's branch from here on. `folder`: a new work tree, for that folder only. `init`: a repository made there. */
  kind: 'branch' | 'folder' | 'init';
  /** Null for a detached HEAD or a branch with no commits; undefined when it can't be worked out. */
  branch: string | null | undefined;
}

const MAX_SCRIPTS = 6;
const MAIN = /^(main|master)$/i;
/** A word that could take a branch switch to main: its name, also after an option or a remote's, or the branch before. */
const MAY_BE_MAIN = /^(-|@\{-\d+\})$|(^|\/|^-.*)(main|master)$/i;
const SWITCHING: ReadonlySet<string> = new Set(['checkout', 'switch', 'branch', 'symbolic-ref']);
const COMMITTING: ReadonlySet<string> = new Set(['commit', 'cherry-pick', 'revert', 'am', 'merge']);
const JUDGED: ReadonlySet<string> = new Set([...COMMITTING, 'push', 'checkout', 'switch', 'branch', 'init', 'worktree', 'symbolic-ref']);
/** git's own options that take the next word as their value. */
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['--exec-path', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix']);
const POSIX_SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
/** Words a command may follow in a POSIX or PowerShell line. */
const LEADING_WORDS: ReadonlySet<string> = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '}']);
/** Programs that run the command after them, and the options of theirs that take a value. */
const RUNNERS: ReadonlyMap<string, RegExp> = new Map([
  ['call', /^$/],
  ['nohup', /^$/],
  ['setsid', /^$/],
  ['winpty', /^$/],
  ['builtin', /^$/],
  ['command', /^$/],
  ['time', /^-[fo]$/],
  ['exec', /^-a$/],
  ['nice', /^(-n|--adjustment)$/],
  ['stdbuf', /^(-[ioe]|--(input|output|error))$/],
  ['coproc', /^$/],
  ['timeout', /^(-[ks]|--kill-after|--signal)$/],
  ['env', /^(-u|--unset)$/],
  ['sudo', /^-[ughpCTUrt]$/],
]);
/** Those that run it in the shell itself, where a `cd` lasts. The rest start another process. */
const IN_SHELL: ReadonlySet<string> = new Set(['call', 'command', 'builtin', 'time']);
/** `git commit`'s options that take the next word as their value. */
const COMMIT_VALUES = ['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date', '--cleanup', '--fixup', '--squash', '--trailer', '--pathspec-from-file'];
/** Set-Location's and Push-Location's parameters, PowerShell's common ones included. */
const PS_FOLDER = ['path', 'literalpath', 'pspath', 'lp'];
const PS_FLAGS = ['passthru', 'verbose', 'vb', 'debug', 'db', 'usetransaction', 'usetx'];
const PS_VALUES = ['stackname', 'erroraction', 'ea', 'errorvariable', 'ev', 'warningaction', 'wa', 'warningvariable', 'wv', 'informationaction', 'infa', 'informationvariable', 'iv', 'progressaction', 'proga', 'outvariable', 'ov', 'outbuffer', 'ob', 'pipelinevariable', 'pv'];
const TOP_FOLDER = 'git rev-parse --show-toplevel';

class Judge {
  private readonly switched: Switched[] = [];
  /** Branches the line made without switching to them. */
  private readonly made = new Set<string>();
  private readonly functions = new Map<string, ShellFunction>();
  private readonly windows: boolean;
  private walked = 0;
  private charsRead = 0;
  /** An `&&` follows the command being judged, so what comes next runs only if it worked. */
  private mustWork = false;
  /** The folders the line went to a `mktemp` one from: had `mktemp` failed, it would still be there. */
  private readonly beforeTemp = new Set<string>();

  constructor(
    private readonly cwd: string | null,
    private readonly facts: Questions,
    private readonly options: GitRuleOptions,
    private readonly steered: boolean
  ) {
    this.windows = cwd !== null && isWindowsPath(cwd);
  }

  /** The whole line, and then the functions it defines but isn't seen to call. */
  async line(command: string): Promise<string | null> {
    const refusal = await this.script(command, this.options.shell ?? 'posix', { dir: this.cwd }, 0);
    if (refusal !== null) return refusal;
    for (const fn of this.functions.values()) {
      const inBody = fn.called ? null : await this.call(fn, { ...fn.place }, 0);
      if (inBody !== null) return inBody;
    }
    return null;
  }

  private async script(text: string, shell: ShellKind, place: Place, depth: number): Promise<string | null> {
    if (depth > MAX_SCRIPTS) throw new Error('Too many shells inside each other.');
    return this.list(this.read(text, shell), shell, place, depth);
  }

  /** One command, or one word taken off the front of one. */
  private step(): void {
    if (++this.walked > MAX_COMMANDS) throw new TooLong();
  }

  private read(text: string, shell: ShellKind): ShellCommand[] {
    this.charsRead += text.length;
    if (this.charsRead > MAX_READ) throw new TooLong();
    return readShellLine(text, shell);
  }

  private async call(fn: ShellFunction, place: Place, depth: number): Promise<string | null> {
    fn.called = true;
    if (fn.running) return null;
    fn.running = true;
    const refusal = await this.list(fn.body, 'posix', place, depth);
    fn.running = false;
    return refusal;
  }

  /**
   * Each command in turn, as if all before it had worked: `cd x && ...` is in
   * x. What follows a `||` runs only when they didn't, so it is judged from
   * the folder before, and where it goes counts only when the first went nowhere.
   */
  private async list(commands: readonly ShellCommand[], shell: ShellKind, place: Place, depth: number): Promise<string | null> {
    let before = { ...place };
    for (let i = 0; i < commands.length; i++) {
      const command = commands[i];
      if (command === undefined) break;
      this.step();
      if (command.defines !== undefined) {
        const body = functionBody(commands, i);
        this.functions.set(command.defines, { body, place: { ...place }, called: false, running: false });
        i += body.length - 1;
        continue;
      }
      const { words, group } = command;
      const ownShell = group !== undefined || (shell !== 'powershell' && (command.before === '|' || command.after === '|')) || (shell === 'posix' && command.after === '&');
      const otherwise = command.before === '||';
      const start = otherwise ? before : place;
      const here: Place = { ...start, shellDir: start.dir };
      const came: Place = { ...here };
      for (const inner of command.inner) {
        const refusal = await this.list(inner, shell, { ...here }, depth);
        if (refusal !== null) return refusal;
      }
      this.mustWork = command.after === '&&';
      const refusal = group !== undefined ? await this.list(group, shell, here, depth) : await this.command(words, command.heredocs, shell, here, depth);
      if (refusal !== null) return refusal;
      if (ownShell || (otherwise && place.dir !== before.dir)) continue;
      before = came;
      Object.assign(place, here);
    }
    return null;
  }

  private async command(all: readonly ShellWord[], heredocs: readonly string[], shell: ShellKind, here: Place, depth: number): Promise<string | null> {
    const found = this.unwrap(all, shell, here);
    if (found === null) return null;
    const { args, at, name } = found;
    // What another process does to its folder stays there.
    const place = found.apart ? { ...here } : here;
    const raw = found.command.text;
    if (shell === 'cmd') {
      // `cd..` and `cd\x` need no space there.
      const joined = /^(?:cd|chdir)([.\\/].*)$/i.exec(raw);
      if (joined) return await this.changeFolder([{ text: joined[1] ?? '', literal: found.command.literal, quoted: false }], shell, place), null;
      if (/^[A-Za-z]:$/.test(raw)) return goTo(place, null), null;
    }
    if (shell === 'powershell' && /^[A-Za-z]:$/.test(raw)) return goTo(place, null), null;
    switch (name) {
      case 'cd':
      case 'chdir':
      case 'set-location':
      case 'sl':
        await this.changeFolder(args, shell, place);
        return null;
      case 'pushd':
      case 'push-location':
        place.stack = { dir: place.dir, below: place.stack };
        await this.changeFolder(args, shell, place);
        return null;
      case 'popd':
      case 'pop-location':
        goTo(place, place.stack?.dir ?? null);
        place.stack = place.stack?.below;
        return null;
      case 'export':
      case 'set':
      case 'declare':
        for (const w of args) this.setGitDir(w, shell, place);
        return null;
      case 'eval':
      case 'iex':
      case 'invoke-expression':
        return this.script(args.map((w) => this.textOf(w)).join(' '), shell, place, depth + 1);
      case 'cmd':
        return this.windowsShell(args, at, depth);
      case 'powershell':
      case 'pwsh':
        return this.powerShell(args, at, depth);
      case 'git': {
        const refusal = await this.git(args, at, shell, depth, new Map(), 0);
        // It ran in the shell's own folder: `-C` and the like would have cleared this.
        if (at.fresh === 'repo') place.fresh = 'repo';
        return refusal;
      }
      default: {
        if (POSIX_SHELLS.has(name)) return this.posixShell(args, heredocs, at, depth);
        const fn = shell === 'posix' ? this.functions.get(raw) : undefined;
        return fn ? this.call(fn, place, depth) : null;
      }
    }
  }

  /**
   * The command itself, past what may stand in front of it: assignments,
   * `if`/`do`/`then`, and programs that run another. `at` is where that one
   * runs, when they say so (`env -C`, `GIT_DIR=x git ...`), and `apart` that
   * it isn't the shell itself that runs it.
   */
  private unwrap(all: readonly ShellWord[], shell: ShellKind, place: Place): { command: ShellWord; name: string; args: ShellWord[]; at: Place; apart: boolean } | null {
    const words = [...all];
    const at: Place = { ...place };
    let apart = false;
    // An assignment before a command is that command's; PowerShell's stands alone and lasts.
    if (shell === 'powershell' && /^\$env:GIT_DIR(=|$)/i.test(words[0]?.text ?? '')) {
      const joined = words.map((w) => w.text).join('');
      const value = joined.slice(joined.indexOf('=') + 1);
      place.gitDir = this.gitDirFolder({ text: value, literal: words.slice(1).every((w) => w.literal), quoted: false }, shell, place.dir);
      return null;
    }
    for (;;) {
      const first = words[0];
      if (first === undefined) return null;
      if (words.length < all.length) this.step();
      if (shell === 'cmd' && first.text.startsWith('@')) {
        words[0] = { ...first, text: first.text.slice(1) };
        continue;
      }
      if (shell === 'powershell') {
        const assigned = /^\$[\w:]+=(.*)$/s.exec(first.text);
        if (assigned) {
          words[0] = { ...first, text: assigned[1] ?? '' };
          if (assigned[1] === '') words.shift();
          continue;
        }
        if (first.text.startsWith('$') && /^[-+]?=$/.test(words[1]?.text ?? '')) {
          words.splice(0, 2);
          continue;
        }
      }
      if (/^[A-Za-z_]\w*\+?=/.test(first.text)) {
        this.setGitDir(first, shell, at);
        words.shift();
        continue;
      }
      const name = programName(first.text);
      if (shell === 'cmd' && (name === 'if' || name === 'for')) {
        const skip = name === 'for' ? words.findIndex((w) => /^do$/i.test(w.text)) + 1 : cmdCondition(words);
        if (skip === 0) return null;
        words.splice(0, skip);
        continue;
      }
      if (!first.quoted && LEADING_WORDS.has(shell === 'posix' ? first.text : name)) {
        words.shift();
        continue;
      }
      // PowerShell's `. git ...`.
      if (shell === 'powershell' && first.text === '.' && !first.quoted) {
        words.shift();
        continue;
      }
      const values = RUNNERS.get(name);
      if (values !== undefined) {
        words.shift();
        if (!IN_SHELL.has(name)) apart = true;
        if (!this.skipRunner(name, values, words, shell, at)) return null;
        continue;
      }
      if (name === 'start' && shell !== 'posix') {
        words.shift();
        apart = true;
        if (words[0]?.quoted === true && shell === 'cmd') words.shift();
        while (/^[/-]/.test(words[0]?.text ?? '')) {
          const option = words.shift()?.text ?? '';
          if (!/^[/-](d|workingdirectory)$/i.test(option)) continue;
          const dir = words.shift();
          goTo(at, dir ? this.folder(at.dir, dir, shell) : null);
        }
        continue;
      }
      return { command: first, name, args: words.slice(1), at, apart };
    }
  }

  /** Takes a runner's own options off `words`; false when it runs nothing (`command -v git`). */
  private skipRunner(name: string, values: RegExp, words: ShellWord[], shell: ShellKind, at: Place): boolean {
    for (;;) {
      this.step();
      const text = words[0]?.text ?? '';
      if ((name === 'env' || name === 'sudo') && /^[A-Za-z_]\w*=/.test(text)) {
        const assignment = words.shift();
        if (assignment) this.setGitDir(assignment, shell, at);
      } else if (text === '--') {
        words.shift();
        break;
      } else if (text.startsWith('-') || (name === 'exec' && text === '+')) {
        words.shift();
        if (name === 'command' && /^-\w*[vV]/.test(text)) return false;
        const folder = name === 'env' ? /^(?:-C|--chdir)(?:=(.*))?$/.exec(text) : name === 'sudo' ? /^(?:-D|--chdir)(?:=(.*))?$/.exec(text) : null;
        if (folder) {
          const dir = folder[1] === undefined ? words.shift() : { text: folder[1], literal: true, quoted: false };
          goTo(at, dir ? this.folder(at.dir, dir, shell) : null);
        } else if (name === 'env' && (text === '-S' || text === '--split-string')) {
          const line = words.shift();
          if (line) words.unshift(...(this.read(line.text, 'posix')[0]?.words ?? []));
        } else if (values.test(text)) words.shift();
      } else break;
    }
    if (name === 'timeout') words.shift();
    // `coproc NAME { ...; }`
    if (name === 'coproc' && words[1]?.text === '{' && !words[1].quoted) words.shift();
    return true;
  }

  // --- folders ----------------------------------------------------------------

  private async changeFolder(args: readonly ShellWord[], shell: ShellKind, place: Place): Promise<void> {
    const { mustWork } = this;
    const from = place.fresh === undefined ? place.dir : place.freshFrom;
    const rest = shell === 'powershell' ? powerShellFolder(args) : [...args];
    let driveToo = shell !== 'cmd';
    while (shell !== 'powershell' && rest.length > 0) {
      const text = rest[0]?.text ?? '';
      if (shell === 'cmd' ? /^\/d$/i.test(text) : /^(--|-[LPe@]+)$/.test(text)) {
        if (shell === 'cmd') driveToo = true;
        rest.shift();
        if (text === '--') break;
      } else break;
    }
    if (rest.length === 0) {
      // On its own it goes home, but in cmd, where it says where you are.
      if (shell !== 'cmd') goTo(place, this.options.home ?? null);
      return;
    }
    // cmd takes the rest of the line, spaces and all.
    const to: ShellWord | undefined = shell === 'cmd' ? { text: rest.map((w) => w.text).join(' '), literal: rest.every((w) => w.literal), quoted: true } : rest[0];
    if (to === undefined || (shell !== 'cmd' && rest.length > 1) || to.text === '-' || to.text === '+') return goTo(place, null);
    const drive = /^([A-Za-z]):/.exec(to.text)?.[1];
    if (!driveToo && to.literal && drive !== undefined && place.dir !== null && !place.dir.toLowerCase().startsWith(`${drive.toLowerCase()}:`)) return;
    goTo(place, await this.folderOrTop(to, shell, place));
    if (typeof from === 'string' && /\bmktemp\b/.test(to.substitution ?? to.prefix?.substitution ?? '')) this.beforeTemp.add(from);
    if (shell === 'posix' && mustWork && to.substitution !== undefined && this.makesFolder(to.substitution)) {
      place.fresh = 'made';
      place.freshFrom = from;
    }
  }

  /** `folder` from where `place` is, or for `$(git rev-parse --show-toplevel)`, with or without a folder after it, the top of the repository the shell is in. */
  private async folderOrTop(word: ShellWord, shell: ShellKind, place: Place): Promise<string | null> {
    const source = word.substitution ?? word.prefix?.substitution ?? '';
    if ((shell === 'posix' ? withoutErrors(source) : source).trim().replace(/\s+/g, ' ') !== TOP_FOLDER) return this.folder(place.dir, word, shell);
    const below = word.prefix?.rest ?? '';
    if (below !== '' && !/^[\\/]/.test(below)) return null;
    const dir = place.shellDir ?? null;
    // In a folder the line itself makes, what is there now says nothing.
    if (dir === null || this.steered || place.gitDir !== undefined || this.switched.some((s) => s.kind !== 'branch' && isInside(dir, s.dir))) return null;
    let top: string | null;
    try {
      top = this.ownPath(await this.facts.root(dir));
    } catch {
      return null;
    }
    return top === null || below === '' ? top : this.folder(top, { text: `.${below}`, literal: true, quoted: true }, shell);
  }

  /** A path as git prints it, in this machine's form. */
  private ownPath(printed: string): string | null {
    if (!this.windows) return printed.startsWith('/') ? posix.resolve(printed) : null;
    return /^([A-Za-z]:)?[\\/]/.test(printed) ? this.unlessElsewhere(win32.resolve(printed.replace(/^\/(?:cygdrive\/)?([A-Za-z])(?=\/|$)/, '$1:'))) : null;
  }

  /** Looking at a share contacts that machine, before anyone approved the command: only the chat's own. */
  private unlessElsewhere(dir: string): string | null {
    return dir.startsWith('\\\\') && (this.cwd === null || win32.parse(dir).root.toLowerCase() !== win32.parse(this.cwd).root.toLowerCase()) ? null : dir;
  }

  /**
   * `mktemp -d` alone, told only where and with what name: the folder it prints
   * is new and empty, if it worked. With any other option it may make or print
   * none (`--dry-run`) even then.
   */
  private makesFolder(source: string): boolean {
    const plain = withoutErrors(source).trim();
    // Outside quotes, a variable could be an option, or several words.
    if (!/^mktemp\s/.test(plain) || /[<>\\]/.test(plain) || /[$`*?[{]/.test(plain.replace(/"[^"`]*"|'[^']*'/g, ''))) return false;
    const [only, more] = this.read(plain, 'posix');
    if (only === undefined || more !== undefined || only.group !== undefined || only.inner.length > 0 || only.after !== ';') return false;
    const args = only.words.slice(1).map((w) => w.text);
    let isFolder = false;
    let templates = 0;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? '';
      if (arg === '--directory') isFolder = true;
      else if (/^-(?=.)[dt]*p?$/.test(arg)) {
        isFolder ||= arg.includes('d');
        // `-p` takes the next word, whatever it is.
        if (arg.endsWith('p') && ++i >= args.length) return false;
      } else if (!/^--tmpdir(=|$)/.test(arg) && (arg.startsWith('-') || !arg.includes('XXX') || ++templates > 1)) return false;
    }
    return isFolder;
  }

  /** The folder a word names from `base`, as this machine has it; null when that can't be worked out. */
  private folder(base: string | null, word: ShellWord, shell: ShellKind): string | null {
    let { text } = word;
    if (!word.literal || this.cwd === null || text.includes('\0') || text.length + (base?.length ?? 0) > MAX_PATH_LENGTH) return null;
    if (text === '~' || /^~[\\/]/.test(text)) {
      if (this.options.home === undefined) return null;
      text = this.options.home + text.slice(1);
    } else if (text.startsWith('~') && shell === 'posix' && !word.quoted) return null;
    if (!this.windows) return base === null && !text.startsWith('/') ? null : posix.resolve(base ?? '/', text);

    if (this.options.sandbox === true) {
      if (text.includes('\\') || /^[A-Za-z]:/.test(text)) return null;
      if (text.startsWith('/')) text = posix.normalize(text);
      const mounted = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(text);
      if (mounted) text = `${(mounted[1] ?? '').toUpperCase()}:\\${mounted[2] ?? ''}`;
      else if (text.startsWith('/')) return null;
    } else if (shell === 'posix') {
      const drive = /^\/(?:cygdrive\/)?([A-Za-z])(?:\/(.*))?$/.exec(text);
      if (drive) text = `${(drive[1] ?? '').toUpperCase()}:\\${drive[2] ?? ''}`;
      else if (/^\/(?!\/)/.test(text)) return null; // Git Bash's own folders, such as /tmp.
    }
    // `E:x` is wherever that drive was last, `HKLM:\` no folder at all.
    if (/^[A-Za-z]:(?![\\/])/.test(text) || /^\w{2,}:/.test(text)) return null;
    if (base === null && !/^([A-Za-z]:)?[\\/]/.test(text)) return null;
    return this.unlessElsewhere(win32.resolve(base ?? 'C:\\', text));
  }

  /** `GIT_DIR=x`, as the folder it makes git work in; any other word is left alone. */
  private setGitDir(word: ShellWord, shell: ShellKind, place: Place): void {
    const value = /^GIT_DIR=(.*)$/s.exec(word.text);
    if (value) place.gitDir = this.gitDirFolder({ ...word, text: value[1] ?? '' }, shell, place.dir);
  }

  private gitDirFolder(word: ShellWord, shell: ShellKind, dir: string | null): string | null {
    const to = this.folder(dir, word, shell);
    if (to === null) return null;
    const path = this.windows ? win32 : posix;
    return path.basename(to).toLowerCase() === '.git' ? path.dirname(to) : to;
  }

  // --- shells inside shells -----------------------------------------------------

  private async windowsShell(args: readonly ShellWord[], place: Place, depth: number): Promise<string | null> {
    // Git Bash needs two slashes, or it takes `/c` for a folder.
    const option = /^\/{1,2}[ckr]/i;
    const run = args.findIndex((w) => option.test(w.text));
    if (run === -1) return null;
    const joined = args[run]?.text.replace(option, '') ?? '';
    const rest = args.slice(run + 1);
    return this.script(asLine(joined === '' ? rest : [{ text: joined, literal: true, quoted: false }, ...rest]), 'cmd', place, depth + 1);
  }

  private async posixShell(args: readonly ShellWord[], heredocs: readonly string[], place: Place, depth: number): Promise<string | null> {
    let i = 0;
    let script = false;
    let fromInput = false;
    for (; i < args.length; i++) {
      const text = args[i]?.text ?? '';
      if (text === '--' || text === '-') {
        i++;
        break;
      }
      if (!/^[-+]./.test(text)) break;
      // bash takes its long options with one dash too.
      if (/^--?(rcfile|init-file)$/.test(text)) i++;
      if (/^(--|-(rcfile|init-file|login|norc|noprofile|noediting|posix|restricted|verbose|debugger)$)/.test(text)) continue;
      if (/^-.*c/.test(text)) script = true;
      if (/^-.*s/.test(text)) fromInput = true;
      // Each `o` in `-euo pipefail` takes a word, wherever it stands; the script comes after all of them.
      i += text.match(/o/gi)?.length ?? 0;
    }
    const first = args[i];
    if (script) return first ? this.script(this.textOf(first), 'posix', place, depth + 1) : null;
    if (first && !fromInput) return null; // A script file.
    for (const body of heredocs) {
      const refusal = await this.script(body, 'posix', place, depth + 1);
      if (refusal !== null) return refusal;
    }
    return null;
  }

  /** What a word comes to: `$(cat <<'EOF' ... EOF)` is the heredoc's text. */
  private textOf(word: ShellWord): string {
    if (word.substitution === undefined || !/^cat\s*<</.test(word.substitution)) return word.text;
    const [only, more] = this.read(word.substitution, 'posix');
    return (more === undefined && only?.words.length === 1 && only.heredocs.length === 1 ? only.heredocs[0] : undefined) ?? word.text;
  }

  private async powerShell(args: readonly ShellWord[], place: Place, depth: number): Promise<string | null> {
    for (let i = 0; i < args.length; i++) {
      const text = args[i]?.text ?? '';
      const option = /^[-/](\w+)$/.exec(text)?.[1]?.toLowerCase();
      if (option === undefined) return this.script(asLine(args.slice(i)), 'powershell', place, depth + 1);
      if ('command'.startsWith(option)) return this.script(asLine(args.slice(i + 1)), 'powershell', place, depth + 1);
      if ('file'.startsWith(option) || option === 'ec' || 'encodedcommand'.startsWith(option)) return null;
      if (option === 'wd' || (option.length > 1 && 'workingdirectory'.startsWith(option))) {
        const dir = args[++i];
        goTo(place, dir ? this.folder(place.dir, dir, 'powershell') : null);
      } else if (/^(ep|ex\w*|version|v|outputformat|o\w*|if|inputformat|inp\w*|w\w*|config\w*|psconsolefile|settingsfile|custompipename)$/.test(option)) i++;
    }
    return null;
  }

  // --- git ------------------------------------------------------------------

  private async git(all: readonly ShellWord[], place: Place, shell: ShellKind, depth: number, aliases: Map<string, string>, expanded: number): Promise<string | null> {
    let i = 0;
    for (; i < all.length; i++) {
      const word = all[i];
      const text = word?.text ?? '';
      const value = all[i + 1];
      if (text === '-C') {
        if (value && value.text !== '') goTo(place, await this.folderOrTop(value, shell, place));
        i++;
      } else if (text === '-c') {
        const alias = /^alias\.([^=]+)=(.*)$/is.exec(value?.text ?? '');
        if (alias) aliases.set((alias[1] ?? '').toLowerCase(), alias[2] ?? '');
        i++;
      } else if (text === '--git-dir') {
        place.gitDir = value ? this.gitDirFolder(value, shell, place.dir) : null;
        i++;
      } else if (word && text.startsWith('--git-dir=')) {
        place.gitDir = this.gitDirFolder({ ...word, text: text.slice('--git-dir='.length) }, shell, place.dir);
      } else if (/^(-h|--help|-v|--version)$/.test(text)) return null;
      else if (GIT_VALUE_OPTIONS.has(text)) i++;
      else if (!text.startsWith('-')) break;
    }
    const sub = all[i]?.text ?? '';
    const args = all.slice(i + 1);
    if (!JUDGED.has(sub)) {
      const alias = aliases.get(sub.toLowerCase());
      if (alias === undefined || expanded > 5) return null;
      if (alias.startsWith('!')) return this.script(`${alias.slice(1)} ${asLine(args)}`, 'posix', { ...place, stack: undefined }, depth + 1);
      return this.git([...(this.read(alias, 'posix')[0]?.words ?? []), ...args], place, shell, depth, aliases, expanded + 1);
    }
    if (args[0]?.text === '--help' || (args.length === 1 && args[0]?.text === '-h')) return null;
    if (place.fresh !== undefined && place.gitDir === undefined) {
      if (sub === 'init' && isPlainInit(args)) place.fresh = 'repo';
      // If `mktemp` failed, this runs in the folder before, so it has to be allowed there.
      if (COMMITTING.has(sub) && place.fresh === 'repo') return this.commit(sub, args, place.freshFrom ?? null);
    }
    const dir = place.gitDir !== undefined ? place.gitDir : place.dir;
    // Nor is it known then which folder a switch is in: one that may mean main could be in the folder before.
    if (dir === null && mayMeanMain(sub, args)) for (const from of this.beforeTemp) this.switched.push({ dir: from, kind: 'branch', branch: undefined });
    if (sub === 'push') return this.push(args, dir);
    if (COMMITTING.has(sub)) return this.commit(sub, args, dir);
    await this.noteBranch(sub, args, dir, place.dir, shell);
    return null;
  }

  private async commit(sub: string, args: readonly ShellWord[], dir: string | null): Promise<string | null> {
    const has = (option: string, min: number): boolean => args.some((w) => isOption(w.text, option, min));
    if (sub === 'merge' && !has('--continue', 5)) return null;
    if (sub === 'commit' && isDryRun(args)) return null;
    // Stopping one that is under way commits nothing.
    if (sub !== 'commit' && args.length === 1 && (has('--abort', 4) || has('--quit', 4))) return null;
    const branch = await this.branchOf(dir);
    if (branch === undefined) return `${GIT_BRANCH_UNCHECKED} ${HOW_TO_CHECK}`;
    if (branch === null || !MAIN.test(branch)) return null;
    return `OtherBench's git safety rules don't allow committing directly on '${branch}' (git ${sub}). Commit on dev or a feature branch instead: \`git switch -c <name>\` takes your changes with you.`;
  }

  /** The branch a commit here would go on. Null: none, or it would be the first commit. Undefined: it can't be worked out. */
  private async branchOf(dir: string | null): Promise<string | null | undefined> {
    if (dir === null || this.facts.stopped) return undefined;
    const branch = await this.branchIn(dir);
    // Read after asking: an answer git was stopped from giving is never made up from the line.
    return this.facts.stopped ? undefined : branch;
  }

  private async branchIn(dir: string): Promise<string | null | undefined> {
    let switched: Switched | undefined;
    for (let i = this.switched.length - 1; i >= 0 && switched === undefined; i--) {
      const s = this.switched[i];
      if (s && (s.kind === 'folder' ? isInside(dir, s.dir) : s.kind === 'branch' && (await this.sameTree(s.dir, dir)))) switched = s;
    }
    try {
      if (!(await this.facts.hasHead(dir))) return null;
      return switched ? switched.branch : await this.facts.branch(dir);
    } catch {
      // Not there yet: the line may be about to make it.
      if (this.switched.some((s) => s.kind === 'init' && isInside(dir, s.dir))) return null;
      return switched?.branch;
    }
  }

  /** Whether a switch made in `from` is `dir`'s too. */
  private async sameTree(from: string, dir: string): Promise<boolean> {
    if (from === dir) return true;
    try {
      return (await this.facts.root(from)) === (await this.facts.root(dir));
    } catch {
      // One of them isn't there yet.
      return isInside(dir, from);
    }
  }

  // --- pushes -----------------------------------------------------------------

  private async push(args: readonly ShellWord[], dir: string | null): Promise<string | null> {
    const plain: ShellWord[] = [];
    let repo: string | undefined;
    let everything: string | undefined;
    let tags = false;
    for (let i = 0; i < args.length; i++) {
      const word = args[i];
      const text = word?.text ?? '';
      if (word === undefined) break;
      if (text === '--') {
        plain.push(...args.slice(i + 1));
        break;
      }
      if (!text.startsWith('-') || text === '-') plain.push(word);
      else if (text.startsWith('--')) {
        const [name = '', value] = splitOption(text);
        if (/^--for/.test(name)) {
          const lease = name.length > '--force-'.length && '--force-with-lease'.startsWith(name);
          if (!lease && ('--force'.startsWith(name) || '--force-if-includes'.startsWith(name))) return forced(text);
          // Only an id written out is one somebody looked at: a branch or a variable is whatever it is by then.
          if (lease && !/^[^:]+:[\da-f]{6,64}$/i.test(value ?? '')) {
            return `OtherBench's git safety rules don't allow ${text} without the commit it expects. Push without it; only if the user asked for this rewrite, use --force-with-lease=<ref>:<expected sha>.`;
          }
        } else if (isOption(name, '--mirror', 3)) return forced(text); // It overwrites and deletes whatever differs there.
        else if (isOption(name, '--all', 4) || isOption(name, '--branches', 3)) everything = text;
        else if (isOption(name, '--tags', 4)) tags = true;
        else if (isOption(name, '--repo', 5)) repo = value ?? args[++i]?.text;
        else if (value === undefined && (isOption(name, '--push-option', 4) || isOption(name, '--receive-pack', 6) || isOption(name, '--exec', 3) || isOption(name, '--recurse-submodules', 6))) i++;
      } else {
        for (let k = 1; k < text.length; k++) {
          if (text[k] === 'f') return forced(text);
          if (text[k] !== 'o') continue;
          if (k === text.length - 1) i++;
          break;
        }
      }
    }
    const plus = plain.find((w) => w.text.startsWith('+'));
    if (plus) return forced(plus.text);

    const remote = plain[0]?.text ?? repo ?? '';
    if (remote !== 'github' && !/^(\w+:\/\/)?([^/@]*@)?(www\.|ssh\.)?github\.com[:/]/i.test(remote)) return null;
    if (everything !== undefined) return `OtherBench's git safety rules don't allow git push ${everything} to GitHub: it would publish private branches. Push the branches you mean by name.`;
    const refs = plain.slice(1);
    let current = refs.length === 0 && !tags;
    for (const word of refs) {
      const isCurrent = CURRENT_BRANCH.has((word.substitution ?? '').replace(/\s+/g, ' '));
      if (isCurrent) {
        current = true;
        continue;
      }
      const [source = '', target] = word.text.split(':');
      if (/^(HEAD|@)([~^].*|@\{.*)?$/.test(source)) current = true;
      for (const ref of [source, target ?? '']) if (isPrivateRef(ref)) return privateBranch(ref);
    }
    if (!current) return null;
    const branch = await this.branchOf(dir).catch(() => undefined);
    if (branch === undefined) return `${GIT_BRANCH_UNCHECKED} Name the branch to push (git push github <branch>).`;
    return branch !== null && isPrivateRef(branch) ? privateBranch(branch) : null;
  }

  // --- what the line itself does to a branch --------------------------------------

  private async noteBranch(sub: string, args: readonly ShellWord[], dir: string | null, from: string | null, shell: ShellKind): Promise<void> {
    if (sub === 'init' || sub === 'worktree') return this.noteFolder(sub, args, from, shell);
    if (dir === null) return;
    const now = (branch: string | null | undefined): void => void this.switched.push({ dir, kind: 'branch', branch });
    if (sub === 'symbolic-ref') {
      const [head, ref] = args.filter((w) => !w.text.startsWith('-'));
      if (head?.text === 'HEAD' && ref) now(ref.literal ? ref.text.replace(/^refs\/heads\//, '') : undefined);
      return;
    }
    if (sub === 'branch') {
      const names = args.filter((w) => !w.text.startsWith('-'));
      const options = args.filter((w) => w.text.startsWith('-')).map((w) => w.text);
      if (options.some((o) => /^-\w*[mM]/.test(o) || isOption(o, '--move', 4))) {
        const to = names[names.length - 1];
        // `git branch -m old new` renames the branch you are on only if that is `old`.
        if (to && (names.length === 1 || (await this.branchOf(dir)) === names[0]?.text)) now(to.literal ? to.text : undefined);
      } else if (names[0]?.literal === true && options.every((o) => /^-[fqt]+$/.test(o) || /^--(force|track|quiet)/.test(o))) this.made.add(names[0].text);
      return;
    }
    const to = switchTarget(sub, args);
    if (to === null) return;
    if ('branch' in to) {
      if (typeof to.branch === 'string') this.made.add(to.branch);
      return now(to.branch);
    }
    const { name } = to;
    if (MAIN.test(name) || this.made.has(name)) return now(name);
    let exists = true;
    try {
      exists = await this.facts.hasBranch(dir, name);
    } catch {
      return now(undefined);
    }
    if (exists) now(name);
    // `checkout` with anything else restores a file, and the branch stays; `switch` fails, and what follows a `;` still runs.
    else if (sub === 'switch') now(undefined);
  }

  /** `git init` and `git worktree add`: a folder that may not be there yet. */
  private noteFolder(sub: string, args: readonly ShellWord[], from: string | null, shell: ShellKind): void {
    const add = sub === 'worktree';
    if (add && args[0]?.text !== 'add') return;
    const plain: ShellWord[] = [];
    let created: ShellWord | undefined;
    let detached = false;
    const rest = add ? args.slice(1) : args;
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i];
      if (word === undefined) break;
      const { text } = word;
      if (!text.startsWith('-') || text === '-') plain.push(word);
      else if (/^-[bB]$/.test(text)) created = rest[++i];
      else if (/^(--initial-branch|--separate-git-dir|--object-format|--reason|--template)$/.test(text)) i++;
      else if (add && (/^-\w*d/.test(text) || isOption(text, '--detach', 4))) detached = true;
    }
    const at = plain[0];
    const dir = at ? this.folder(from, at, shell) : from;
    if (dir === null) return;
    if (!add) return void this.switched.push({ dir, kind: 'init', branch: null });
    if (at === undefined) return;
    const name = created ?? plain[1] ?? { ...at, text: win32.basename(at.text) };
    this.switched.push({ dir, kind: 'folder', branch: detached ? null : name.literal && name.text !== '-' ? name.text : undefined });
  }
}

/** A substitution's text without a last `2>/dev/null`, which changes nothing it prints. */
const withoutErrors = (source: string): string => source.trim().replace(/\s2>\s*\/dev\/null$/, '');

function goTo(place: Place, dir: string | null): void {
  place.dir = dir;
  place.fresh = undefined;
}

/** The commands from `at` that are the function's body: a `( ... )`, or up to the `}` that closes its `{`. */
function functionBody(commands: readonly ShellCommand[], at: number): ShellCommand[] {
  let open = 0;
  let end = at;
  do {
    for (const { text, quoted } of commands[end]?.words ?? []) {
      if (quoted || !LEADING_WORDS.has(text)) break;
      if (text === '{') open++;
      else if (text === '}') open--;
    }
    end++;
  } while (open > 0 && end < commands.length);
  return commands.slice(at, end).map((c, i) => (i === 0 ? { ...c, defines: undefined } : c));
}

/** The folder Set-Location is given, past its parameters; a word it can't be when one isn't known here. */
function powerShellFolder(args: readonly ShellWord[]): ShellWord[] {
  const plain: ShellWord[] = [];
  const isOneOf = (names: readonly string[], name: string): boolean => names.includes(name) || (name.length > 1 && names.some((n) => n.length > 5 && n.startsWith(name)));
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === undefined) break;
    const option = word.quoted ? null : /^-([A-Za-z]+)(?::(.*))?$/s.exec(word.text);
    const name = option?.[1]?.toLowerCase();
    const value = option?.[2] ?? '';
    if (name === undefined) plain.push(word);
    else if (isOneOf(PS_FOLDER, name)) {
      if (value !== '') plain.push({ ...word, text: value });
    } else if (isOneOf(PS_FLAGS, name)) continue;
    else if (isOneOf(PS_VALUES, name)) {
      if (value === '') i++;
    } else return [{ text: '', literal: false, quoted: false }];
  }
  return plain;
}

/** `git init` with nothing that would put the repository, or its history, anywhere but here. */
function isPlainInit(args: readonly ShellWord[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const text = args[i]?.text ?? '';
    if (/^(-b|--initial-branch)$/.test(text)) i++;
    else if (!/^(-q|--quiet|-b.+|--initial-branch=.*)$/s.test(text)) return false;
  }
  return true;
}

/** Whether this could put the branch it is run on, whichever that is, on main. What follows `--` in a checkout is files. */
function mayMeanMain(sub: string, args: readonly ShellWord[]): boolean {
  if (!SWITCHING.has(sub)) return false;
  const files = sub === 'checkout' ? args.findIndex((w) => w.text === '--') : -1;
  return (files === -1 ? args : args.slice(0, files)).some((w) => !w.literal || MAY_BE_MAIN.test(w.text));
}

/** `git commit --dry-run`, and not as another option's value, a file, or taken back. */
function isDryRun(args: readonly ShellWord[]): boolean {
  let dry = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === undefined || word.text === '--') break;
    const { text } = word;
    // A variable could be an option that takes the next word.
    if (!word.literal && !/^-(-?)\w/.test(text)) return false;
    if (text.startsWith('--')) {
      const [name, value] = splitOption(text);
      if (isOption(name, '--no-dry-run', 6)) return false;
      if (isOption(name, '--dry-run', 4)) dry = true;
      else if (value === undefined && COMMIT_VALUES.some((o) => o.startsWith(name))) i++;
    } else if (text.startsWith('-')) {
      // In a cluster, the rest of the word is the value, or the next one.
      const takes = text.slice(1).search(/[mFCctuS]/) + 1;
      if (takes === text.length - 1 && /[mFCct]/.test(text[takes] ?? '')) i++;
    }
  }
  return dry;
}

/**
 * What a `git checkout` or `git switch` leaves HEAD on. Null: where it was.
 * `branch` when the line says so outright (undefined: it can't be told);
 * `name` when it depends on there being such a branch.
 */
function switchTarget(sub: string, args: readonly ShellWord[]): { branch: string | null | undefined } | { name: string } | null {
  const plain: ShellWord[] = [];
  let created: ShellWord | undefined;
  let track = false;
  let detach = false;
  const creates = sub === 'checkout' ? /[bB]/ : /[cC]/;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (word === undefined) break;
    const { text } = word;
    if (text === '--') {
      if (i < args.length - 1) return null; // Files.
      break;
    }
    if (!text.startsWith('-') || text === '-') {
      plain.push(word);
      continue;
    }
    if (text.startsWith('--')) {
      const [name = '', value] = splitOption(text);
      const next = (): ShellWord | undefined => (value === undefined ? args[++i] : { ...word, text: value });
      // A branch with no commits: the first one may be made anywhere.
      if (isOption(name, '--orphan', 4)) return { branch: null };
      if (sub === 'switch' && (isOption(name, '--create', 4) || isOption(name, '--force-create', 9))) created = next();
      else if (isOption(name, '--detach', 4)) detach = true;
      else if (isOption(name, '--track', 3)) track = true;
      else if (isOption(name, '--patch', 5) || isOption(name, '--pathspec-from-file', 7)) return null;
      else if (isOption(name, '--conflict', 4)) next();
      continue;
    }
    const at = text.slice(1).search(creates);
    const flags = at === -1 ? text : text.slice(0, at + 1);
    if (flags.includes('p')) return null;
    if (flags.includes('d')) detach = true;
    if (flags.includes('t')) track = true;
    if (at !== -1) created = at + 2 < text.length ? { ...word, text: text.slice(at + 2) } : args[++i];
  }
  if (created) return { branch: created.literal ? created.text : undefined };
  if (detach) return { branch: null };
  const to = plain[0];
  if (to === undefined || plain.length > 1) return null; // Nothing, or files.
  if (!to.literal || to.text === '-' || to.text.startsWith('@{')) return { branch: undefined };
  if (/^(HEAD|@|\.{1,2})$/.test(to.text)) return null;
  if (track) return { branch: to.text.replace(/^(refs\/remotes\/)?[^/]+\//, '') };
  return { name: to.text };
}

/** Commands whose output is the branch you are on. */
const CURRENT_BRANCH: ReadonlySet<string> = new Set(['git branch --show-current', 'git rev-parse --abbrev-ref HEAD', 'git symbolic-ref --short HEAD', 'git symbolic-ref --short -q HEAD']);

/** `claude-files`, `archive/*` or `private/*`, however the ref is spelt, in any letter case (one file on Windows); or a pattern that would take them in. */
function isPrivateRef(ref: string): boolean {
  const name = ref.toLowerCase().replace(/^refs\/heads\/|^heads\//, '');
  const star = name.indexOf('*');
  if (star !== -1 && ['claude-files', 'archive/', 'private/', 'refs/heads/'].some((p) => p.startsWith(name.slice(0, star)))) return true;
  return /(^|\/)(claude-files($|[~^@/])|archive\/|private\/)/.test(name);
}

function forced(how: string): string {
  return `OtherBench's git safety rules don't allow a force push (${how}): history on shared branches is never rewritten. Push without it, and if the remote has moved on, fetch and merge first. Only if the user asked for this rewrite, use --force-with-lease=<ref>:<expected sha>.`;
}

function privateBranch(ref: string): string {
  return `OtherBench's git safety rules don't allow pushing '${ref}' to GitHub: claude-files, archive/* and private/* only ever go to origin. Push it to origin instead (git push origin <branch>).`;
}

/** `git`, from `git.exe`, a path to it, or any letter case. */
function programName(text: string): string {
  return (text.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '');
}

/** How many words cmd's `if` and its condition take, 0 when it has no form known here. */
function cmdCondition(words: readonly ShellWord[]): number {
  let i = 1;
  while (/^(\/i|not)$/i.test(words[i]?.text ?? '')) i++;
  if (/^(exist|errorlevel|defined|cmdextversion)$/i.test(words[i]?.text ?? '')) return i + 2;
  if ((words[i]?.text ?? '').includes('==')) return i + 1;
  return /^(==|equ|neq|lss|leq|gtr|geq)$/i.test(words[i + 1]?.text ?? '') ? i + 3 : 0;
}

/** An argument as an abbreviation of `option` git would take: at least `min` characters of it. */
function isOption(text: string, option: string, min: number): boolean {
  const [name = ''] = splitOption(text);
  return name.length >= min && option.startsWith(name);
}

function splitOption(text: string): [string, string | undefined] {
  const at = text.indexOf('=');
  return at === -1 ? [text, undefined] : [text.slice(0, at), text.slice(at + 1)];
}

/** Words as a line another shell would read as the same words. One alone is the line itself. */
function asLine(words: readonly ShellWord[]): string {
  if (words.length === 1) return words[0]?.text ?? '';
  return words.map((w) => (/[\s&|;<>()"'^`{}#]/.test(w.text) ? `"${w.text.replace(/["`\u201c-\u201e]/g, '')}"` : w.text)).join(' ');
}

function isWindowsPath(path: string): boolean {
  return /^([A-Za-z]:|[\\/]{2})/.test(path);
}

/** `dir` is `parent` or in it. Both are absolute and tidy. */
function isInside(dir: string, parent: string): boolean {
  const windows = isWindowsPath(parent);
  const [d, p] = windows ? [dir.toLowerCase(), parent.toLowerCase()] : [dir, parent];
  const sep = windows ? '\\' : '/';
  return d === p || d.startsWith(p.endsWith(sep) ? p : p + sep);
}
