/**
 * Tabs and pane layouts (#824). Tabs are chats the user chose to keep at
 * hand ("Open in new tab"), from any project; the layout shows one, two or
 * three chats at once. The chat in the focused pane is the app's active chat,
 * so everything that opens a chat (the sidebar, a notification, quick chat's
 * Expand) fills the focused pane, or focuses the pane already showing it. A
 * pinned pane is left alone: the chat goes to the unpinned pane used last, so
 * clicking into a pinned chat to reply doesn't make it the next one replaced.
 * Pure functions over `PaneState`; the store holds it and persists it per
 * device.
 */

import { parseViewTab } from '../viewer/items.js';
import { isAllAppsTab } from './allAppsTab.js';
import { appTabId, parseAppTab } from './appTab.js';
import { parseProjectTab, projectTabId } from './projectTab.js';

export type Layout = 'single' | 'columns-2' | 'rows-2' | 'columns-3' | 'main-right-2' | 'grid-4';

export const LAYOUTS: readonly { id: Layout; label: string; panes: number }[] = [
  { id: 'single', label: 'One chat', panes: 1 },
  { id: 'columns-2', label: 'Two side by side', panes: 2 },
  { id: 'rows-2', label: 'Two stacked', panes: 2 },
  { id: 'columns-3', label: 'Three side by side', panes: 3 },
  { id: 'main-right-2', label: 'One big, two stacked', panes: 3 },
  { id: 'grid-4', label: 'Four in a grid', panes: 4 },
];

/**
 * How a layout splits the chat area: a tree of splits whose leaves are pane
 * indexes. A 'row' split lays its children side by side, a 'column' split
 * stacks them. Each split has its own id, so its sizes are remembered on
 * their own (see `PaneState.sizes`).
 */
export type SplitNode = { pane: number } | { split: 'row' | 'column'; id: string; children: SplitNode[] };

export const LAYOUT_TREES: Record<Layout, SplitNode> = {
  single: { pane: 0 },
  'columns-2': { split: 'row', id: 'root', children: [{ pane: 0 }, { pane: 1 }] },
  'rows-2': { split: 'column', id: 'root', children: [{ pane: 0 }, { pane: 1 }] },
  'columns-3': { split: 'row', id: 'root', children: [{ pane: 0 }, { pane: 1 }, { pane: 2 }] },
  'main-right-2': { split: 'row', id: 'root', children: [{ pane: 0 }, { split: 'column', id: 'right', children: [{ pane: 1 }, { pane: 2 }] }] },
  'grid-4': {
    split: 'column',
    id: 'root',
    children: [
      { split: 'row', id: 'top', children: [{ pane: 0 }, { pane: 1 }] },
      { split: 'row', id: 'bottom', children: [{ pane: 2 }, { pane: 3 }] },
    ],
  },
};

/** The key a split's sizes are stored under. */
export const splitKey = (layout: Layout, id: string): string => `${layout}/${id}`;

/** A split's sizes before anyone drags it: even, except the big pane of "one big, two stacked". */
export function defaultSizes(layout: Layout, id: string, count: number): number[] {
  if (layout === 'main-right-2' && id === 'root') return [2, 1];
  return Array.from({ length: count }, () => 1);
}

/** The smallest share of a split one child can be dragged down to. */
export const MIN_SPLIT_SHARE = 0.15;

export interface PaneState {
  /** Chat ids open as tabs, in tab order. */
  tabs: string[];
  /**
   * The pane each tab belongs to (spec 2026-12-10-pane-tabs-design): its strip of tabs sits above that pane. A tab
   * on show belongs to the pane showing it; one with no entry (a layout saved before panes had tabs of their own) or
   * one past the layout belongs to the focused pane. Read it through `tabPane`.
   */
  tabPanes?: Record<string, number>;
  layout: Layout;
  /** The chat in each pane (null = empty), one entry per pane of `layout`. */
  panes: (string | null)[];
  focusedPane: number;
  /** Sizes of each split the user has dragged, by `splitKey`, as relative weights. */
  sizes: Record<string, number[]>;
  /** The focused pane fills the whole chat area for now. */
  maximised: boolean;
  /** Indexes of the pinned panes. Only a pane holding something can be pinned, and only with more than one pane. */
  pinned: number[];
  /** The unpinned pane used last, which takes a chat opened while a pinned pane has focus. Checked before use: it can go stale. */
  lastFree: number;
}

