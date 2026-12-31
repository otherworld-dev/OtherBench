/** Each is looked for in the whole command, so with more of them than this they are all judged. */
const MAX_TEXTS = 50;

/** A here-string, or whatever else could hold a quote that isn't one: text in quotes, an escaped character, a comment. */
const PIECES = /(@'[ \t]*\r?\n[^]*?\n'@|@"[ \t]*\r?\n[^]*?\n"@)|'[^']*'|"(?:[^"`]|`[^])*"|`[^]|(?<![^\s;(){}|])#[^\n]*/g;
/** What makes it unclear where text begins and ends, in one shell or another: a comment not seen as one, `${name}`, a
 * heredoc, quotes that only PowerShell takes for quotes, an escaped quote, `@` or `>`, a `>&` that isn't a plain `2>&1`,
 * and a line that ends in `=`, `+`, `\` or `^`, which only some shells carry on. */
const UNCLEAR = /#|\$\{|<<|>&|[\u2018-\u201f]|[`\\^][>@'"\u0001\u0002]|[=+\\^][ \t\r]*\n/;
/** Where a statement ends. One goes on after some characters at a line's end, and with a `|` at the next one's start. */
const STATEMENT_END = /(?<![`,|(] ?)\n(?!\|)|[;{}&]/;

/**
 * A command without the here-strings (`@'…'@`) that it only writes to a file: code is full of `'../x'`. One that a
 * program could run as a script stays, as does any that can't be told.
 */
export function withoutWrittenText(command: string): string {
  if (/[\u0001\u0002]/.test(command) || (command.match(/@['"]/g)?.length ?? 0) > MAX_TEXTS) return command;
  const texts: string[] = [];
  const others: string[] = [];
  const marked = command
    .replace(PIECES, (all, text?: string) => {
      if (all.startsWith('`')) return all;
      return text !== undefined ? `\u0001${texts.push(text) - 1}\u0001` : `\u0002${others.push(all) - 1}\u0002`;
    })
    // After a character that a line can go on from it stays, and makes the command unclear: without it the next line would seem to be part of this one.
    .replace(/(?=[1-6*]?>&[12])(?<=\s)(?<![`\\^,=+|(]\s+)[1-6*]?>&[12](?=[\s;|)}]|$)/g, ' ');
  // With a `$` in it the text is put together as it runs.
  if (texts.length === 0 || texts.some((text) => /^@"[^]*\$/.test(text) || runsInBash(text))) return command;
  if (UNCLEAR.test(marked) || others.some((one) => /[\u2018-\u201f]|\\["']$/.test(one))) return command;
  const statements = marked.replace(/[ \t\r]+/g, ' ').replace(/\n[ \n]*/g, '\n').split(STATEMENT_END);
  const restore = (part: string, textOf: (i: number) => string): string => part.replace(/([\u0001\u0002])(\d+)\1/g, (_, mark: string, i: string) => (mark === '\u0001' ? textOf(Number(i)) : (others[Number(i)] ?? '')));

  const isWritten = (i: number): boolean => {
    const mark = `\u0001${i}\u0001`;
    const own = statements.find((one) => one.includes(mark)) ?? '';
    if (writes(own, mark)) return true;
    // `$text = @'…'@`: then each statement that names it has to write it.
    const name = new RegExp(`^\\s*\\$(\\w+) ?= ?${mark}\\s*$`).exec(own)?.[1];
    if (name === undefined) return false;
    const mention = new RegExp(`[$:@{]${name}\\b|\\b(?:gv|get-variable)\\b`, 'gi');
    const uses = statements.filter((one) => one !== own).map((one) => ({ one, times: restore(one, (n) => texts[n] ?? '').match(mention)?.length ?? 0 })).filter(({ times }) => times > 0);
    return uses.length > 0 && uses.every(({ one, times }) => times === 1 && writes(one, `\\$${name}(?![\\w.:])`));
  };
  const written = new Set([...texts.keys()].filter(isWritten));
  return restore(marked, (i) => (written.has(i) ? ' x ' : (texts[i] ?? '')));
}

/** Whether a quote in a here-string could end it for bash, which then runs what follows: `'@…'; rm x; '…'@`. */
function runsInBash(text: string): boolean {
  const unquoted = text.slice(1, -1).replace(/'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^]/g, (all) => (/^"[^]*[$`]/.test(all) ? '$' : 'x'));
  return /[;&|<>$`'"\n]|(?<!\S)#/.test(unquoted);
}

const WRITER = '(?:set-content|add-content|out-file)\\b';
const WRITE_ALL = '\\[(?:System\\.)?IO\\.File\\]::(?:Write|Append)AllText\\(';

/** Whether a statement does nothing with `text` but write it: as the writer's own argument, or piped straight to it, and nothing after. */
function writes(statement: string, text: string): boolean {
  // `-PassThru` hands it on. PowerShell takes longer dashes too.
  if (/(?<!\w)[-\u2013-\u2015]pas/i.test(statement)) return false;
  const asArgument = new RegExp(`^\\s*(?:${WRITER}|${WRITE_ALL})(?:[^|()\`@]|\\([^|()\`@]*\\))*${text}[^|\`@]*$`, 'i');
  const piped = new RegExp(`^\\s*${text}\\s*\\|\\s*${WRITER}[^|\`@]*$`, 'i');
  return asArgument.test(statement) || piped.test(statement);
}
