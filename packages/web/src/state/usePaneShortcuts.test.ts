import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PANE_STATE } from './panes.js';
import { useOtherBenchStore } from './store.js';
import { usePaneShortcuts } from './usePaneShortcuts.js';

const press = (init: KeyboardEventInit): boolean => window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

let unmount: () => void = () => {};

/** `ids` as tabs, the last on show in the one pane. */
function openTabs(...ids: string[]): void {
  useOtherBenchStore.setState({ paneState: { ...DEFAULT_PANE_STATE, tabs: ids, panes: [ids.at(-1)!] }, activeChatId: ids.at(-1)! });
}

beforeEach(() => {
  window.localStorage.clear();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({ paneState: DEFAULT_PANE_STATE, activeChatId: null });
  openTabs('a', 'b', 'c');
});

afterEach(() => unmount());

describe('usePaneShortcuts (#824)', () => {
  it('Ctrl+Tab and Ctrl+Shift+Tab cycle through the tabs, wrapping round', () => {
    ({ unmount } = renderHook(() => usePaneShortcuts(false)));
    useOtherBenchStore.getState().setActiveChatId('c');
    press({ key: 'Tab', ctrlKey: true });
    expect(useOtherBenchStore.getState().activeChatId).toBe('a');
    press({ key: 'Tab', ctrlKey: true, shiftKey: true });
    expect(useOtherBenchStore.getState().activeChatId).toBe('c');
  });

  it('Ctrl+2 or Alt+2 focuses pane 2; Ctrl+Shift+Enter maximises and restores', () => {
    ({ unmount } = renderHook(() => usePaneShortcuts(false)));
    useOtherBenchStore.getState().setLayout('columns-3');
    expect(press({ key: '2', code: 'Digit2', ctrlKey: true })).toBe(false);
    expect(useOtherBenchStore.getState().paneState.focusedPane).toBe(1);
    press({ key: '3', code: 'Digit3', altKey: true });
    expect(useOtherBenchStore.getState().paneState.focusedPane).toBe(2);
    press({ key: 'Enter', ctrlKey: true, shiftKey: true });
    expect(useOtherBenchStore.getState().paneState.maximised).toBe(true);
    press({ key: 'Enter', ctrlKey: true, shiftKey: true });
    expect(useOtherBenchStore.getState().paneState.maximised).toBe(false);
  });

  it('leaves the keys alone with one pane, a pane that does not exist, or a narrow window', () => {
    ({ unmount } = renderHook(() => usePaneShortcuts(false)));
    expect(press({ key: '2', code: 'Digit2', ctrlKey: true })).toBe(true);
    useOtherBenchStore.getState().setLayout('columns-2');
    expect(press({ key: '4', code: 'Digit4', ctrlKey: true })).toBe(true);
    unmount();
    ({ unmount } = renderHook(() => usePaneShortcuts(true)));
    expect(press({ key: '2', code: 'Digit2', ctrlKey: true })).toBe(true);
    expect(press({ key: 'Enter', ctrlKey: true, shiftKey: true })).toBe(true);
  });

  it('inside the terminal, Alt+digit and Ctrl+Shift+Enter are left to the shell; Ctrl+digit still focuses a pane', () => {
    ({ unmount } = renderHook(() => usePaneShortcuts(false)));
    useOtherBenchStore.getState().setLayout('columns-3');
    const terminal = document.createElement('div');
    terminal.setAttribute('data-terminal', '');
    const input = document.createElement('textarea');
    terminal.appendChild(input);
    document.body.appendChild(terminal);
    const pressIn = (init: KeyboardEventInit): boolean => input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    expect(pressIn({ key: '3', code: 'Digit3', altKey: true })).toBe(true);
    expect(useOtherBenchStore.getState().paneState.focusedPane).toBe(0);
    expect(pressIn({ key: 'Enter', ctrlKey: true, shiftKey: true })).toBe(true);
    expect(useOtherBenchStore.getState().paneState.maximised).toBe(false);
    expect(pressIn({ key: '2', code: 'Digit2', ctrlKey: true })).toBe(false);
    expect(useOtherBenchStore.getState().paneState.focusedPane).toBe(1);
    terminal.remove();
  });

  it('Ctrl+B folds the sidebar and brings it back, narrow too, but not from inside the terminal', () => {
    ({ unmount } = renderHook(() => usePaneShortcuts(true)));
    expect(press({ key: 'b', code: 'KeyB', ctrlKey: true })).toBe(false);
    expect(useOtherBenchStore.getState().sidebarCollapsed).toBe(true);
    press({ key: 'b', code: 'KeyB', ctrlKey: true });
    expect(useOtherBenchStore.getState().sidebarCollapsed).toBe(false);
    expect(press({ key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true })).toBe(true);
    const terminal = document.createElement('div');
    terminal.setAttribute('data-terminal', '');
    document.body.appendChild(terminal);
    expect(terminal.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'b', code: 'KeyB', ctrlKey: true }))).toBe(true);
    expect(useOtherBenchStore.getState().sidebarCollapsed).toBe(false);
    terminal.remove();
  });
});