export const DEFAULT_PANE_STATE: PaneState = { tabs: [], tabPanes: {}, layout: 'single', panes: [null], focusedPane: 0, sizes: {}, maximised: false, pinned: [], lastFree: 0 };

/** localStorage key for the tabs, layout and what each pane shows. Per device. Chat mode's, and every layout saved before Code mode. */
export const PANE_STATE_STORAGE_KEY = 'otherbench.panes';
/**
 * Code mode's own tabs and layout (spec 2026-10-20-code-tab-design, "Code is a
 * whole-window mode": each mode keeps its own set of open tabs and pane
 * layout). The pane functions here are the same for both; only the key differs.
 */
export const CODE_PANE_STATE_STORAGE_KEY = PANE_STATE_STORAGE_KEY + '.code';

export function paneCount(layout: Layout): number {
  return LAYOUTS.find((l) => l.id === layout)?.panes ?? 1;
}

/** The pane tab `id` belongs to: the one showing it, else its own, else the focused one. */
export function tabPane(state: PaneState, id: string): number {
  const shown = state.panes.indexOf(id);
  if (shown !== -1) return shown;
  const own = state.tabPanes?.[id];
  return own !== undefined && own >= 0 && own < state.panes.length ? own : state.focusedPane;
}

/** Pane `index`'s tabs, in tab order. */
export function paneTabs(state: PaneState, index: number): string[] {
  return state.tabs.filter((id) => tabPane(state, id) === index);
}

/**
 * Every tab's pane written down, and nothing else. A pane change first settles the state, so a tab that stops
 * showing stays with the pane it was in rather than following focus.
 */
function settled(state: PaneState): PaneState {
  const tabPanes: Record<string, number> = {};
  for (const id of state.tabs) tabPanes[id] = tabPane(state, id);
  return { ...state, tabPanes };
}

/** `id` made a tab (at the end, if it wasn't one) of pane `index`. */
export function withTabIn(state: PaneState, id: string, index: number): PaneState {
  const next = settled(state);
  return { ...next, tabs: next.tabs.includes(id) ? next.tabs : [...next.tabs, id], tabPanes: { ...next.tabPanes, [id]: index } };
}

/**
 * What pane `index` shows once `goneId` leaves it: the tab after it in the pane's strip, else the one before, else
 * (for a chat that wasn't a tab) the pane's last tab; null when the pane has nothing else.
 */
function successor(state: PaneState, index: number, goneId: string): string | null {
  const strip = paneTabs(state, index);
  const free = (id: string): boolean => id !== goneId && !state.panes.includes(id);
  const at = strip.indexOf(goneId);
  if (at === -1) return strip.filter(free).at(-1) ?? null;
  return strip.slice(at + 1).find(free) ?? strip.slice(0, at).reverse().find(free) ?? null;
}

/** `index` focused, remembered as the pane to fall back on unless it's pinned. */
function withFocus(state: PaneState, index: number): PaneState {
  return { ...state, focusedPane: index, lastFree: state.pinned.includes(index) ? state.lastFree : index };
}

/** The pins left once a pane has been emptied: an empty pane has nothing to pin. */
function withoutEmptyPins(state: PaneState): PaneState {
  return { ...state, pinned: state.pinned.filter((i) => state.panes[i] !== null) };
}

/** Pane indexes after the focused one, wrapping round, unpinned only. */
function freePanesAfterFocused(state: PaneState): number[] {
  const count = state.panes.length;
  return Array.from({ length: count - 1 }, (_, i) => (state.focusedPane + 1 + i) % count).filter((i) => !state.pinned.includes(i));
}

/** The pane a chat replaces: the focused one, else the unpinned one used last, else the next unpinned. Null when all are pinned. */
function freePane(state: PaneState): number | null {
  if (!state.pinned.includes(state.focusedPane)) return state.focusedPane;
  if (state.lastFree < state.panes.length && !state.pinned.includes(state.lastFree)) return state.lastFree;
  return freePanesAfterFocused(state)[0] ?? null;
}

