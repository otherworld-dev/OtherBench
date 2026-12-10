import { describe, expect, it } from 'vitest';
import {
  closeTab,
  cornerPane,
  DEFAULT_PANE_STATE,
  dropTabInPane,
  moveTabToward,
  neighbourPane,
  openTab,
  paneTabs,
  setLayout,
  showAsTab,
  showChat,
  tabMoves,
  tabPane,
  type PaneState,
} from './panes.js';

/** Spec 2026-12-10-pane-tabs-design: each pane has its own strip of tabs, and a tab can be moved to the pane beside it. */
const state = (over: Partial<PaneState> = {}): PaneState => ({ ...DEFAULT_PANE_STATE, ...over });

/** Two side by side: a and b in the left pane (a on show), c and d in the right (c on show). */
const two = (over: Partial<PaneState> = {}): PaneState =>
  state({ layout: 'columns-2', tabs: ['a', 'b', 'c', 'd'], tabPanes: { a: 0, b: 0, c: 1, d: 1 }, panes: ['a', 'c'], focusedPane: 0, ...over });

describe('tabs belong to a pane', () => {
  it("a pane's strip holds its own tabs; a tab on show is the showing pane's; one with no pane is the focused pane's", () => {
    const s = two();
    expect(paneTabs(s, 0)).toEqual(['a', 'b']);
    expect(paneTabs(s, 1)).toEqual(['c', 'd']);
    // A layout saved before panes had tabs: the shown ones go with their panes, the rest with focus.
    const old = state({ layout: 'columns-2', tabs: ['a', 'b', 'c'], panes: ['a', 'c'], focusedPane: 1 });
    expect([tabPane(old, 'a'), tabPane(old, 'b'), tabPane(old, 'c')]).toEqual([0, 1, 1]);
  });

  it("opening a tab from the sidebar shows it in its own pane, unless that pane is pinned", () => {
    expect(showChat(two(), 'd')).toMatchObject({ panes: ['a', 'd'], focusedPane: 1 });
    const pinned = showChat(two({ pinned: [1] }), 'd');
    expect(pinned).toMatchObject({ panes: ['d', 'c'], focusedPane: 0 });
    // It goes with the chat to the pane it landed in.
    expect(paneTabs(pinned, 0)).toEqual(['a', 'b', 'd']);
  });

  it('a chat that is not a tab still fills the focused pane, and stays out of the tabs', () => {
    const s = showChat(two({ focusedPane: 1 }), 'x');
    expect(s).toMatchObject({ panes: ['a', 'x'], tabs: ['a', 'b', 'c', 'd'] });
    // c, no longer on show, stays in the right pane rather than following focus.
    expect(paneTabs(focusLeft(s), 1)).toEqual(['c', 'd']);
  });

  it('a new tab joins the pane it lands in', () => {
    const opened = openTab(two(), 'e');
    expect(opened.panes).toEqual(['a', 'e']);
    expect(paneTabs(opened, 1)).toEqual(['c', 'd', 'e']);
    const shown = showAsTab(two(), 'f');
    expect(shown.panes).toEqual(['f', 'c']);
    expect(paneTabs(shown, 0)).toEqual(['a', 'b', 'f']);
  });

  it('closing a tab on show brings up the next tab of the same pane, never another pane’s', () => {
    expect(closeTab(two(), 'a').panes).toEqual(['b', 'c']);
    const lone = state({ layout: 'columns-2', tabs: ['a', 'c', 'd'], tabPanes: { a: 0, c: 1, d: 1 }, panes: ['a', 'c'] });
    expect(closeTab(lone, 'a').panes).toEqual([null, 'c']);
    // The one before when it was last.
    expect(closeTab(two({ panes: ['b', 'c'] }), 'b').panes).toEqual(['a', 'c']);
  });

  it("a layout with fewer panes hands the panes' tabs that go to the last one left", () => {
    const s = setLayout(two(), 'single');
    expect(s.panes).toEqual(['a']);
    expect(paneTabs(s, 0)).toEqual(['a', 'b', 'c', 'd']);
    const grid = state({ layout: 'grid-4', tabs: ['a', 'b', 'c', 'd'], panes: ['a', 'b', 'c', 'd'] });
    const three = setLayout(grid, 'columns-3');
    expect(three.panes).toEqual(['a', 'b', 'c']);
    expect(paneTabs(three, 2)).toEqual(['c', 'd']);
  });

  it('a new empty pane shows one of its own tabs first', () => {
    const s = setLayout(state({ tabs: ['a', 'b'], tabPanes: { a: 0, b: 0 }, panes: ['a'] }), 'columns-2');
    expect(s.panes).toEqual(['a', 'b']);
    expect(paneTabs(s, 1)).toEqual(['b']);
  });
});

