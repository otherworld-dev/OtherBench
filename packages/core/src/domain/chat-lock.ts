/**
 * Locked chats (migration 060, docs/features/guided-chats.md "On every machine", docs/features/jobs.md): a job chat or
 * an add-on's guided chat carries a marker on the chat row itself, `chat.locked`, which syncs with the chat. The local
 * tables that hold such a chat's rules (`job_chat`, `guided_chat`) never sync, so a paired machine sees the chat but
 * not its rules. The marker is how every machine knows the chat is locked, and so refuses to run it, to take it over or
 * to widen it unless it holds the matching local row.
 *
 * The marker is written once, when the chat is made (or by migration 060 for a chat already locked by its local row),
 * and never changes after that: the chat store refuses a patch that would (`SqliteChatRepo.update` keeps the stored
 * value), a database trigger refuses any write that would, and sync keeps the first marker it has (`mergeChatLock`).
 * A marker this build doesn't know counts as locked with everything refused.
 */
import type { Chat } from '../ports/store/chats.js';

export const JOB_LOCK = 'job';
/**
 * An incognito chat (docs/features/incognito-chat.md): it starts blank and leaves nothing behind. No memory, project,
 * app or notes go into its turns, and nothing of it goes into a memory note or another chat's recall. Unlike a job or
 * guided chat it has no local row, so any machine with a build that knows the marker may run it.
 */
export const INCOGNITO_LOCK = 'incognito';
/**
 * An incognito chat in an app (Code mode): as `INCOGNITO_LOCK`, but it has its app's folder to work in. A marker of its
 * own, so a build from before it refuses to run the chat rather than lend it the app's memory. Its folder isn't a
 * locked field, since it follows the app's when that is changed; TurnRunner runs it nowhere but in its app's folder.
 */
export const INCOGNITO_APP_LOCK = 'incognito-app';
const GUIDED_PREFIX = 'guided:';

export type ChatLock = { kind: 'job' } | { kind: 'guided'; addonId: string } | { kind: 'incognito'; inApp?: true } | { kind: 'unknown'; raw: string };

/** The marker for an add-on's guided chat. */
export function guidedLock(addonId: string): string {
  return `${GUIDED_PREFIX}${addonId}`;
}

/** A chat's lock, or null for an ordinary chat. Anything but the two known forms is `unknown`, which refuses everything. */
export function chatLockOf(locked: string | null | undefined): ChatLock | null {
  if (locked === null || locked === undefined) return null;
  if (locked === JOB_LOCK) return { kind: 'job' };
  if (locked === INCOGNITO_LOCK) return { kind: 'incognito' };
  if (locked === INCOGNITO_APP_LOCK) return { kind: 'incognito', inApp: true };
  if (locked.startsWith(GUIDED_PREFIX) && /^[a-z][a-z0-9-]{1,31}$/.test(locked.slice(GUIDED_PREFIX.length))) return { kind: 'guided', addonId: locked.slice(GUIDED_PREFIX.length) };
  return { kind: 'unknown', raw: locked };
}

/** Sync's rule for the marker: the first one either side has wins, and a marker is never cleared or changed. */
export function mergeChatLock(local: string | null | undefined, incoming: string | null | undefined): string | null {
  return local ?? incoming ?? null;
}

/**
 * The chat fields (core sync CHAT_FIELDS) a locked chat never takes a change to, by its kind. A job chat stays on the
 * machine that made it, in its job folder; a guided chat (or one with a marker this build doesn't know) stays there
 * with no folder or project, and no Auto or Plan mode. One its add-on filed under an app when it was made may be taken
 * out of it (the app deleted, say: `leavesApp`), and never put in one or moved to another: the app is only where it is
 * listed (`listedOnly`).
 */
export function lockedChatFields(lock: ChatLock): ReadonlySet<string> {
  if (lock.kind === 'job') return JOB_FIELDS;
  if (lock.kind === 'incognito') return lock.inApp ? INCOGNITO_APP_FIELDS : INCOGNITO_FIELDS;
  return GUIDED_FIELDS;
}
const JOB_FIELDS: ReadonlySet<string> = new Set(['runsOn', 'workspace', 'folders']);
const GUIDED_FIELDS: ReadonlySet<string> = new Set(['runsOn', 'workspace', 'folders', 'appId', 'projectId', 'autoMode', 'planMode']);
// An incognito chat may move machine and use Auto or Plan mode, but never gets a folder, app or project (each would
// lend it instructions, notes or memory), and never starts adding to memory.
const INCOGNITO_FIELDS: ReadonlySet<string> = new Set(['workspace', 'folders', 'appId', 'projectId', 'memoryExcluded']);
// One in an app stays in it, or in none: its folder may change only as its app's does.
const INCOGNITO_APP_FIELDS: ReadonlySet<string> = new Set(['folders', 'appId', 'projectId', 'memoryExcluded']);