/** The layout with one more pane, keeping the panes where they are. */
const LAYOUT_WITH_ONE_MORE: Partial<Record<Layout, Layout>> = {
  'columns-2': 'columns-3',
  'rows-2': 'columns-3',
  'columns-3': 'grid-4',
  'main-right-2': 'grid-4',
};

/** `chatId` focused in a new pane, or null in the biggest layout. */
function inNewPane(state: PaneState, chatId: string | null): PaneState | null {
  const layout = LAYOUT_WITH_ONE_MORE[state.layout];
  if (layout === undefined) return null;
  return withFocus({ ...state, layout, panes: [...state.panes, chatId], maximised: false }, state.panes.length);
}

/**
 * Shows `chatId` in the focused pane, or focuses the pane already showing it.
 * With the focused pane pinned it goes to `freePane`; with every pane pinned,
 * to a new one; in four pinned panes it isn't shown (the state comes back as
 * it was). Null clears the focused pane even when pinned: that's the chat on
 * show being deleted or archived, which mustn't stay behind.
 */
export function showChat(state: PaneState, chatId: string | null): PaneState {
  if (chatId === null) return withoutEmptyPins({ ...state, panes: state.panes.map((id, i) => (i === state.focusedPane ? null : id)) });
  const at = state.panes.indexOf(chatId);
  if (at !== -1) return at === state.focusedPane ? state : withFocus(state, at);
  const base = settled(state);
  // A tab shows in its own pane, unless that pane is pinned: then it goes where any chat would, and its tab with it.
  const own = base.tabs.includes(chatId) ? tabPane(base, chatId) : null;
  const target = own !== null && !base.pinned.includes(own) ? own : freePane(base);
  if (target === null) return inNewPane(base, chatId) ?? state;
  const panes = base.panes.map((id, i) => (i === target ? chatId : id));
  const tabPanes = own === null ? base.tabPanes : { ...base.tabPanes, [chatId]: target };
  // Maximised, a chat sent to another pane would be out of sight with the pinned one hidden too.
  return withFocus({ ...base, panes, tabPanes, maximised: base.maximised && target === base.focusedPane }, target);
}

/**
 * Puts `chatId` in pane `index` whether or not it's pinned, as dragging it there does. A chat showing in another
 * pane moves: that pane shows its next tab, or empties. A tab moves to pane `index`'s strip.
 */
export function placeInPane(state: PaneState, index: number, chatId: string): PaneState {
  if (index < 0 || index >= state.panes.length) return state;
  const from = state.panes.indexOf(chatId);
  if (from === index) return withFocus(state, index);
  const base = settled(state);
  const panes = [...base.panes];
  if (from !== -1) panes[from] = successor(base, from, chatId);
  panes[index] = chatId;
  const tabPanes = base.tabs.includes(chatId) ? { ...base.tabPanes, [chatId]: index } : base.tabPanes;
  return withFocus(withoutEmptyPins({ ...base, panes, tabPanes }), index);
}

/** Which way a tab can be sent from its pane. */
export type Direction = 'left' | 'right' | 'up' | 'down';

export const DIRECTIONS: readonly Direction[] = ['left', 'right', 'up', 'down'];

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Each pane's box in the chat area, as shares of its width and height, from the layout and its split sizes. */
export function paneRects(layout: Layout, sizes: Record<string, number[]> = {}): Rect[] {
  const rects: Rect[] = [];
  const walk = (node: SplitNode, box: Rect): void => {
    if (!('split' in node)) {
      rects[node.pane] = box;
      return;
    }
    const stored = sizes[splitKey(layout, node.id)];
    const weights = stored && stored.length === node.children.length ? stored : defaultSizes(layout, node.id, node.children.length);
    const total = weights.reduce((a, b) => a + b, 0);
    let offset = 0;
    node.children.forEach((child, i) => {
      const share = (weights[i] ?? 1) / total;
      walk(
        child,
        node.split === 'row'
          ? { x: box.x + offset * box.w, y: box.y, w: share * box.w, h: box.h }
          : { x: box.x, y: box.y + offset * box.h, w: box.w, h: share * box.h }
      );
      offset += share;
    });
  };
  walk(LAYOUT_TREES[layout], { x: 0, y: 0, w: 1, h: 1 });
  return rects;
}

