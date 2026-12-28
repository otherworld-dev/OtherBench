import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { hasShortNameSegment, isSecretAgentPath } from '@otherbench/core/domain/agent-tools.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { collectRules, projectRulesPrompt, RULES_CHAR_LIMIT } from '@otherbench/core/domain/project-rules.js';
import type { ProjectFiles } from '@otherbench/core/domain/turn-types.js';

/** The most read of any one file. The rest is left out, and the cut is said. */
const MAX_FILE_BYTES = 1024 * 1024;
/** The most read in one load, files read and then refused included. Every file after the first that doesn't fit is left out. */
const MAX_LOAD_BYTES = 8 * 1024 * 1024;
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
  const budget = { left: MAX_LOAD_BYTES };
  let partRead = false;
  const reader = (root: string, shownAs: string) => (path: string, onlyCheck = false): string | null => {
    const r = readRuleFile(root, path, budget, onlyCheck);
    if (r === 'refused') refused.add(`${shownAs}${path}`);
    if (r === 'absent' || r === 'refused') return null;
    // An AGENTS.md left to the engine is only looked at, so nothing of it is missing from the prompt.
    if (r.cut && !(i.leaveOutAgentsMd && path === 'AGENTS.md')) partRead = true;
    return r.text;
  };
  const rules = collectRules({
    read: reader(i.workspaceRoot, ''),
    globalRules: i.userRules ? reader(i.configDir, '~/.claude/')('CLAUDE.md') : null,
    leaveOutAgentsMd: i.leaveOutAgentsMd,
  });
  const leftOut = [...refused, ...rules.skipped];
  const notices = [
    ...(rules.cut || partRead ? [`The project rules were cut at ${RULES_CHAR_LIMIT.toLocaleString('en-GB')} characters.`] : []),
    ...(leftOut.length > 0 ? [`Left out of the project rules: ${leftOut.slice(0, NAMED).join(', ')}${leftOut.length > NAMED ? ` and ${leftOut.length - NAMED} more` : ''}.`] : []),
  ];
  if (rules.text === '' && notices.length === 0) return null;
  return { prompt: rules.text === '' ? '' : projectRulesPrompt(rules.text), notice: notices.length > 0 ? notices.join(' ') : null };
}

/**
 * A rules file's text, and whether that is only its first `MAX_FILE_BYTES`;
 * 'absent' when nothing (or a folder) is there; 'refused' when something is,
 * but it is a secret, leads out of `root`, is a second name for a file (a hard
 * link, see core paths.ts), isn't text, can't be read or no longer fits
 * `budget`, which what is read comes out of. `onlyCheck` opens nothing and
 * gives no text.
 */
function readRuleFile(root: string, path: string, budget: { left: number }, onlyCheck: boolean): { text: string; cut: boolean } | 'absent' | 'refused' {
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
    if (onlyCheck) return { text: '', cut: false };
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    // The file opened is the one that was checked, and the path still leads to it.
    if (opened.nlink > 1n || opened.dev !== before.dev || opened.ino !== before.ino || containPath(root, path) !== resolved) return 'refused';
    const wanted = Math.min(Number(opened.size), MAX_FILE_BYTES);
    if (wanted > budget.left) {
      budget.left = 0;
      return 'refused';
    }
    budget.left -= wanted;
    const bytes = Buffer.alloc(wanted);
    let length = 0;
    for (let n = -1; length < bytes.length && n !== 0; length += n) n = readSync(fd, bytes, length, bytes.length - length, length);
    const read = bytes.subarray(0, length);
    if (read.includes(0)) return 'refused';
    // Fatal: bytes that aren't UTF-8 throw. A file read in part may end in the middle of a character.
    const cut = opened.size > BigInt(length);
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(read, { stream: cut }), cut };
  } catch {
    return 'refused';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
