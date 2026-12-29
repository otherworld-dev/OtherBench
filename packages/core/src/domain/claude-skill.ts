/**
 * What Claude Code is given of a skill (docs/features/skills-and-commands.md). Its `SKILL.md` header can hold more than
 * a name and a description: `hooks` are commands Claude Code runs by itself, with no approval, and `allowed-tools`
 * approves tools. So a copy's header is written afresh from the few values OtherBench read, and nothing of the old one
 * is passed on, however it is spelled. Pure (no Node imports).
 */
import { pathSegments } from './agent-tools.js';
import { cardLine } from './card-text.js';
import { headerEnd, headerEntries, MAX_SKILL_DESCRIPTION, readHeader, SKILL_NAME, valueOf, type HeaderEntry } from './skills.js';

const MAX_VALUE = 200;
/** How much of a line that has no key of its own is named. */
const MAX_NAMED = 40;
const FLAGS: ReadonlySet<string> = new Set(['disable-model-invocation', 'user-invocable']);

/** Whether a path in a skill's folder is a `SKILL.md`, in any folder and letter case. */
export const isSkillFile = (path: string): boolean => pathSegments(path).at(-1) === 'skill.md';

/**
 * Whether a file of a skill is never copied for Claude Code, by its path in the skill's folder: what makes Claude Code
 * take a skill's folder for a plugin, with hooks and programs of its own to start, and an AI's settings.
 */
export function isNotForClaude(path: string): boolean {
  const segments = pathSegments(path);
  if (segments.some((s) => s.startsWith('.claude') || s === '.codex' || s === '.agents' || s === '.mcp.json' || s === '.lsp.json')) return true;
  return ['plugin.json', 'hooks/hooks.json', 'monitors/monitors.json'].includes(segments.join('/'));
}

/**
 * A `SKILL.md` as Claude Code gets it: a new header with the name, the description, the licence and the hint and
 * switches that are plain single values, each quoted, then the body as it was. `leftOut` names the header's other lines.
 * A file with no header is given back as it is.
 */
export function claudeSkillText(text: string): { text: string; leftOut: string[] } {
  // Every second one is a line end, so the body keeps its own.
  const pieces = text.replace(/^\uFEFF/, '').split(/(\r\n|\n|\r)/);
  const lines = pieces.filter((_, i) => i % 2 === 0);
  if (lines[0]!.trimEnd() !== '---') return { text, leftOut: [] };
  const end = headerEnd(lines);
  // Claude Code also ends a header at a `---` within a line. With an empty one in front, that is what it finds.
  if (end === -1) return { text: `---\n---\n${text.replace(/^\uFEFF/, '')}`, leftOut: ["a header that isn't closed"] };
  const values = readHeader(text)!.values;
  const header: string[] = [];
  const leftOut: string[] = [];
  const seen = new Set<string>();
  for (const entry of headerEntries(lines.slice(1, end))) {
    const { key, line } = entry;
    if (key === null) {
      // An indented line can be the first of a header; those below it are only blank or part of it.
      const named = [line, ...entry.rest].map((one) => one.trim()).find((one) => one !== '' && !one.startsWith('#'));
      if (named !== undefined) leftOut.push(cardLine(named, MAX_NAMED));
      continue;
    }
    const value = seen.has(key) ? null : valueFor(key, entry, values.get(key) ?? '');
    seen.add(key);
    if (value === null) leftOut.push(key);
    else if (value !== '') header.push(`${key}: ${value}`);
  }
  return { text: `---\n${header.map((line) => `${line}\n`).join('')}---\n${pieces.slice(2 * (end + 1)).join('')}`, leftOut: [...new Set(leftOut)] };
}

/** A value as it is written in the new header; '' when it is empty, null when this line isn't passed on. */
function valueFor(key: string, entry: HeaderEntry, value: string): string | null {
  const quotedOr = (clean: string): string => (clean === '' ? '' : quoted(clean));
  if (key === 'name') return SKILL_NAME.test(value) ? quoted(value) : null;
  if (key === 'description') return quotedOr(cardLine(value, MAX_SKILL_DESCRIPTION));
  if (key === 'license') return quotedOr(cardLine(value, MAX_VALUE));
  if (key !== 'argument-hint' && !FLAGS.has(key)) return null;
  const single = singleValue(entry);
  if (single === null) return null;
  if (key === 'argument-hint') return quotedOr(cardLine(single, MAX_VALUE));
  return single === '' ? '' : /^(?:true|false)$/i.test(single) ? single.toLowerCase() : null;
}

/** The value of an entry that is one plain or quoted value on the key's own line, or null. A hint such as `[file]` is one. */
function singleValue({ first, rest }: HeaderEntry): string | null {
  if (rest.some((line) => line !== '' && !line.startsWith('#'))) return null;
  if (/^[&*!{}|>%@`?,\]]/.test(first)) return null;
  const value = valueOf([first], true);
  // A quote that opens and isn't closed as it should be is still in front of it: others read that otherwise.
  return /^["']/.test(first) && value !== '' && first.startsWith(value) ? null : value;
}

/** A YAML double-quoted text on one line. Three hyphens would end the header for Claude Code even in quotes. */
const quoted = (text: string): string =>
  JSON.stringify(text)
    .replace(/[\ufffe\uffff]|[\ud800-\udfff]/gu, (c) => `\\u${c.charCodeAt(0).toString(16)}`)
    .replace(/-{3,}/g, (run) => '\\x2d'.repeat(run.length));