/** The pane in the chat area's top-right corner, whose strip holds the layout picker. */
export function cornerPane(layout: Layout): number {
  const rects = paneRects(layout);
  const at = rects.findIndex((r) => r.y < 1e-6 && Math.abs(r.x + r.w - 1) < 1e-6);
  return at === -1 ? 0 : at;
}

/** The pane next to pane `index` on its `direction` side, the one sharing most of that edge; null at the edge of the chat area. */
export function neighbourPane(state: PaneState, index: number, direction: Direction): number | null {
  const rects = paneRects(state.layout, state.sizes);
  const from = rects[index];
  if (!from) return null;
  const eps = 1e-6;
  const overlap = (a0: number, a1: number, b0: number, b1: number): number => Math.min(a1, b1) - Math.max(a0, b0);
  let best: number | null = null;
  let bestShared = eps;
  rects.forEach((r, i) => {
    if (i === index) return;
    const touches =
      direction === 'right' ? Math.abs(r.x - (from.x + from.w)) < eps
      : direction === 'left' ? Math.abs(r.x + r.w - from.x) < eps
      : direction === 'down' ? Math.abs(r.y - (from.y + from.h)) < eps
      : Math.abs(r.y + r.h - from.y) < eps;
    if (!touches) return;
    const shared = direction === 'left' || direction === 'right' ? overlap(r.y, r.y + r.h, from.y, from.y + from.h) : overlap(r.x, r.x + r.w, from.x, from.x + from.w);
    if (shared > bestShared) {
      best = i;
      bestShared = shared;
    }
  });
  return best;
}

/** The pane `id` sits in: the one showing it, else its tab's; null when it's neither shown nor a tab. */
function paneOfItem(state: PaneState, id: string): number | null {
  const shown = state.panes.indexOf(id);
  if (shown !== -1) return shown;
  return state.tabs.includes(id) ? tabPane(state, id) : null;
}

/**
 * The ways `id`'s tab can be moved: towards each neighbouring pane, and from a lone pane right or down, which splits
 * the chat area in two.
 */
export function tabMoves(state: PaneState, id: string): Direction[] {
  const from = paneOfItem(state, id);
  if (from === null) return [];
  if (state.panes.length === 1) return ['right', 'down'];
  return DIRECTIONS.filter((d) => neighbourPane(state, from, d) !== null);
}

/**
 * Moves `id` (a tab, or the chat a pane shows without one) into the pane on its `direction` side, as a tab there,
 * shown and focused. From a lone pane, right or down splits the chat area first. Unchanged when there's no pane that way.
 */
export function moveTabToward(state: PaneState, id: string, direction: Direction): PaneState {
  const from = paneOfItem(state, id);
  if (from === null) return state;
  let base = settled(state);
  let to = neighbourPane(base, from, direction);
  if (to === null) {
    if (base.panes.length !== 1 || (direction !== 'right' && direction !== 'down')) return state;
    base = { ...base, layout: direction === 'right' ? 'columns-2' : 'rows-2', panes: [...base.panes, null], maximised: false };
    to = 1;
  }
  return withTabIn(placeInPane(base, to, id), id, to);
}

/** `id` dropped on pane `index`'s strip, before `beforeId` (null = the end): made one of its tabs, shown and focused there. */
export function dropTabInPane(state: PaneState, index: number, id: string, beforeId: string | null): PaneState {
  if (index < 0 || index >= state.panes.length) return state;
  const placed = withTabIn(placeInPane(state, index, id), id, index);
  return moveTab(placed, id, beforeId);
}

export function focusPane(state: PaneState, index: number): PaneState {
  if (index < 0 || index >= state.panes.length || index === state.focusedPane) return state;
  return withFocus(state, index);
}

/** Pins pane `index`, or unpins it. Nothing to pin in an empty pane or a one-pane layout. */
export function togglePanePin(state: PaneState, index: number): PaneState {
  if (state.pinned.includes(index)) return { ...state, pinned: state.pinned.filter((i) => i !== index) };
  if (state.panes.length < 2 || (state.panes[index] ?? null) === null) return state;
  return { ...state, pinned: [...state.pinned, index] };
}

