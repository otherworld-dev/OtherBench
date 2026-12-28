import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { hasShortNameSegment, isSecretAgentPath } from '@otherbench/core/domain/agent-tools.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { collectRules, projectRulesPrompt, RULES_CHAR_LIMIT } from '@otherbench/core/domain/project-rules.js';
import type { ProjectFiles } from '@otherbench/core/domain/turn-types.js';

/** The most read of any one file. Past it is past the character limit too, so the cut is said. */
const MAX_FILE_BYTES = 1024 * 1024;
/** How many left-out files a notice names. */
const NAMED = 5;

/**
 * A project's rules for an engine that doesn't read them itself, from the
 * chat's folder as it is now (TurnRunnerOptions.projectFiles). Null when there
 * are none and nothing was left out.
 *
 * `userRules` adds the user's global `CLAUDE.md` from the Claude config folder.
 * Its imports aren't followed: they belong to that folder, which holds the
 * login, and must never read from the project's.
 */
export function loadProjectFiles(i: { workspaceRoot: string; configDir: string; userRules: boolean; leaveOutAgentsMd: boolean }): ProjectFiles | null {
  const refused = new Set<string>();
  const reader = (root: string, shownAs: string) => (path: string): string | null => {
    const r = readRuleFile(root, path);
    if (r === 'refused') refused.add(`${shownAs}${path}`);
    return r === 'absent' || r === 'refused' ? null : r.text;
  };
  const rules = collectRules({
    read: reader(i.workspaceRoot, ''),
    globalRules: i.userRules ? reader(i.configDir, '~/.claude/')('CLAUDE.md') : null,
    leaveOutAgentsMd: i.leaveOutAgentsMd,
  });
  const leftOut = [...refused, ...rules.skipped];
  const notices = [
    ...(rules.cut ? [`The project rules were cut at ${RULES_CHAR_LIMIT.toLocaleString('en-GB')} characters.`] : []),
    ...(leftOut.length > 0 ? [`Left out of the project rules: ${leftOut.slice(0, NAMED).join(', ')}${leftOut.length > NAMED ? ` and ${leftOut.length - NAMED} more` : ''}.`] : []),
  ];
  if (rules.text === '' && notices.length === 0) return null;
  return { prompt: rules.text === '' ? '' : projectRulesPrompt(rules.text), notice: notices.length > 0 ? notices.join(' ') : null };
}

/**
 * A rules file's text; 'absent' when nothing (or a folder) is there; 'refused'
 * when something is, but it is a secret, leads out of `root`, is a second name
 * for a file (a hard link, see core paths.ts), isn't text or can't be read.
 */
function readRuleFile(root: string, path: string): { text: string } | 'absent' | 'refused' {
  try {
    lstatSync(join(root, path));
  } catch {
    return 'absent';
  }
  let fd: number | null = null;
  try {
    const resolved = containPath(root, path);
    // Judged on the name as written and on what it leads to.
    const inRoot = relative(containPath(root, '.'), resolved);
    if (isSecretAgentPath(path) || isSecretAgentPath(resolved) || isSecretAgentPath(inRoot) || hasShortNameSegment(path) || hasShortNameSegment(inRoot)) return 'refused';
    const before = statSync(resolved, { bigint: true });
    if (before.isDirectory()) return 'absent';
    // Not a pipe or a device, which could hold the server up.
    if (!before.isFile()) return 'refused';
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    // The file opened is the one that was checked, and the path still leads to it.
    if (opened.nlink > 1n || opened.dev !== before.dev || opened.ino !== before.ino || containPath(root, path) !== resolved) return 'refused';
    const bytes = Buffer.alloc(Math.min(Number(opened.size), MAX_FILE_BYTES));
    let length = 0;
    for (let n = -1; length < bytes.length && n !== 0; length += n) n = readSync(fd, bytes, length, bytes.length - length, length);
    const read = bytes.subarray(0, length);
    if (read.includes(0)) return 'refused';
    // Fatal: bytes that aren't UTF-8 throw. A file read in part may end in the middle of a character.
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(read, { stream: opened.size > BigInt(length) }) };
  } catch {
    return 'refused';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
