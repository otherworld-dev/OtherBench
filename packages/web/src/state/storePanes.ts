import type { Chat } from '@otherbench/core/ports/store.js';
import { toast } from '../lib/toasts.js';
import { parseViewTab } from '../viewer/items.js';
import { isAllAppsTab } from './allAppsTab.js';
import { parseAppTab } from './appTab.js';
import { isModePlace, modeOfChat, type Mode, type Place } from './mode.js';
import { CODE_PANE_STATE_STORAGE_KEY, DEFAULT_PANE_STATE, forgetChat, PANE_STATE_STORAGE_KEY, type PaneState } from './panes.js';
import { parseProjectTab } from './projectTab.js';
import type { OtherBenchState } from './storeTypes.js';

/**
 * The pane state with the focused pane holding `activeChatId`, which is the
 * source of truth for the active chat (tests and callers may set it directly).
 */
export function synced(state: { paneState: PaneState; activeChatId: string | null }): PaneState {
  const { paneState, activeChatId } = state;
  if (paneState.panes[paneState.focusedPane] === activeChatId) return paneState;
  const panes = [...paneState.panes];
  panes[paneState.focusedPane] = activeChatId;
  return { ...paneState, panes };
}

/** A pane-state change, with `activeChatId` following the focused pane. */
export function withPanes(next: PaneState): { paneState: PaneState; activeChatId: string | null } {
  return { paneState: next, activeChatId: next.panes[next.focusedPane] ?? null };
}

/** After opening `chatId`: it isn't in any pane only when four pinned panes left it nowhere to go. */
export function toastIfNoRoom(panes: PaneState, chatId: string | null): void {
  if (chatId !== null && !panes.panes.includes(chatId)) toast({ text: 'Every pane is pinned. Unpin one to open this chat.', tone: 'ok' });
}

/*
 * Code is a whole-window mode (spec 2026-10-20-code-tab-design, "Decisions
 * made"): Chat mode and Code mode each keep their own tabs and pane layout, and
 * switching swaps them. The store holds the showing mode's as `paneState`, so
 * every pane action and every component reading it works unchanged in either
 * mode, and every other place's (`Place`) put away in `awayPanes`, untouched
 * until a switch brings it back. A chat lives in one mode only (`modeOfChat`), so a mode's
 * pane state never keeps a chat of the other mode: one that moves into or out of an app
 * leaves the pane state of the mode it left, the way a deleted chat does.
 */

export const otherMode = (mode: Mode): Mode => (mode === 'chat' ? 'code' : 'chat');

/** Where a place's pane state is saved: Chat mode keeps the key every layout was saved under before Code mode. */
export function paneStateKey(place: Place): string {
  if (place === 'chat') return PANE_STATE_STORAGE_KEY;
  return place === 'code' ? CODE_PANE_STATE_STORAGE_KEY : `${PANE_STATE_STORAGE_KEY}.${place}`;
}

/** The pane states put away, by place. The showing place has no entry: its own is the store's `paneState`. */
export type AwayPanes = Readonly<Partial<Record<Place, PaneState>>>;

/** `awayPanes`' entries, typed. */
export function awayEntries(away: AwayPanes): [Place, PaneState][] {
  return Object.entries(away) as [Place, PaneState][];
}

/** `change` applied to each put-away pane state; the same object when none changed. */
function mapAway(away: AwayPanes, change: (panes: PaneState, place: Place) => PaneState): AwayPanes {
  let next: AwayPanes = away;
  for (const [place, panes] of awayEntries(away)) {
    const changed = change(panes, place);
    if (changed !== panes) next = { ...next, [place]: changed };
  }
  return next;
}

export type ModeView = Pick<OtherBenchState, 'mode' | 'paneState' | 'awayPanes' | 'activeChatId'>;

/**
 * The mode a tab or pane id belongs in: an app's home in Code mode, a project's
 * page in Chat mode, a chat (or a viewer tab, by its chat) in its chat's mode.
 * Null when this window can't tell (a chat it hasn't loaded yet) or for null.
 */
export function modeOfTab(id: string | null, chats: Chat[]): Mode | null {
  if (id === null) return null;
  if (parseAppTab(id) !== null || isAllAppsTab(id)) return 'code';
  if (parseProjectTab(id) !== null) return 'chat';
  const chatId = parseViewTab(id)?.chatId ?? id;
  const chat = chats.find((c) => c.id === chatId);
  return chat ? modeOfChat(chat) : null;
}

/**
 * The store's mode fields with `mode` showing. A switch puts the showing pane
 * state away exactly as it is (synced with the active chat) and brings `mode`'s
 * back with its own focused pane's chat active; the same mode changes nothing.
 */
export function inMode(state: ModeView, mode: Mode): ModeView {
  if (mode === state.mode) return { mode, paneState: state.paneState, awayPanes: state.awayPanes, activeChatId: state.activeChatId };
  const { [mode]: back = DEFAULT_PANE_STATE, ...away } = state.awayPanes;
  return { mode, paneState: back, awayPanes: { ...away, [state.mode]: synced(state) }, activeChatId: back.panes[back.focusedPane] ?? null };
}

/** `forget` applied to every place's pane state, showing or put away, the active chat following the showing one. */
export function forgetEverywhere(state: ModeView, forget: (panes: PaneState, place: Place) => PaneState): Pick<OtherBenchState, 'paneState' | 'awayPanes' | 'activeChatId'> {
  return { ...withPanes(forget(synced(state), state.mode)), awayPanes: mapAway(state.awayPanes, forget) };
}

/**
 * Each of `chats` dropped (with its viewer tabs, as `forgetChat`) from the pane
 * state of the mode it doesn't live in. Tab sets hold any chat, so theirs are left
 * alone. Nothing when no pane state held one, so an update that moved nothing
 * leaves every pane state as it was.
 */
export function refiled(state: ModeView, chats: readonly Chat[]): Partial<OtherBenchState> {
  if (chats.length === 0) return {};
  const refile = (panes: PaneState, place: Place): PaneState =>
    isModePlace(place) ? chats.reduce((next, chat) => (modeOfChat(chat) === place ? next : forgetChat(next, chat.id)), panes) : panes;
  const base = synced(state);
  const showing = refile(base, state.mode);
  const awayPanes = mapAway(state.awayPanes, refile);
  if (showing === base && awayPanes === state.awayPanes) return {};
  return { ...withPanes(showing), awayPanes };
}

/** `after` when it moved into or out of an app since `before` (a chat this window already had), for `refiled`. */
export function movedModes(before: Chat | undefined, after: Chat): Chat[] {
  return before !== undefined && modeOfChat(before) !== modeOfChat(after) ? [after] : [];
}