/**
 * Switches layout. Panes keep their places; a pane that no longer exists
 * hands its chat to the last remaining pane if it was the focused one (unless
 * that pane is pinned), and new panes fill with the next tabs that aren't
 * already showing. Pins go with their panes, and all of them in one chat.
 */
export function setLayout(state: PaneState, layout: Layout): PaneState {
  state = settled(state);
  const count = paneCount(layout);
  const pinned = count > 1 ? state.pinned.filter((i) => i < count) : [];
  const panes = state.panes.slice(0, count);
  while (panes.length < count) panes.push(null);
  let focusedPane = state.focusedPane;
  if (focusedPane >= count) {
    if (!pinned.includes(count - 1)) panes[count - 1] = state.panes[focusedPane] ?? null;
    focusedPane = count - 1;
  }
  // A pane that goes hands its tabs to the last pane left.
  const tabPanes: Record<string, number> = {};
  for (const [id, pane] of Object.entries(state.tabPanes ?? {})) tabPanes[id] = Math.min(pane, count - 1);
  // An empty pane shows one of its own tabs, else takes a tab no pane is showing.
  for (let i = 0; i < panes.length; i++) {
    if (panes[i] !== null) continue;
    const pick = state.tabs.find((id) => !panes.includes(id) && tabPanes[id] === i) ?? state.tabs.find((id) => !panes.includes(id));
    if (pick === undefined) continue;
    panes[i] = pick;
    tabPanes[pick] = i;
  }
  return { ...state, layout, panes, tabPanes, focusedPane, maximised: false, pinned };
}

/** Remembers a split's sizes. Ignores a list of the wrong length or with a non-positive size. */
export function setSplitSizes(state: PaneState, key: string, sizes: number[]): PaneState {
  if (sizes.length < 2 || sizes.some((s) => !Number.isFinite(s) || s <= 0)) return state;
  return { ...state, sizes: { ...state.sizes, [key]: sizes } };
}

/** Maximises the focused pane, or puts it back. Only meaningful with more than one pane. */
export function toggleMaximised(state: PaneState): PaneState {
  if (state.panes.length < 2) return state.maximised ? { ...state, maximised: false } : state;
  return { ...state, maximised: !state.maximised };
}

/**
 * Moves the divider after child `index` of a split by `delta` (a share of the
 * whole split, positive = towards the end), keeping both neighbours at least
 * MIN_SPLIT_SHARE. Returns new weights summing to the same total.
 */
export function resizeSplit(sizes: number[], index: number, delta: number): number[] {
  const total = sizes.reduce((a, b) => a + b, 0);
  const a = sizes[index];
  const b = sizes[index + 1];
  if (a === undefined || b === undefined || total <= 0) return sizes;
  const min = MIN_SPLIT_SHARE * total;
  const move = Math.max(min - a, Math.min(b - min, delta * total));
  const next = [...sizes];
  next[index] = a + move;
  next[index + 1] = b - move;
  return next;
}

/**
 * Adds `chatId` as a tab (if it isn't one) and shows it beside the chat on
 * show, never over it: one pane splits in two, and with more panes it takes
 * an empty one, else the one after the focused pane. Only what the user asks
 * to be a tab becomes one, so the chat on show (opened from the sidebar, say)
 * stays out of the tabs; covering it would lose it from view. A viewer popped
 * out of its chat still takes the chat's pane, which closing it hands back.
 * Pinned panes are stepped over, and when that leaves only the chat on show
 * the layout gains a pane, or in four panes the chat on show gives way.
 */
export function openTab(state: PaneState, chatId: string): PaneState {
  // Already a tab: it shows in its own pane.
  if (state.tabs.includes(chatId)) return showChat(state, chatId);
  state = settled(state);
  const shown = state.panes[state.focusedPane] ?? null;
  if (shown === null || state.panes.includes(chatId) || parseViewTab(chatId) !== null) return asTabWhereShown(showChat(state, chatId), chatId);
  if (state.panes.length === 1) return withTabIn(withFocus({ ...state, layout: 'columns-2', panes: [shown, chatId], maximised: false }, 1), chatId, 1);
  const empty = state.panes.indexOf(null);
  const target = empty !== -1 ? empty : state.pinned.includes(state.focusedPane) ? freePane(state) : (freePanesAfterFocused(state)[0] ?? null);
  if (target === null) return asTabWhereShown(inNewPane(state, chatId) ?? showChat(state, chatId), chatId);
  return withTabIn(withFocus({ ...state, panes: state.panes.map((id, i) => (i === target ? chatId : id)), maximised: false }, target), chatId, target);
}

