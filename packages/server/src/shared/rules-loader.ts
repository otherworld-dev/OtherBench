import { CHARS_PER_TOKEN } from '@otherbench/core/domain/history-summary.js';
import { collectRules, cutText, NOTES_INDEX_LIMIT, projectNotesPrompt, projectRulesPrompt, RULES_CHAR_LIMIT, tidyNotesIndex } from '@otherbench/core/domain/project-rules.js';
import type { ProjectFiles } from '@otherbench/core/domain/turn-types.js';
import { notesHome } from './notes-home.js';
import { readRuleFile } from './rule-file.js';

/** The most read in one load, files read and then refused included. Every file after the first that doesn't fit is left out. */
const MAX_LOAD_BYTES = 8 * 1024 * 1024;
/** How many left-out files a notice names. */
const NAMED = 5;
/** The part of the model's context window the rules and notes may take together. */
const WINDOW_SHARE = 1 / 4;
const SHARED_WINDOW = "rules and notes get a quarter of this model's context window";
const characters = (n: number): string => `${n.toLocaleString('en-GB')} characters`;

/**
 * A project's rules and notes for an engine that doesn't read them itself, from the
 * chat's folder as it is now (TurnRunnerOptions.projectFiles). Null when there
 * are none and nothing was left out.
 *
 * `userRules` adds the user's global `CLAUDE.md` from the Claude config folder.
 * Its imports aren't followed: they belong to that folder, which holds the
 * login, and must never read from the project's. `readsFiles` is whether the
 * profile has file reading, for what the prompt says about opening a note.
 * `contextWindow` is the model's, in tokens, or null when it isn't known: both
 * blocks together keep to a quarter of it, and the notes give way first.
 */
export function loadProjectFiles(i: { workspaceRoot: string; configDir: string; userRules: boolean; leaveOutAgentsMd: boolean; readsFiles: boolean; contextWindow: number | null }): ProjectFiles | null {
  const share = i.contextWindow !== null && i.contextWindow > 0 ? Math.floor(i.contextWindow * WINDOW_SHARE) * CHARS_PER_TOKEN : Infinity;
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
    maxChars: share - projectRulesPrompt('').length,
  });
  const rulesBlock = rules.text === '' ? [] : [projectRulesPrompt(rules.text)];
  const leftOut = [...refused, ...rules.skipped];
  const notices = [
    ...(rules.cut || partRead ? [`The project rules were cut at ${share < RULES_CHAR_LIMIT ? `${characters(share)}: ${SHARED_WINDOW}` : characters(RULES_CHAR_LIMIT)}.`] : []),
    ...(leftOut.length > 0 ? [`Left out of the project rules: ${leftOut.slice(0, NAMED).join(', ')}${leftOut.length > NAMED ? ` and ${leftOut.length - NAMED} more` : ''}.`] : []),
  ];
  const notes = loadNotes(i, share - rulesBlock.reduce((n, block) => n + block.length + 2, 0));
  if (notes?.notice) notices.push(notes.notice);
  if (rules.text === '' && notices.length === 0 && notes === null) return null;
  return {
    prompt: [...rulesBlock, ...(notes && notes.prompt !== '' ? [notes.prompt] : [])].join('\n\n'),
    notice: notices.length > 0 ? notices.join(' ') : null,
    ...(notes ? { notesRoot: notes.root } : {}),
  };
}

/** The project's notes folder and its index as a prompt block of at most `room` characters ('' when there is no room for one), or null when it has none. */
function loadNotes(i: { workspaceRoot: string; configDir: string; readsFiles: boolean }, room: number): { root: string; prompt: string; notice: string | null } | null {
  const root = notesHome(i);
  if (root === null) return null;
  const block = (index: string | null): string => {
    const prompt = projectNotesPrompt(root, index, i.readsFiles);
    return prompt.length > room ? '' : prompt;
  };
  const read = readRuleFile(root, 'MEMORY.md');
  if (read === 'refused') return { root, prompt: block(null), notice: "The notes index couldn't be read, so it was left out." };
  const text = read === 'absent' ? '' : tidyNotesIndex(read.text);
  if (text === '') return { root, prompt: block(''), notice: null };
  const left = Math.max(0, room - projectNotesPrompt(root, ' ', i.readsFiles).length + 1);
  const kept = cutText(text, Math.min(NOTES_INDEX_LIMIT, left));
  // Cut to nothing it would say there are no notes yet.
  if (kept === '') return { root, prompt: '', notice: "The project notes were left out: a quarter of this model's context window has no room for them beside the rules." };
  const cut = kept.length < text.length || (read !== 'absent' && read.cut);
  const at = left < NOTES_INDEX_LIMIT ? `${characters(kept.length)}: ${SHARED_WINDOW}` : characters(NOTES_INDEX_LIMIT);
  return { root, prompt: block(kept), notice: cut ? `The notes index was cut at ${at}.` : null };
}
