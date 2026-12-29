/**
 * Reads a command line the way the shell that runs it would, far enough to
 * tell its commands from its text (`git-rules.ts`): what is a separate
 * command, what is inside quotes, a heredoc or a comment, and what a
 * substitution runs. Pure text: nothing is expanded, run or looked up.
 *
 * It is a reader for ordinary commands, not a full grammar. What it doesn't
 * model reads as plain words, so odd input is misread rather than an error;
 * only nesting past MAX_DEPTH throws.
 */

export type ShellKind = 'posix' | 'cmd' | 'powershell';

/** What separates two commands. A new line, and PowerShell's braces, count as ';'. */
export type Separator = ';' | '&&' | '||' | '|' | '&';

export interface ShellWord {
  /** The word with quotes and escapes taken out; a variable or substitution stays as written. */
  text: string;
  /** No variable, substitution or unquoted file pattern in it: `text` is exactly what the command gets. */
  literal: boolean;
  /** Any of it was quoted or escaped. */
  quoted: boolean;
  /** The word is one command substitution and nothing else: what is in it. */
  substitution?: string;
}

export interface ShellCommand {
  words: ShellWord[];
  /** A `( ... )` group in place of words. */
  group?: ShellCommand[];
  /** What its substitutions and parentheses run, before it does. */
  inner: ShellCommand[][];
  /** Heredoc bodies it reads as its input. */
  heredocs: string[];
  before: Separator;
  after: Separator;
}

const MAX_DEPTH = 40;
const NAME_START = /[A-Za-z_]/;

interface PendingHeredoc {
  command: ShellCommand;
  end: string;
  stripTabs: boolean;
  expands: boolean;
}

export function readShellLine(text: string, shell: ShellKind): ShellCommand[] {
  return new Reader(text, shell, 0).list(false);
}

class Reader {
  private at = 0;
  private pending: PendingHeredoc[] = [];
  private commands: ShellCommand[] = [];
  private command: ShellCommand = emptyCommand();
  private word: ShellWord | null = null;
  /** How long the open word was when its substitution ended: any longer, and it is more than that. */
  private substitutionEnd = 0;
  /** The next word is a redirection's target, not an argument. */
  private target = false;

  constructor(
    private readonly s: string,
    private readonly shell: ShellKind,
    private readonly depth: number
  ) {
    if (depth > MAX_DEPTH) throw new Error('This command line is nested too deeply to read.');
  }

  /** Commands up to the end, or with `closes` up to the `)` that closes this list. */
  list(closes: boolean): ShellCommand[] {
    const { s, shell } = this;
    const posix = shell === 'posix';
    const escape = posix ? '\\' : shell === 'cmd' ? '^' : '`';
    while (this.at < s.length) {
      const c = s[this.at] ?? '';
      const next = s[this.at + 1] ?? '';
      if (c === escape && (next !== '' || posix)) {
        const lineEnd = next === '\n' ? 2 : next === '\r' && s[this.at + 2] === '\n' ? 3 : 0;
        if (lineEnd > 0) this.at += lineEnd;
        else {
          this.open().text += next;
          this.open().quoted = true;
          this.at += 2;
        }
      } else if (c === '\n') {
        this.endCommand(';');
        this.at++;
        this.readHeredocs();
      } else if (c === ' ' || c === '\t' || c === '\r') {
        this.endWord();
        this.at++;
      } else if (c === '"') {
        this.open().quoted = true;
        this.at++;
        this.doubleQuoted(true);
      } else if (c === "'" && shell !== 'cmd') {
        this.singleQuoted();
      } else if (c === '#' && shell !== 'cmd' && this.word === null) {
        const end = s.indexOf('\n', this.at);
        this.at = end === -1 ? s.length : end;
      } else if (shell === 'powershell' && c === '<' && next === '#') {
        const end = s.indexOf('#>', this.at + 2);
        this.at = end === -1 ? s.length : end + 2;
      } else if (shell === 'powershell' && c === '@' && (next === "'" || next === '"') && this.hereString(next)) {
        // Read by hereString.
      } else if (c === '$' && shell !== 'cmd') {
        this.dollar(false);
      } else if (c === '`' && posix) {
        this.backticks();
      } else if (c === '%' && shell === 'cmd') {
        this.percent();
      } else if (c === '(') {
        this.parenthesis();
      } else if (c === ')' && (closes || shell !== 'cmd')) {
        this.endCommand(';');
        this.at++;
        if (closes) return this.commands;
      } else if (shell === 'powershell' && (c === '{' || c === '}')) {
        if (c === '{' && this.word !== null) this.copyBraces();
        else {
          this.endCommand(';');
          this.at++;
        }
      } else if (c === ';') {
        this.endCommand(';');
        this.at++;
      } else if (c === '&') {
        this.ampersand(next);
      } else if (c === '|') {
        this.endCommand(next === '|' ? '||' : '|');
        this.at += next === '|' || next === '&' ? 2 : 1;
      } else if (c === '<' || c === '>') {
        this.redirection(c, next);
      } else {
        const word = this.open();
        word.text += c;
        if ((c === '*' || c === '?' || c === '[') && shell !== 'cmd') word.literal = false;
        this.at++;
      }
    }
    this.endCommand(';');
    return this.commands;
  }