/** `chatId` made a tab of the pane it shows in (the focused one when nowhere had room for it). */
function asTabWhereShown(state: PaneState, chatId: string): PaneState {
  const at = state.panes.indexOf(chatId);
  return withTabIn(state, chatId, at === -1 ? state.focusedPane : at);
}

/**
 * Adds `chatId` as a tab (if it isn't one) and shows it where the sidebar would: the focused pane, or the pane
 * already showing it (spec 2026-12-01-code-nav-design). Unlike `openTab` the layout never splits, as opening a
 * file in VS Code adds a tab to the current group. Code mode's app pop-out, quick find and breadcrumb open chats so.
 */
export function showAsTab(state: PaneState, chatId: string): PaneState {
  if (state.tabs.includes(chatId)) return showChat(state, chatId);
  return asTabWhereShown(showChat(state, chatId), chatId);
}

/**
 * Removes the tab and takes it out of any pane showing it, so the pane
 * doesn't sit on a chat with no tab left to close it by. A viewer tab (Deck
 * #826) hands its pane back to the file's chat when no other pane shows that
 * chat. Otherwise the pane takes the next tab not already showing, or empties.
 * A project page, an app's home or All apps goes with its tab: its pane is emptied.
 */
export function closeTab(state: PaneState, chatId: string): PaneState {
  // A project page goes even without a tab (an old saved layout), or its pane would be stuck on it. An app's home the same.
  if (parseProjectTab(chatId) !== null) return forgetProject(state, parseProjectTab(chatId)!);
  if (parseAppTab(chatId) !== null) return forgetApp(state, parseAppTab(chatId)!);
  if (isAllAppsTab(chatId)) return forgetPage(state, chatId);
  if (!state.tabs.includes(chatId)) return state;
  state = settled(state);
  const tabs = state.tabs.filter((id) => id !== chatId);
  const { [chatId]: _gone, ...tabPanes } = state.tabPanes ?? {};
  const at = state.panes.indexOf(chatId);
  if (at === -1) return { ...state, tabs, tabPanes };
  // A viewer tab hands its pane back to its chat, unless the chat is a tab of another pane or on show elsewhere.
  const view = parseViewTab(chatId);
  const back = view && !state.panes.includes(view.chatId) && (!tabs.includes(view.chatId) || tabPanes[view.chatId] === at) ? view.chatId : null;
  const panes = state.panes.map((id, i) => (i === at ? (back ?? successor(state, at, chatId)) : id));
  const pinned = state.pinned.filter((i) => i !== at);
  return { ...state, tabs, tabPanes, panes, pinned };
}

/**
 * The tabs `gone` picks out of the tabs and every pane, several at once (a phone's close, state/phoneTabsModel.ts). A
 * pane that showed one takes the next of its own tabs that is `usable`, as in `closeTab`, or empties.
 */
export function dropTabs(state: PaneState, gone: (id: string) => boolean, usable: (id: string) => boolean): PaneState {
  const panes = [...state.panes];
  panes.forEach((id, i) => {
    if (id === null || !gone(id)) return;
    const strip = paneTabs(state, i);
    const at = strip.indexOf(id);
    const free = (x: string): boolean => !gone(x) && usable(x) && !panes.includes(x);
    panes[i] = strip.slice(at + 1).find(free) ?? strip.slice(0, Math.max(at, 0)).reverse().find(free) ?? null;
  });
  return settled(withoutEmptyPins({ ...state, tabs: state.tabs.filter((id) => !gone(id)), panes }));
}

