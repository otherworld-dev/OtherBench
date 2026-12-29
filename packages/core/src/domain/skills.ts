/**
 * Skills (docs/superpowers spec 2026-12-26-switchable-engines-design, 6.3): one library for every AI, in the open
 * Agent Skills form, a folder with a `SKILL.md`. Pure (no Node imports): the server reads the files.
 */
import { cardLine } from './card-text.js';

export interface Skill {
  name: string;
  /** One clean line of at most `MAX_SKILL_DESCRIPTION` characters. */
  description: string;
  license: string | null;
  level: 'machine' | 'project';
  folder: string;
  /** Over the path and bytes of every file in the folder, so the same skill has the same hash wherever it is. */
  hash: string;
}

export interface SkillList {
  /** Project first, then machine, each by name; without shadowed names, and without a project's own until allowed. */
  skills: Skill[];
  /**
   * The project's skills waiting to be allowed, or null. `hash` is of everything in `folder`: allowing exactly that
   * hash allows what was listed here, not what is there by the time of the click.
   */
  notAllowed: { folder: string; names: string[]; hash: string } | null;
  problems: { folder: string; problem: string }[];
}

export interface SkillLibrary {
  list(workspaceRoot: string | null): Promise<SkillList>;
  /** One of the skills `list` would give, with its instructions; a plugin's name in front is dropped ('superpowers:x' finds 'x'). */
  find(workspaceRoot: string | null, name: string): Promise<{ skill: Skill; body: string } | null>;
}

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The most the Agent Skills form allows. */
export const MAX_SKILL_DESCRIPTION = 1024;
const MAX_LICENSE = 200;

/**
 * A `SKILL.md`: its header's name, description and licence, and the instructions after it (line ends as `\n`).
 * Reads the part of YAML such headers use: plain, quoted, folded and literal text, over several lines too. It is
 * kinder than YAML to a plain description with `: ` or ` #` in it, which many skills have: it is kept whole.
 */
export function parseSkill(text: string): { name: string; description: string; license: string | null; body: string } | { problem: string } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const end = lines[0]?.trimEnd() === '---' ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---') : -1;
  if (end === -1) return { problem: 'SKILL.md has no header between two "---" lines.' };
  const header = headerValues(lines.slice(1, end));
  const name = header.get('name') ?? '';
  if (name === '') return { problem: 'SKILL.md has no name in its header.' };
  if (!SKILL_NAME.test(name)) return { problem: `The name ${JSON.stringify(cardLine(name, 64))} in SKILL.md is not allowed: use lower case letters, digits and hyphens, 64 at most.` };
  const description = cardLine(header.get('description'), MAX_SKILL_DESCRIPTION);
  if (description === '') return { problem: 'SKILL.md has no description in its header.' };
  return { name, description, license: cardLine(header.get('license'), MAX_LICENSE) || null, body: lines.slice(end + 1).join('\n') };
}

/** The keys whose plain value ends at a comment, as YAML has it. A plain description keeps its ` #`. */
const ENDS_AT_COMMENT = new Set(['name', 'license']);

/** The header's own keys (not indented ones), the first of each, with their values on one line. */
function headerValues(lines: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const found = /^(["']?)([A-Za-z][\w-]*)\1[ \t]*:(?=[ \t]|$)/.exec(line);
    if (found === null) continue;
    const key = found[2]!;
    const first = line.slice(found[0].length).trim();
    const rest: string[] = [];
    while (i + 1 < lines.length && /^(?:[ \t]|$)/.test(lines[i + 1]!)) rest.push(lines[++i]!.trim());
    if (values.has(key)) continue;
    const isBlock = /^[>|][-+\d]{0,2}(?:\s+#.*)?$/.test(first);
    values.set(key, isBlock ? onOneLine(rest) : valueOf([first, ...rest], ENDS_AT_COMMENT.has(key)));
  }
  return values;
}

const onOneLine = (parts: string[]): string => parts.filter((part) => part !== '').join(' ');
const isComment = (part: string): boolean => part.startsWith('#');

/** A plain or quoted value from its lines, without the comments around it. */
function valueOf(parts: string[], endsAtComment: boolean): string {
  const start = parts.findIndex((part) => part !== '' && !isComment(part));
  if (start === -1) return '';
  const quoted = unquoted(onOneLine(parts.slice(start)));
  if (quoted !== null) return quoted;
  const plain = parts.slice(start).filter((part) => !isComment(part));
  return onOneLine(endsAtComment ? plain.map((part) => part.slice(0, /\s#/.exec(part)?.index).trimEnd()) : plain);
}

/** `text` without the quotes around it and a comment after them, or null when it isn't quoted as a whole. */
function unquoted(text: string): string | null {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return null;
  let end = 1;
  for (; end < text.length; end++) {
    if (quote === '"' && text[end] === '\\') end++;
    else if (quote === "'" && text[end] === "'" && text[end + 1] === "'") end++;
    else if (text[end] === quote) break;
  }
  const after = text.slice(end + 1).trim();
  if (end >= text.length || (after !== '' && !isComment(after))) return null;
  const inside = text.slice(1, end);
  if (quote === "'") return inside.replaceAll("''", "'");
  return inside.replace(/\\(?:U([0-9a-fA-F]{8})|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(.))/gs, (_, U: string | undefined, u: string | undefined, x: string | undefined, c: string) => {
    const hex = U ?? u ?? x;
    if (hex === undefined) return 'nrt'.includes(c) ? ' ' : c;
    const code = parseInt(hex, 16);
    return code > 0x10ffff ? '\ufffd' : String.fromCodePoint(code);
  });
}
