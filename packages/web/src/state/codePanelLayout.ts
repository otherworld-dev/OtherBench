import { isNextcloudPart, type CodePanelTab } from './storeTypes.js';

/**
 * How Code mode's right panel is laid out (spec 2026-12-08-terminal-placement-design): an optional bottom half
 * with a tab of its own, and where the terminal lives, in the panel or in a strip under the chat. The top half's
 * tab stays `codePanelTab`. Pure rules here; the store holds the state and remembers it per browser.
 */

/** Where the terminal lives: one of the panel's halves, or the strip under the chat. */
export type TerminalPlace = 'panel' | 'chat';
/** Where the terminal's Move menu can send it. */
export type TerminalMove = 'top' | 'bottom' | 'chat';

export interface CodePanelLayout {
  /** The bottom half's tab. */
  lower: CodePanelTab;
  /** Whether the bottom half shows. */
  split: boolean;
  /** The top half's share of the panel's height. */
  share: number;
  terminal: TerminalPlace;
  /** Whether the strip under the chat shows (only while the terminal lives there). */
  dockOpen: boolean;
  /** The strip under the chat's height, in rem; the screen caps it further. */
  dockHeight: number;
}

export const SHARE_MIN = 0.2;
export const SHARE_MAX = 0.8;
export const DOCK_HEIGHT_MIN = 6;
export const DOCK_HEIGHT_MAX = 60;

export const DEFAULT_CODE_PANEL_LAYOUT: CodePanelLayout = { lower: 'terminal', split: false, share: 0.5, terminal: 'panel', dockOpen: false, dockHeight: 16 };

const TABS: readonly CodePanelTab[] = ['agenda', 'git', 'issues', 'deck', 'wiki', 'links', 'notes', 'files', 'chat', 'terminal'];

export function isCodePanelTab(value: unknown): value is CodePanelTab {
  return typeof value === 'string' && (TABS as readonly string[]).includes(value);
}

export function clampShare(n: number): number {
  return Number.isFinite(n) ? Math.min(SHARE_MAX, Math.max(SHARE_MIN, n)) : DEFAULT_CODE_PANEL_LAYOUT.share;
}

export function clampDockHeight(n: number): number {
  return Number.isFinite(n) ? Math.min(DOCK_HEIGHT_MAX, Math.max(DOCK_HEIGHT_MIN, n)) : DEFAULT_CODE_PANEL_LAYOUT.dockHeight;
}

/** A stored layout, each field checked on its own: anything missing or malformed takes its default. */
export function readCodePanelLayout(raw: unknown): CodePanelLayout {
  const d = DEFAULT_CODE_PANEL_LAYOUT;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  return {
    lower: isCodePanelTab(r.lower) ? r.lower : d.lower,
    split: typeof r.split === 'boolean' ? r.split : d.split,
    share: typeof r.share === 'number' ? clampShare(r.share) : d.share,
    terminal: r.terminal === 'chat' || r.terminal === 'panel' ? r.terminal : d.terminal,
    dockOpen: typeof r.dockOpen === 'boolean' ? r.dockOpen : d.dockOpen,
    dockHeight: typeof r.dockHeight === 'number' ? clampDockHeight(r.dockHeight) : d.dockHeight,
  };
}

/**
 * The tab each half shows, from the tabs this panel has now (`available`, in strip order): the saved one when it is
 * there, and never the same tab twice. A top tab that isn't there falls back as the single panel always did: a saved
 * Terminal (before terminals are known) to the first tab, anything else to Files. The bottom half falls back to the
 * first tab the top isn't showing, and is closed (null) when there is none.
 */
export function resolveHalves(available: readonly CodePanelTab[], top: CodePanelTab, layout: CodePanelLayout): { top: CodePanelTab; bottom: CodePanelTab | null } {
  const has = (t: CodePanelTab): boolean => available.some((a) => sameTab(a, t));
  const shownTop: CodePanelTab = has(top) ? top : top === 'terminal' ? (available[0] ?? 'files') : 'files';
  if (!layout.split) return { top: shownTop, bottom: null };
  const bottom = has(layout.lower) && !sameTab(layout.lower, shownTop) ? layout.lower : (available.find((t) => !sameTab(t, shownTop)) ?? null);
  return { top: shownTop, bottom };
}

