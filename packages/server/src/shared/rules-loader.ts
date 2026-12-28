import { collectRules, cutText, NOTES_INDEX_LIMIT, projectNotesPrompt, projectRulesPrompt, RULES_CHAR_LIMIT, tidyNotesIndex } from '@otherbench/core/domain/project-rules.js';
import type { ProjectFiles } from '@otherbench/core/domain/turn-types.js';
import { notesHome } from './notes-home.js';
import { readRuleFile } from './rule-file.js';

/** The most read in one load, files read and then refused included. Every file after the first that doesn't fit is left out. */
const MAX_LOAD_BYTES = 8 * 1024 * 1024;
/** How many left-out files a notice names. */
const NAMED = 5;

/**
 * A project's rules and notes for an engine that doesn't read them itself, from the
 * chat's folder as it is now (TurnRunnerOptions.projectFiles). Null when there
 * are none and nothing was left out.
 *
 * `userRules` adds the user's global `CLAUDE.md` from the Claude config folder.
 * Its imports aren't followed: they belong to that folder, which holds the
 * login, and must never read from the project's. `readsFiles` is whether the
 * profile has file reading, for what the prompt says about opening a note.
 */
export function loadProjectFiles(i: { workspaceRoot: string; configDir: string; userRules: boolean; leaveOutAgentsMd: boolean; readsFiles: boolean }): ProjectFiles | null {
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
  const notes = loadNotes(i);
  if (notes?.notice) notices.push(notes.notice);
  if (rules.text === '' && notices.length === 0 && notes === null) return null;
  return {
    prompt: [...(rules.text === '' ? [] : [projectRulesPrompt(rules.text)]), ...(notes ? [notes.prompt] : [])].join('\n\n'),
    notice: notices.length > 0 ? notices.join(' ') : null,
    ...(notes ? { notesRoot: notes.root } : {}),
  };
}

/** The project's notes folder and its index as a prompt block, or null when it has none. */
function loadNotes(i: { workspaceRoot: string; configDir: string; readsFiles: boolean }): { root: string; prompt: string; notice: string | null } | null {
  const root = notesHome(i);
  if (root === null) return null;
  const read = readRuleFile(root, 'MEMORY.md');
  if (read === 'refused') return { root, prompt: projectNotesPrompt(root, null, i.readsFiles), notice: "The notes index couldn't be read, so it was left out." };
  const text = read === 'absent' ? '' : tidyNotesIndex(read.text);
  const cut = text.length > NOTES_INDEX_LIMIT || (read !== 'absent' && read.cut);
  return {
    root,
    prompt: projectNotesPrompt(root, cutText(text, NOTES_INDEX_LIMIT), i.readsFiles),
    notice: cut ? `The notes index was cut at ${NOTES_INDEX_LIMIT.toLocaleString('en-GB')} characters.` : null,
  };
}