/** A deleted chat leaves the tabs and every pane, with its viewer tabs. */
export function forgetChat(state: PaneState, chatId: string): PaneState {
  const gone = (id: string | null): boolean => id === chatId || (id !== null && parseViewTab(id)?.chatId === chatId);
  if (!state.tabs.some(gone) && !state.panes.some(gone)) return state;
  return settled(withoutEmptyPins({ ...state, tabs: state.tabs.filter((id) => !gone(id)), panes: state.panes.map((id) => (gone(id) ? null : id)) }));
}

/** A page (a project's, an app's home, All apps) leaves the tabs and every pane. */
function forgetPage(state: PaneState, tab: string): PaneState {
  if (!state.tabs.includes(tab) && !state.panes.includes(tab)) return state;
  return settled(withoutEmptyPins({ ...state, tabs: state.tabs.filter((id) => id !== tab), panes: state.panes.map((id) => (id === tab ? null : id)) }));
}

/** A deleted project's page leaves the tabs and every pane. */
export function forgetProject(state: PaneState, projectId: string): PaneState {
  return forgetPage(state, projectTabId(projectId));
}

/** A deleted app's home leaves the tabs and every pane, as `forgetProject`. Its chats are the caller's to forget. */
export function forgetApp(state: PaneState, appId: string): PaneState {
  return forgetPage(state, appTabId(appId));
}

/** Moves the tab `chatId` so it sits before `beforeId` (null = the end). */
export function moveTab(state: PaneState, chatId: string, beforeId: string | null): PaneState {
  if (!state.tabs.includes(chatId) || chatId === beforeId) return state;
  const rest = state.tabs.filter((id) => id !== chatId);
  const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
  if (at === -1) return state;
  return { ...state, tabs: [...rest.slice(0, at), chatId, ...rest.slice(at)] };
}

/** The pane state saved under `key` (Chat mode's by default), repaired; the default for anything missing or unreadable. */
export function loadPaneState(key: string = PANE_STATE_STORAGE_KEY): PaneState {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return DEFAULT_PANE_STATE;
    const parsed = JSON.parse(raw) as Partial<PaneState>;
    const layout = LAYOUTS.some((l) => l.id === parsed.layout) ? (parsed.layout as Layout) : 'single';
    const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
    const count = paneCount(layout);
    const stored = Array.isArray(parsed.panes) ? parsed.panes : [];
    const panes = Array.from({ length: count }, (_, i) => (typeof stored[i] === 'string' ? (stored[i]) : null));
    const focusedPane = typeof parsed.focusedPane === 'number' && parsed.focusedPane >= 0 && parsed.focusedPane < count ? parsed.focusedPane : 0;
    const sizes: Record<string, number[]> = {};
    if (parsed.sizes && typeof parsed.sizes === 'object' && !Array.isArray(parsed.sizes)) {
      for (const [key, value] of Object.entries(parsed.sizes)) {
        if (Array.isArray(value) && value.length >= 2 && value.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0)) sizes[key] = value;
      }
    }
    const maximised = parsed.maximised === true && count > 1;
    const pinnable = (i: unknown): i is number => typeof i === 'number' && count > 1 && panes[i] != null;
    const pinned = Array.isArray(parsed.pinned) ? [...new Set(parsed.pinned.filter(pinnable))] : [];
    const lastFree = typeof parsed.lastFree === 'number' && parsed.lastFree >= 0 && parsed.lastFree < count ? parsed.lastFree : 0;
    const tabPanes: Record<string, number> = {};
    if (parsed.tabPanes && typeof parsed.tabPanes === 'object' && !Array.isArray(parsed.tabPanes)) {
      for (const [id, pane] of Object.entries(parsed.tabPanes)) if (typeof pane === 'number' && Number.isInteger(pane)) tabPanes[id] = pane;
    }
    // A tab saved before panes had tabs of their own (or past the layout) settles in the focused pane.
    return settled({ tabs: [...new Set(ids(parsed.tabs))], tabPanes, layout, panes, focusedPane, sizes, maximised, pinned, lastFree });
  } catch {
    return DEFAULT_PANE_STATE;
  }
}

export function savePaneState(state: PaneState, key: string = PANE_STATE_STORAGE_KEY): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(state));
  } catch {
    // storage blocked or full -- the layout still applies for this session.
  }
}

/** Drops the pane state saved under `key` (a deleted tab set's). */
export function forgetPaneState(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // storage blocked -- nothing was saved either.
  }
}
