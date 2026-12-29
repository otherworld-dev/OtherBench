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
  /** The word is one command substitution with only plain text after it: what is in it, and that text. */
  prefix?: { substitution: string; rest: string };
}

export interface ShellCommand {
  words: ShellWord[];
  /** A `( ... )` group in place of words. */
  group?: ShellCommand[];
  /** What its substitutions and parentheses run, before it does. */
  inner: ShellCommand[][];
  /** Heredoc bodies and here-strings it reads as its input. */
  heredocs: string[];
  /** This is where the body of a function of that name starts (POSIX): it runs when the function is called, not here. */
  defines?: string;
  before: Separator;
  after: Separator;
}

const MAX_DEPTH = 40;
const NAME_START = /[A-Za-z_]/;
/** Text that is only itself after a substitution: nothing a shell or Windows reads in its own way. */
const PLAIN_REST = /^[\p{L}\p{N}_./@+=, -]+$/u;
const PLAIN_REST_WINDOWS = /^[\p{L}\p{N}_./\\@+=, -]+$/u;
/** What may stand before a function's name in a POSIX line. */
const BEFORE_NAME = /^(function|if|then|elif|else|do|while|until|!|\{)$/;
/** What a PowerShell block follows as a statement of its own, so that a `cd` in it lasts. */
const BEFORE_BLOCK = /^(function|filter|if|elseif|else|while|for|foreach|foreach-object|where-object|switch|do|until|try|catch|finally|trap|begin|process|end|[%?.])($|\()/i;
/** The quotes PowerShell takes for its own, typographic ones included. */
const PS_SINGLE = "'\u2018\u2019\u201a\u201b";
const PS_DOUBLE = '"\u201c\u201d\u201e';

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
  /** How long the open word was when its `substitution` ended: any longer, and it is more than that. */
  private substitutionEnd = 0;
  /** What follows that `substitution` is the same word: in PowerShell only inside quotes. */
  private restJoins = true;
  /** The next word is a redirection's target, not an argument. */
  private target = false;
  /** That target is a here-string's text (`<<<`). */
  private hereText = false;
  /** This list ends at a `)`. */
  private closes = false;
  /** This list is a PowerShell block's: it ends at the `}` that closes it. */
  private block = false;
  private braces = 0;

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
    this.closes = closes;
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
      } else if (this.isQuote(c, '"')) {
        this.open().quoted = true;
        this.at++;
        this.doubleQuoted(true);
      } else if (shell !== 'cmd' && this.isQuote(c, "'")) {
        this.singleQuoted();
      } else if (c === '#' && shell !== 'cmd' && this.word === null) {
        const end = s.indexOf('\n', this.at);
        this.at = end === -1 ? s.length : end;
      } else if (shell === 'powershell' && c === '<' && next === '#') {
        const end = s.indexOf('#>', this.at + 2);
        this.at = end === -1 ? s.length : end + 2;
      } else if (shell === 'powershell' && c === '@' && this.hereString()) {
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
        const { word } = this;
        const first = this.command.words[0] ?? word;
        // `if ($x){`, `function f{`: a new statement, as with a space before it.
        if (c === '{' && word !== null && (first?.quoted === true || !BEFORE_BLOCK.test(first?.text ?? ''))) this.gluedBraces(word);
        else {
          this.endCommand(';');
          this.at++;
          if (this.block && (this.braces += c === '{' ? 1 : -1) < 0) return this.commands;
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

  /** `c` opens or closes a quote of this kind in this shell. */
  private isQuote(c: string, kind: '"' | "'"): boolean {
    return c === kind || (this.shell === 'powershell' && c !== '' && (kind === '"' ? PS_DOUBLE : PS_SINGLE).includes(c));
  }

  private endWord(): void {
    const { word, command } = this;
    if (word === null) return;
    if (word.substitution !== undefined && word.text.length !== this.substitutionEnd) {
      const rest = word.text.slice(this.substitutionEnd);
      if (this.restJoins && (this.shell === 'posix' ? PLAIN_REST : PLAIN_REST_WINDOWS).test(rest)) word.prefix = { substitution: word.substitution, rest };
      delete word.substitution;
    }
    if (!this.target) {
      command.words.push(word);
      // `function f {`
      const [keyword, name] = command.words.slice(-3);
      if (this.shell === 'posix' && word.text === '{' && !word.quoted && command.words.length > 2 && keyword?.text === 'function' && name && canName(name, command.words.slice(0, -2))) this.startFunction(name.text, [word]);
    } else if (this.hereText) command.heredocs.push(word.text);
    this.target = false;
    this.hereText = false;
    this.word = null;
  }

  private startFunction(name: string, words: ShellWord[]): void {
    this.command.defines = name;
    this.command.words = words;
  }

  /** `name()`: what follows is the function's body. False when these parentheses are something else. */
  private functionName(): boolean {
    const { command, word } = this;
    const empty = /\([ \t]*\)/y;
    empty.lastIndex = this.at;
    const name = word ?? command.words[command.words.length - 1];
    if (this.shell !== 'posix' || name === undefined || !empty.test(this.s) || !canName(name, word === null ? command.words.slice(0, -1) : command.words)) return false;
    this.word = null;
    this.startFunction(name.text, []);
    this.at = empty.lastIndex;
    return true;
  }

  private endCommand(separator: Separator): void {
    this.endWord();
    this.target = false;
    this.hereText = false;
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
    if (!atStart && this.functionName()) return;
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
    this.substituted(word, word.text === '' ? this.s.slice(from + 1, this.at - 1) : null, this.s.slice(from, this.at), false);
  }

  /** Adds a substitution to the word as it is written: `source` is what is in it when the word starts with it, else null. */
  private substituted(word: ShellWord, source: string | null, written: string, restJoins: boolean): void {
    word.literal = false;
    word.text += written;
    if (source === null) return;
    word.substitution = source.trim();
    this.substitutionEnd = word.text.length;
    this.restJoins = restJoins;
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
    this.hereText = posix && this.s.startsWith('<<<', this.at);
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
        const from = this.at;
        const end = this.s.indexOf('\n', from);
        const line = this.s.slice(from, end === -1 ? undefined : end).replace(/\r$/, '');
        const text = doc.stripTabs ? line.replace(/^\t+/, '') : line;
        this.at = end === -1 ? this.s.length : end + 1;
        if (text === doc.end) break;
        // `EOF)`: inside `$(...)` bash ends the text there too, and reads on from the `)`.
        if (this.closes && doc.end !== '' && text.startsWith(doc.end) && text.includes(')', doc.end.length)) {
          this.at = from + line.length - text.length + doc.end.length;
          break;
        }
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
  private hereString(): boolean {
    const start = new RegExp(`@([${PS_SINGLE}${PS_DOUBLE}])[ \\t]*\\r?\\n`, 'y');
    start.lastIndex = this.at;
    const quote = start.exec(this.s)?.[1];
    if (quote === undefined) return false;
    const expands = PS_DOUBLE.includes(quote);
    const from = start.lastIndex;
    const close = new RegExp(`\\n[${expands ? PS_DOUBLE : PS_SINGLE}]@`, 'g');
    close.lastIndex = from - 1;
    const end = close.exec(this.s)?.index ?? -1;
    const body = this.s.slice(from, end === -1 ? undefined : Math.max(from, end));
    const word = this.open();
    word.quoted = true;
    word.text += body;
    if (expands) {
      if (body.includes('$')) word.literal = false;
      this.command.inner.push(...this.substitutionsIn(body));
    }
    this.at = end === -1 ? this.s.length : end + 3;
    return true;
  }

  private singleQuoted(): void {
    const word = this.open();
    const close = this.shell === 'powershell' ? new RegExp(`[${PS_SINGLE}]`, 'g') : /'/g;
    word.quoted = true;
    this.at++;
    while (this.at < this.s.length) {
      close.lastIndex = this.at;
      const end = close.exec(this.s)?.index ?? -1;
      word.text += this.s.slice(this.at, end === -1 ? undefined : end);
      this.at = end === -1 ? this.s.length : end + 1;
      // PowerShell writes a quote inside one as two.
      const next = this.s[this.at] ?? '';
      if (this.shell !== 'powershell' || !this.isQuote(next, "'")) return;
      word.text += next;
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
      if (shell === 'powershell' && this.isQuote(c, '"') && this.isQuote(next, '"')) {
        word.text += next;
        this.at += 2;
      } else if (ends && this.isQuote(c, '"')) {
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
      const isFirst = word.text === '';
      if (posix && s[this.at + 2] === '(') {
        this.at++;
        this.skipArithmetic();
        this.substituted(word, null, s.slice(from, this.at), true);
      } else {
        this.at += 2;
        this.command.inner.push(this.nested());
        this.substituted(word, isFirst ? s.slice(from + 2, this.at - 1) : null, s.slice(from, this.at), posix || inQuotes);
      }
    } else if (posix && !inQuotes && next === "'") {
      const body = /(?:[^'\\]|\\[^])*/y;
      body.lastIndex = this.at + 2;
      word.quoted = true;
      word.text += unescapeAnsi(body.exec(s)?.[0] ?? '');
      this.at = body.lastIndex + 1;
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
    this.substituted(word, word.text === '' ? source : null, s.slice(this.at, end + 1), true);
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

  /** PowerShell's `{` right after a word: a hashtable or ref (`@{`) and a member (`$x.{`) are the word's own text, anything else also a block that may run (`-Process{`). */
  private gluedBraces(word: ShellWord): void {
    const isText = /(@|\.|::)$/.test(word.text);
    const from = this.at++;
    const inner = new Reader(this.s, this.shell, this.depth + 1);
    inner.at = this.at;
    inner.block = true;
    const list = inner.list(false);
    if (!isText) this.command.inner.push(list);
    this.at = inner.at;
    word.text += this.s.slice(from, this.at);
  }

  /** The `{ ... }` of a `${name}`, as it is written. */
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

/** Whether `name`, after those words, can be a function's: a plain word where a command starts. */
function canName(name: ShellWord, before: readonly ShellWord[]): boolean {
  return before.length < 20 && !name.quoted && !name.text.includes('=') && before.every((w) => !w.quoted && BEFORE_NAME.test(w.text));
}

function emptyCommand(): ShellCommand {
  return { words: [], inner: [], heredocs: [], before: ';', after: ';' };
}

const ANSI_ESCAPES: Readonly<Record<string, string>> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };

/** The text of bash's `$'...'`. An escape it doesn't have stays as written. */
function unescapeAnsi(text: string): string {
  return text.replace(/\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|([^]))/g, (all: string, hex?: string, u?: string, U?: string, octal?: string, c = '') => {
    const digits = hex ?? u ?? U;
    if (digits !== undefined || octal !== undefined) {
      const code = digits !== undefined ? parseInt(digits, 16) : parseInt(octal ?? '', 8) & 0xff;
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return ANSI_ESCAPES[c] ?? (/[\\'"?]/.test(c) ? c : all);
  });
}
