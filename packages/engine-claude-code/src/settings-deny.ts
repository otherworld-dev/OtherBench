import { readFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { relativeSegments } from '@otherbench/core/domain/workspace.js';

/** The tools whose rules name a path. */
const PATH_RULE = /^(Read|Edit|Write|MultiEdit|NotebookEdit|NotebookRead|Glob|Grep)\(\/(?!\/)(.*)\)$/s;

/**
 * The permission rules of the user's and the folder's Claude Code settings that refuse a call or ask about it first, for a
 * process that loads none of those files (an app's incognito chat, docs/features/incognito-chat.md). A missing file has
 * none. One that can't be read, or that turns on Claude Code's sandbox, throws, naming the file: what it holds the chat to
 * would otherwise be dropped unsaid.
 */
export function settingsRules({ configDir, workspaceRoot }: { configDir: string; workspaceRoot: string }): { deny: string[]; ask: string[] } {
  const found = [
    { file: join(configDir, 'settings.json'), anchor: configDir },
    { file: join(workspaceRoot, '.claude', 'settings.json'), anchor: workspaceRoot },
    { file: join(workspaceRoot, '.claude', 'settings.local.json'), anchor: workspaceRoot },
  ].map(({ file, anchor }) => {
    const settings = settingsIn(file);
    const permissions = field(settings, 'permissions', file);
    const enabled = field(field(settings, 'sandbox', file), 'enabled', file);
    if (enabled !== undefined && enabled !== false) throw new Error(`${file} turns on Claude Code's sandbox, which an incognito chat can't use yet, so it won't run without it. Turn the sandbox off there, or use an ordinary chat.`);
    const rules = (kind: string) => rulesIn(field(permissions, kind, file), file).map((rule) => anchored(rule, anchor));
    return { deny: rules('deny'), ask: rules('ask') };
  });
  return { deny: [...new Set(found.flatMap((one) => one.deny))], ask: [...new Set(found.flatMap((one) => one.ask))] };
}

/** What a settings file holds; undefined when it isn't there. */
function settingsIn(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw unreadable(file);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw unreadable(file);
  }
}

function rulesIn(rules: unknown, file: string): string[] {
  if (rules === undefined) return [];
  if (!Array.isArray(rules) || !rules.every((rule) => typeof rule === 'string')) throw unreadable(file);
  return rules;
}

/** A field of a settings object, undefined when it or the object isn't there. */
function field(value: unknown, name: string, file: string): unknown {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unreadable(file);
  return (value as Record<string, unknown>)[name];
}

const unreadable = (file: string): Error => new Error(`OtherBench couldn't read the permission rules in ${file}, so it won't run an incognito chat without them. Check that the file is valid JSON.`);

/** A path rule with one slash in front starts from the folder of the settings it is in, which a process given it another way can't know. */
function anchored(rule: string, folder: string): string {
  const found = PATH_RULE.exec(rule);
  return found ? `${found[1]}(${rulePath(folder)}/${found[2]})` : rule;
}

/** A folder as an absolute path in a rule: `//c/Users/x`, with what a pattern would read as its own escaped. */
function rulePath(folder: string): string {
  const { root } = parse(folder);
  const path = `${root.replace(/^(\w):/, (_, drive: string) => `/${drive.toLowerCase()}`)}${folder.slice(root.length)}`.replaceAll('\\', '/').replace(/\/$/, '');
  return `/${path}`.replace(/^\/{2,}/, '//').replace(/[*?!#()[\]{}]/g, '\\$&');
}

/**
 * Rules that keep folders of notes inside the chat's folder out of Claude Code's own searches, by name wherever they are.
 * One outside it needs none: the gate lets no search start there.
 */
export function closedNotesRules(closed: readonly string[], workspaceRoot: string): string[] {
  return closed.flatMap((folder) => {
    const names = relativeSegments(workspaceRoot, folder);
    if (names === null || names.length === 0) return [];
    const path = `**/${names.map((name) => name.replace(/[\\*?!#()[\]{}]/g, '\\$&')).join('/')}/**`;
    return [`Read(${path})`, `Edit(${path})`];
  });
}