  private open(): ShellWord {
    this.word ??= { text: '', literal: true, quoted: false };
    return this.word;
  }

  private endWord(): void {
    if (this.word?.substitution !== undefined && this.word.text.length !== this.substitutionEnd) delete this.word.substitution;
    if (this.word !== null && !this.target) this.command.words.push(this.word);
    if (this.word !== null) this.target = false;
    this.word = null;
  }

  private endCommand(separator: Separator): void {
    this.endWord();
    this.target = false;
    const { command } = this;
    if (command.words.length === 0 && command.group === undefined && command.inner.length === 0) {
      // An empty line after `&&` or `|` doesn't end the pair; a separator alone on a line joins what is around it.
      if (separator === ';') return;
      command.before = separator;
      const last = this.commands[this.commands.length - 1];
      if (last) last.after = separator;
      return;
    }
    command.after = separator;
    this.commands.push(command);
    this.command = { ...emptyCommand(), before: separator };
  }

  private nested(): ShellCommand[] {
    const inner = new Reader(this.s, this.shell, this.depth + 1);
    inner.at = this.at;
    const list = inner.list(true);
    this.at = inner.at;
    return list;
  }

  private parenthesis(): void {
    const { words, group } = this.command;
    const atStart = this.word === null && words.length === 0 && group === undefined;
    if (this.shell === 'posix' && atStart && this.s[this.at + 1] === '(') return this.skipArithmetic();
    // In cmd a parenthesis among a command's arguments is only a character.
    if (this.shell === 'cmd' && !atStart && !/^@?(if|for|else)$/i.test(words[0]?.text ?? '')) {
      this.open().text += '(';
      this.at++;
      return;
    }
    const from = this.at++;
    const list = this.nested();
    if (atStart) {
      this.command.group = list;
      return;
    }
    this.command.inner.push(list);
    if (this.shell !== 'powershell') return;
    // In PowerShell its result is an argument.
    const word = this.open();
    if (word.text === '') word.substitution = this.s.slice(from + 1, this.at - 1).trim();
    word.literal = false;
    word.text += this.s.slice(from, this.at);
    this.substitutionEnd = word.text.length;
  }

  /** `$(( ... ))` or `(( ... ))`: sums, where `<<` is no heredoc. */
  private skipArithmetic(): void {
    let open = 0;
    while (this.at < this.s.length) {
      const c = this.s[this.at++];
      if (c === '(') open++;
      else if (c === ')' && --open === 0) return;
    }
  }

  private ampersand(next: string): void {
    if (next === '&') {
      this.endCommand('&&');
      this.at += 2;
    } else if (next === '>' && this.shell === 'posix') {
      this.endWord();
      this.at++;
    } else if (this.shell === 'powershell' && this.word === null && this.command.words.length === 0) {
      this.at++; // The call operator.
    } else {
      this.endCommand('&');
      this.at++;
    }
  }

  private redirection(c: string, next: string): void {
    const posix = this.shell === 'posix';
    if (posix && next === '(') {
      this.open().literal = false;
      this.at += 2;
      this.command.inner.push(this.nested());
      return;
    }
    // `2>`: the number is the redirection's, not an argument.
    if (this.word !== null && !this.word.quoted && /^(\d+|\*)$/.test(this.word.text)) this.word = null;
    this.endWord();
    if (posix && c === '<' && next === '<' && this.s[this.at + 2] !== '<') return this.heredoc();
    this.at++;
    while (/[<>&|]/.test(this.s[this.at] ?? '')) this.at++;
    this.target = true;
  }