/**
 * Whether two tabs are one strip tab: Deck, Wiki and Links are parts of the one Nextcloud tab (spec
 * 2026-12-08-nextcloud-tab-design), so the halves never show two parts of it at once; and Issues and Git are one,
 * as the Git tab takes Issues' place while it is on (spec 2026-12-08-git-tab-design).
 */
export function sameTab(a: CodePanelTab, b: CodePanelTab): boolean {
  return a === b || (isNextcloudPart(a) && isNextcloudPart(b)) || (ISSUES_OR_GIT.has(a) && ISSUES_OR_GIT.has(b));
}

const ISSUES_OR_GIT: ReadonlySet<CodePanelTab> = new Set(['issues', 'git']);

/**
 * A tab picked in one half's strip: when the other half shows it, the two swap, each taking what the other showed
 * (so the Nextcloud tab keeps its part); picked again in its own half, it stays as it is.
 */
export function pickTab(half: 'top' | 'bottom', tab: CodePanelTab, shown: { top: CodePanelTab; bottom: CodePanelTab | null }): { top: CodePanelTab; bottom: CodePanelTab | null } {
  const { top, bottom } = shown;
  if (half === 'top') {
    if (sameTab(tab, top)) return shown;
    return bottom !== null && sameTab(tab, bottom) ? { top: bottom, bottom: top } : { top: tab, bottom };
  }
  if (bottom !== null && sameTab(tab, bottom)) return shown;
  return sameTab(tab, top) ? { top: bottom ?? top, bottom: top } : { top, bottom: tab };
}

/**
 * What `setCodePanelTab(tab)` shows from outside the panel (the git bar, the Overview, a Deck card): in the open
 * bottom half when that has the tab (a Deck card opens there when the bottom half holds the Nextcloud tab), else in
 * the top half.
 */
export function showTab(top: CodePanelTab, layout: CodePanelLayout, tab: CodePanelTab): { top: CodePanelTab; lower: CodePanelTab } {
  return layout.split && sameTab(layout.lower, tab) && !sameTab(top, tab) ? { top, lower: tab } : { top: tab, lower: layout.lower };
}

/**
 * The terminal sent somewhere by its Move menu. Out of the top half, the top shows Files (Chat when the bottom has
 * Files); out of the bottom half, the bottom half closes; into a half, whatever that half showed swaps with it.
 */
export function movedTerminal(top: CodePanelTab, layout: CodePanelLayout, to: TerminalMove): { top: CodePanelTab; layout: CodePanelLayout } {
  // A bottom tab the same as the top is stale (the half shows another, resolveHalves): the terminal is in the top then.
  const inBottom = layout.split && layout.lower === 'terminal' && top !== 'terminal';
  if (to === 'chat') {
    const bottomStays = layout.split && !inBottom ? layout.lower : null;
    const nextTop: CodePanelTab = top !== 'terminal' ? top : bottomStays === 'files' ? 'chat' : 'files';
    return { top: nextTop, layout: { ...layout, terminal: 'chat', dockOpen: true, split: inBottom ? false : layout.split } };
  }
  if (to === 'top') {
    const lower = inBottom ? top : layout.lower;
    return { top: 'terminal', layout: { ...layout, terminal: 'panel', lower } };
  }
  const nextTop: CodePanelTab = top === 'terminal' ? (layout.lower !== 'terminal' ? layout.lower : 'files') : top;
  return { top: nextTop, layout: { ...layout, terminal: 'panel', split: true, lower: 'terminal' } };
}

/** Ctrl+`: the terminal shown where it lives. Under the chat that opens the strip; in the panel, the top half shows it unless a half already does. */
export function shownTerminal(top: CodePanelTab, layout: CodePanelLayout): { top: CodePanelTab; layout: CodePanelLayout } {
  if (layout.terminal === 'chat') return layout.dockOpen ? { top, layout } : { top, layout: { ...layout, dockOpen: true } };
  if (top === 'terminal' || (layout.split && layout.lower === 'terminal')) return { top, layout };
  return { top: 'terminal', layout };
}
