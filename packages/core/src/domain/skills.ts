/**
 * Skills (docs/superpowers spec 2026-12-26-switchable-engines-design, 6.3): one library for every AI, in the open
 * Agent Skills form, a folder with a `SKILL.md`. Pure (no Node imports): the server reads the files.
 */
import { isSecretAgentPath, pathSegments } from './agent-tools.js';
import { cardLine } from './card-text.js';
import { SUBAGENT_TOOL_NAME } from './parts.js';
import { ASK_TOOL } from './thread-tools.js';

export interface Skill {
  name: string;
  /** One clean line of at most `MAX_SKILL_DESCRIPTION` characters. */
  description: string;
  license: string | null;
  level: 'machine' | 'project';
  folder: string;
  /** Over the path and bytes of every file in the folder, so the same skill has the same hash wherever it is. */
  hash: string;
  /** What of it Claude Code's copy goes without (`claude-skill.ts`), as the Skills page names it: absent when nothing. */
  leftOutForClaude?: string[];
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
 * Whether a path in a skill's folder may hold a secret: a `.env` or `.env.*`, a `certificates` folder, a key or
 * certificate file, or a file programs keep a login in. Such a file is never copied or imported with the skill.
 */
export function isSecretSkillPath(path: string): boolean {
  const segments = pathSegments(path);
  const last = segments.at(-1) ?? '';
  return isSecretAgentPath(path) || segments.some((s) => s === '.env' || s.startsWith('.env.') || s === 'certificates') || /\.(?:pem|key|p12|pfx|crt|cer)$/.test(last) || LOGIN_FILES.has(last);
}
/** In lower case. A public key (`id_rsa.pub`) is no secret. */
const LOGIN_FILES = new Set(['credentials.json', 'auth.json', '.npmrc', '.netrc', '.git-credentials', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);

/** The tool that loads one (tools/src/skill-tool.ts), for an engine that has no skills of its own. */
export const LOAD_SKILL = 'load_skill';
/** The most the list of skills takes of a prompt. */
export const SKILLS_PROMPT_LIMIT = 12_000;
const SKILLS_HEAD = `# Skills\nBefore a task a skill covers, load it with ${LOAD_SKILL} and follow it.\n`;
const moreLine = (n: number): string => `- ${n} more ${n === 1 ? "skill isn't" : "skills aren't"} listed here. Asked for a name that isn't there, ${LOAD_SKILL} gives the names there are.`;

/**
 * The skills a reply is offered, as a block of the system prompt of at most `limit` characters: a line each, a
 * project's own first. One that doesn't fit is left out whole and counted in the last line; `leftOut` are their
 * names. '' when none fits.
 */
export function skillsPrompt(skills: Skill[], limit: number = SKILLS_PROMPT_LIMIT): { text: string; leftOut: string[] } {
  const ordered = [...skills.filter((skill) => skill.level === 'project'), ...skills.filter((skill) => skill.level !== 'project')];
  const lines = ordered.map((skill) => `- ${skill.name}: ${skill.description}`);
  const max = Math.min(limit, SKILLS_PROMPT_LIMIT);
  if (lines.length === 0) return { text: '', leftOut: [] };
  const whole = [SKILLS_HEAD, ...lines].join('\n');
  if (whole.length <= max) return { text: whole, leftOut: [] };
  let left = max - SKILLS_HEAD.length - moreLine(lines.length).length - 1;
  const leftOut: string[] = [];
  const kept = lines.filter((line, i) => {
    if (line.length + 1 > left) {
      leftOut.push(ordered[i]!.name);
      return false;
    }
    left -= line.length + 1;
    return true;
  });
  return { text: kept.length === 0 ? '' : [SKILLS_HEAD, ...kept, moreLine(leftOut.length)].join('\n'), leftOut };
}

/**
 * Which of a reply's tools do what a skill asks for: skills say "run a command", "ask the user" and "start a helper",
 * or name another AI's tools. `offered` are the reply's tools by name; `ownShell` is for an engine that runs commands
 * with a shell of its own.
 */
export function engineSkillNote(offered: ReadonlySet<string>, ownShell = false): string {
  return [
    'The skill may name tools you know under other names.',
    ownShell ? 'To run a command, use your own shell.' : offered.has('run_command') ? 'To run a command, use run_command.' : "You can't run commands here: tell the user which ones to run.",
    offered.has(ASK_TOOL) ? `To ask the user, use ${ASK_TOOL}.` : 'To ask the user, ask in your reply.',
    offered.has(SUBAGENT_TOOL_NAME) ? `To start a helper, use ${SUBAGENT_TOOL_NAME}.` : "You can't start helpers here: work through the steps in order yourself.",
  ].join(' ');
}

/**
 * A `SKILL.md`: its header's name, description and licence, and the instructions after it (line ends as `\n`).
 * Reads the part of YAML such headers use: plain, quoted, folded and literal text, over several lines too. It is
 * kinder than YAML to a plain description with `: ` or ` #` in it, which many skills have: it is kept whole.
 */
export function parseSkill(text: string): { name: string; description: string; license: string | null; body: string } | { problem: string } {
  const found = readHeader(text);
  if (found === null) return { problem: 'SKILL.md has no header between two "---" lines.' };
  const header = found.values;
  const name = header.get('name') ?? '';
  if (name === '') return { problem: 'SKILL.md has no name in its header.' };
  if (!SKILL_NAME.test(name)) return { problem: `The name ${JSON.stringify(cardLine(name, 64))} in SKILL.md is not allowed: use lower case letters, digits and hyphens, 64 at most.` };
  const description = cardLine(header.get('description'), MAX_SKILL_DESCRIPTION);
  if (description === '') return { problem: 'SKILL.md has no description in its header.' };
  return { name, description, license: cardLine(header.get('license'), MAX_LICENSE) || null, body: found.body };
}

/** The header between two `---` lines at the start of a file, and the text after it (line ends as `\n`); null when there is none. */
export function readHeader(text: string): { values: ReadonlyMap<string, string>; body: string } | null {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const end = headerEnd(lines);
  return end === -1 ? null : { values: headerValues(lines.slice(1, end)), body: lines.slice(end + 1).join('\n') };
}

/** Which of a file's lines ends its header, or -1 when it has none. */
export const headerEnd = (lines: readonly string[]): number => (lines[0]?.trimEnd() === '---' ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---') : -1);

/** The keys whose plain value ends at a comment, as YAML has it. A plain description keeps its ` #`. */
const ENDS_AT_COMMENT = new Set(['name', 'license']);

/** One of a header's own lines with the indented ones below it. */
export interface HeaderEntry {
  /** Null for a line that isn't a key and a value as `parseSkill` reads them. */
  key: string | null;
  line: string;
  /** What follows the key on its own line, and the lines below, each without the space around it. */
  first: string;
  rest: string[];
}

/** A header's lines, divided as `parseSkill` reads them. */
export function headerEntries(lines: readonly string[]): HeaderEntry[] {
  const entries: HeaderEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const found = /^(["']?)([A-Za-z][\w-]*)\1[ \t]*:(?=[ \t]|$)/.exec(line);
    const rest: string[] = [];
    while (i + 1 < lines.length && /^(?:[ \t]|$)/.test(lines[i + 1]!)) rest.push(lines[++i]!.trim());
    entries.push({ key: found?.[2] ?? null, line, first: line.slice(found?.[0].length ?? 0).trim(), rest });
  }
  return entries;
}

/** The header's own keys (not indented ones), the first of each, with their values on one line. */
function headerValues(lines: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const { key, first, rest } of headerEntries(lines)) {
    if (key === null || values.has(key)) continue;
    const isBlock = /^[>|][-+\d]{0,2}(?:\s+#.*)?$/.test(first);
    values.set(key, isBlock ? onOneLine(rest) : valueOf([first, ...rest], ENDS_AT_COMMENT.has(key)));
  }
  return values;
}

const onOneLine = (parts: string[]): string => parts.filter((part) => part !== '').join(' ');
const isComment = (part: string): boolean => part.startsWith('#');

/** A plain or quoted value from its lines, without the comments around it. */
export function valueOf(parts: string[], endsAtComment: boolean): string {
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