  private heredoc(): void {
    const m = /<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s'"\\;&|<>()])+)/y;
    m.lastIndex = this.at;
    const found = m.exec(this.s);
    if (!found) {
      this.at += 2;
      return;
    }
    this.at = m.lastIndex;
    const raw = found[2] ?? '';
    this.pending.push({ command: this.command, end: raw.replace(/['"\\]/g, ''), stripTabs: found[1] === '-', expands: !/['"\\]/.test(raw) });
  }

  /** At the start of a line: the bodies of the heredocs the line before asked for. */
  private readHeredocs(): void {
    for (const doc of this.pending.splice(0)) {
      const lines: string[] = [];
      while (this.at < this.s.length) {
        const end = this.s.indexOf('\n', this.at);
        const line = this.s.slice(this.at, end === -1 ? undefined : end).replace(/\r$/, '');
        this.at = end === -1 ? this.s.length : end + 1;
        if ((doc.stripTabs ? line.replace(/^\t+/, '') : line) === doc.end) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      doc.command.heredocs.push(body);
      if (doc.expands) doc.command.inner.push(...this.substitutionsIn(body));
    }
  }

  /** What the substitutions in text that expands like a double-quoted string run. */
  private substitutionsIn(text: string): ShellCommand[][] {
    const inner = new Reader(text, this.shell, this.depth + 1);
    inner.doubleQuoted(false);
    return inner.command.inner;
  }

  /** PowerShell's `@'` or `@"` string: only when the quote ends its line. */
  private hereString(quote: string): boolean {
    const start = /@['"][ \t]*\r?\n/y;
    start.lastIndex = this.at;
    if (!start.test(this.s)) return false;
    const from = start.lastIndex;
    const end = this.s.indexOf(`\n${quote}@`, from - 1);
    const body = this.s.slice(from, end === -1 ? undefined : Math.max(from, end));
    const word = this.open();
    word.quoted = true;
    word.text += body;
    if (quote === '"') {
      if (body.includes('$')) word.literal = false;
      this.command.inner.push(...this.substitutionsIn(body));
    }
    this.at = end === -1 ? this.s.length : end + 3;
    return true;
  }

  private singleQuoted(): void {
    const word = this.open();
    word.quoted = true;
    this.at++;
    while (this.at < this.s.length) {
      const end = this.s.indexOf("'", this.at);
      word.text += this.s.slice(this.at, end === -1 ? undefined : end);
      this.at = end === -1 ? this.s.length : end + 1;
      // PowerShell writes a quote inside one as two.
      if (this.shell !== 'powershell' || this.s[this.at] !== "'") return;
      word.text += "'";
      this.at++;
    }
  }

  /** From inside the quote to past its end; with `ends` false, the whole text. */
  private doubleQuoted(ends: boolean): void {
    const { s, shell } = this;
    const word = this.open();
    while (this.at < s.length) {
      const c = s[this.at] ?? '';
      const next = s[this.at + 1] ?? '';
      if (c === '"' && shell === 'powershell' && next === '"') {
        word.text += '"';
        this.at += 2;
      } else if (c === '"' && ends) {
        this.at++;
        return;
      } else if (shell === 'posix' && c === '\\' && /[$`"\\\n]/.test(next)) {
        if (next !== '\n') word.text += next;
        this.at += 2;
      } else if (shell === 'powershell' && c === '`') {
        word.text += next;
        this.at += 2;
      } else if (c === '$' && shell !== 'cmd') {
        this.dollar(true);
      } else if (c === '`' && shell === 'posix') {
        this.backticks();
      } else if (c === '%' && shell === 'cmd') {
        this.percent();
      } else {
        word.text += c;
        this.at++;
      }
    }
  }

  private dollar(inQuotes: boolean): void {
    const { s } = this;
    const posix = this.shell === 'posix';
    const next = s[this.at + 1] ?? '';
    const word = this.open();
    const from = this.at;
    if (next === '(') {
      const alone = word.text === '';
      word.literal = false;
      if (posix && s[this.at + 2] === '(') {
        this.at++;
        this.skipArithmetic();
      } else {
        this.at += 2;
        this.command.inner.push(this.nested());
        if (alone) word.substitution = s.slice(from + 2, this.at - 1).trim();
      }
      word.text += s.slice(from, this.at);
      this.substitutionEnd = word.text.length;
    } else if (posix && !inQuotes && next === "'") {
      this.at += 2;
      word.quoted = true;
      while (this.at < s.length && s[this.at] !== "'") {
        if (s[this.at] === '\\') this.at++;
        word.text += s[this.at] ?? '';
        this.at++;
      }
      this.at++;
    } else if (posix && !inQuotes && next === '"') {
      this.at++;
    } else if (next === '{') {
      word.literal = false;
      this.at++;
      word.text += '$';
      this.copyBraces();
    } else {
      // A name, or a special one such as `$?`. Any other `$` is only a character.
      if (NAME_START.test(next) || /[\d?!$@*#^]/.test(next)) word.literal = false;
      word.text += '$';
      this.at++;
    }
  }

  private backticks(): void {
    const { s } = this;
    let end = this.at + 1;
    while (end < s.length && s[end] !== '`') end += s[end] === '\\' ? 2 : 1;
    const source = s.slice(this.at + 1, end).replace(/\\([`$\\])/g, '$1');
    const word = this.open();
    if (word.text === '') word.substitution = source.trim();
    word.literal = false;
    word.text += s.slice(this.at, end + 1);
    this.substitutionEnd = word.text.length;
    this.command.inner.push(new Reader(source, this.shell, this.depth + 1).list(false));
    this.at = end + 1;
  }

  /** cmd's `%NAME%`, `%1` and `%i`. */
  private percent(): void {
    const word = this.open();
    if (/^%([^%\s"]+%|[~\w%*])/.test(this.s.slice(this.at, this.at + 200))) word.literal = false;
    word.text += '%';
    this.at++;
  }

  /** `{ ... }` inside a word (`stash@{0}`, `${name}`), as it is written. */
  private copyBraces(): void {
    const word = this.open();
    let open = 0;
    while (this.at < this.s.length) {
      const c = this.s[this.at++] ?? '';
      word.text += c;
      if (c === '{') open++;
      else if (c === '}' && --open === 0) return;
    }
  }
}

function emptyCommand(): ShellCommand {
  return { words: [], inner: [], heredocs: [], before: ';', after: ';' };
}
