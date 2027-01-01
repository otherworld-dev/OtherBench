import { readFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { relativeSegments } from '@otherbench/core/domain/workspace.js';

/** The tools whose rules name a path. */
const PATH_RULE = /^(Read|Edit|Write|MultiEdit|NotebookEdit|NotebookRead|Glob|Grep)\(\/(?!\/)(.*)\)$/s;

/**
 * The permission deny rules of the user's and the folder's Claude Code settings, for a process that loads none of those
 * files (an app's incognito chat, docs/features/incognito-chat.md): what they refuse is still refused. A missing file has
 * none. One that can't be read throws, naming the file, as the rules in it would otherwise be dropped unsaid.
 */
export function settingsDenyRules({ configDir, workspaceRoot }: { configDir: string; workspaceRoot: string }): string[] {
  const rules = [
    { file: join(configDir, 'settings.json'), anchor: configDir },
    { file: join(workspaceRoot, '.claude', 'settings.json'), anchor: workspaceRoot },
    { file: join(workspaceRoot, '.claude', 'settings.local.json'), anchor: workspaceRoot },
  ].flatMap(({ file, anchor }) => denyIn(file).map((rule) => anchored(rule, anchor)));
  return [...new Set(rules)];
}

function denyIn(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw unreadable(file);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw unreadable(file);
  }
  const permissions = field(settings, 'permissions', file);
  const deny = field(permissions, 'deny', file);
  if (deny === undefined) return [];
  if (!Array.isArray(deny) || !deny.every((rule) => typeof rule === 'string')) throw unreadable(file);
  return deny;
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