function focusLeft(s: PaneState): PaneState {
  return { ...s, focusedPane: 0 };
}

describe('moving a tab to another pane', () => {
  it('finds the pane on each side from the layout', () => {
    const grid = state({ layout: 'grid-4', panes: [null, null, null, null] });
    expect(neighbourPane(grid, 0, 'right')).toBe(1);
    expect(neighbourPane(grid, 0, 'down')).toBe(2);
    expect(neighbourPane(grid, 3, 'up')).toBe(1);
    expect(neighbourPane(grid, 3, 'left')).toBe(2);
    expect(neighbourPane(grid, 0, 'left')).toBeNull();
    const big = state({ layout: 'main-right-2', panes: [null, null, null] });
    expect(neighbourPane(big, 0, 'right')).toBe(1);
    expect(neighbourPane(big, 2, 'left')).toBe(0);
    expect(neighbourPane(big, 1, 'down')).toBe(2);
  });

  it('offers a move for each side with a pane, and right or down from a lone pane', () => {
    expect(tabMoves(two(), 'b')).toEqual(['right']);
    expect(tabMoves(two(), 'd')).toEqual(['left']);
    expect(tabMoves(state({ tabs: ['a'], panes: ['a'] }), 'a')).toEqual(['right', 'down']);
    expect(tabMoves(two(), 'nowhere')).toEqual([]);
  });

  it('a tab on show moves right: its old pane shows its next tab, the new pane shows it and takes focus', () => {
    const s = moveTabToward(two(), 'a', 'right');
    expect(s).toMatchObject({ panes: ['b', 'a'], focusedPane: 1 });
    expect(paneTabs(s, 0)).toEqual(['b']);
    expect(paneTabs(s, 1)).toEqual(['a', 'c', 'd']);
  });

  it('a tab out of sight moves without disturbing its old pane', () => {
    const s = moveTabToward(two(), 'd', 'left');
    expect(s).toMatchObject({ panes: ['d', 'c'], focusedPane: 0 });
    expect(paneTabs(s, 1)).toEqual(['c']);
  });

  it('the last tab moving out leaves its pane empty, and its pin goes', () => {
    const s = moveTabToward(state({ layout: 'columns-2', tabs: ['a', 'c'], tabPanes: { a: 0, c: 1 }, panes: ['a', 'c'], pinned: [0] }), 'a', 'right');
    expect(s).toMatchObject({ panes: [null, 'a'], pinned: [] });
  });

  it('moves into a pinned pane, as dragging there does', () => {
    expect(moveTabToward(two({ pinned: [1] }), 'b', 'right')).toMatchObject({ panes: ['a', 'b'], pinned: [1] });
  });

  it('from a lone pane, right or down splits the chat area and moves the tab into the new pane', () => {
    const lone = state({ tabs: ['a', 'b'], tabPanes: { a: 0, b: 0 }, panes: ['a'] });
    const right = moveTabToward(lone, 'a', 'right');
    expect(right).toMatchObject({ layout: 'columns-2', panes: ['b', 'a'], focusedPane: 1 });
    const down = moveTabToward(lone, 'b', 'down');
    expect(down).toMatchObject({ layout: 'rows-2', panes: ['a', 'b'], focusedPane: 1 });
    expect(moveTabToward(lone, 'a', 'left')).toBe(lone);
  });

  it('a chat on show without a tab becomes a tab of the pane it moves to', () => {
    const s = moveTabToward(two({ panes: ['x', 'c'] }), 'x', 'right');
    // Its old pane goes back to its last tab.
    expect(s.panes).toEqual(['b', 'x']);
    expect(paneTabs(s, 1)).toEqual(['c', 'd', 'x']);
  });

  it('a tab dropped on another pane’s strip joins it where it was dropped', () => {
    const s = dropTabInPane(two(), 1, 'b', 'd');
    expect(s.tabs).toEqual(['a', 'c', 'b', 'd']);
    expect(paneTabs(s, 1)).toEqual(['c', 'b', 'd']);
    expect(s).toMatchObject({ panes: ['a', 'b'], focusedPane: 1 });
    // A chat dragged in from the sidebar becomes a tab there.
    expect(paneTabs(dropTabInPane(two(), 0, 'new', null), 0)).toEqual(['a', 'b', 'new']);
  });

  it('the layout picker sits in the top-right pane', () => {
    expect(cornerPane('single')).toBe(0);
    expect(cornerPane('columns-2')).toBe(1);
    expect(cornerPane('rows-2')).toBe(0);
    expect(cornerPane('columns-3')).toBe(2);
    expect(cornerPane('main-right-2')).toBe(1);
    expect(cornerPane('grid-4')).toBe(1);
  });
});