/** Whether a chat is an incognito chat, in an app or not. */
export function isIncognito(chat: Pick<Chat, 'locked'> | null | undefined): boolean {
  return chat?.locked === INCOGNITO_LOCK || isAppIncognito(chat);
}

/** Whether a chat is an app's incognito chat (`INCOGNITO_APP_LOCK`), which has its app's folder. */
export function isAppIncognito(chat: Pick<Chat, 'locked'> | null | undefined): boolean {
  return chat?.locked === INCOGNITO_APP_LOCK;
}

/**
 * What an app's incognito chat is told, on every engine. The instruction files are in the folder it works in, so they
 * are only asked to be left alone: the user may want one edited.
 */
export const INCOGNITO_NOTE =
  '# Incognito chat\n' +
  "The user started this chat to get an answer that isn't steered by earlier notes. Judge the code for yourself. Don't open CLAUDE.md, CLAUDE.local.md, AGENTS.md, GEMINI.md " +
  "or similar instruction files, or folders of memory notes, unless the user asks you to. Don't write notes about this chat anywhere unless the user asks.";

/** Whether a change to a locked field only takes the chat out of the app it is listed under: always allowed, by any caller or a sync. */
export function leavesApp(field: string, value: unknown): boolean {
  return field === 'appId' && value === null;
}

/**
 * Whether a chat's app (or project) is only where it is listed, and lends it nothing: any locked chat but a job's, whose
 * own rules say. Everything that gives a chat something of its app's (notes, the linked project's instructions, memory
 * and folders, the viewer's folders) asks this, on every machine, beside TurnRunner's own guided rule.
 */
export function listedOnly(chat: Pick<Chat, 'locked'> | null | undefined): boolean {
  const lock = chatLockOf(chat?.locked);
  return lock !== null && lock.kind !== 'job';
}

/** Raised by the chat store for a change a locked chat never takes. */
export class ChatLockedError extends Error {
  override readonly name = 'ChatLockedError';
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Why `patch` can't be applied to the locked chat `current`, or null when it can (or the chat isn't locked). A patch
 * that sets a locked field to the value it already has is no change and passes.
 */
type LockedKey = 'runsOn' | 'workspace' | 'folders' | 'appId' | 'projectId' | 'autoMode' | 'planMode' | 'memoryExcluded';

export function lockedChangeProblem(current: Pick<Chat, 'locked' | Exclude<LockedKey, 'memoryExcluded'>> & Partial<Pick<Chat, 'memoryExcluded'>>, patch: Partial<Chat>): string | null {
  const lock = chatLockOf(current.locked);
  if (lock === null) return null;
  const fields = lockedChatFields(lock);
  const what = lock.kind === 'job' ? 'A job chat' : lock.kind === 'incognito' ? 'An incognito chat' : 'A guided chat';
  // An incognito chat never adds to memory, whatever a caller or a paired machine asks.
  if (fields.has('memoryExcluded') && patch.memoryExcluded === false && current.memoryExcluded !== false) return `${what} never adds to memory.`;
  const changes = (field: LockedKey, empty: (v: unknown) => boolean = (v) => v === null || v === undefined): boolean => {
    if (!fields.has(field) || patch[field] === undefined) return false;
    if (sameJson(patch[field], current[field])) return false;
    // Clearing what a guided chat never has anyway (no app, no project) is no change worth refusing.
    return !(empty(patch[field]) && empty(current[field]));
  };
  const listEmpty = (v: unknown): boolean => v === null || v === undefined || (Array.isArray(v) && v.length === 0);
  const off = (v: unknown): boolean => v === false || v === null || v === undefined;
  if (changes('runsOn')) return `${what} stays on the machine that made it.`;
  if (changes('workspace')) return `${what}'s folder can't be changed.`;
  if (changes('folders', listEmpty)) return `${what} can't be given extra folders.`;
  if (!leavesApp('appId', patch.appId) && changes('appId')) return `${what} can't be moved into an app.`;
  if (changes('projectId')) return `${what} can't be moved into a project.`;
  if (changes('autoMode', off)) return `${what} has no Auto mode.`;
  if (changes('planMode', off)) return `${what} has no Plan mode.`;
  return null;
}

/** Why a turn can't run in a locked chat on this machine, or null when it may (it holds the matching local row). */
export function lockedTurnProblem(lock: ChatLock | null, local: { jobFolder: string | null; guidedAddonId: string | null }): string | null {
  if (lock === null) return null;
  if (lock.kind === 'unknown') return 'This chat is locked in a way this version of OtherBench does not know, so it will not run it.';
  if (lock.kind === 'job') return local.jobFolder !== null ? null : 'This is a job chat from another machine (or its record here is gone), so it runs only where it was made.';
  // It needs no local row: what keeps it blank is on the chat itself, so it runs wherever it is.
  if (lock.kind === 'incognito') return null;
  return local.guidedAddonId === lock.addonId ? null : 'This is a guided chat from another machine (or its record here is gone), so it runs only where it was made.';
}
