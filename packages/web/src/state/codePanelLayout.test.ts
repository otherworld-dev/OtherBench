import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CODE_PANEL_LAYOUT as D,
  movedTerminal,
  pickTab,
  readCodePanelLayout,
  resolveHalves,
  sameTab,
  showTab,
  shownTerminal,
  type CodePanelLayout,
} from './codePanelLayout.js';
import type { CodePanelTab } from './storeTypes.js';

const ALL: CodePanelTab[] = ['issues', 'deck', 'wiki', 'links', 'notes', 'files', 'terminal', 'chat'];
const split = (over: Partial<CodePanelLayout> = {}): CodePanelLayout => ({ ...D, split: true, ...over });

describe('readCodePanelLayout', () => {
  it('gives the defaults for nothing, garbage or an array', () => {
    expect(readCodePanelLayout(null)).toEqual(D);
    expect(readCodePanelLayout('x')).toEqual(D);
    expect(readCodePanelLayout([1])).toEqual(D);
  });

  it('keeps good fields and defaults or clamps the rest', () => {
    expect(readCodePanelLayout({ lower: 'files', split: true, share: 5, terminal: 'chat', dockOpen: 'yes', dockHeight: 1 })).toEqual({
      lower: 'files',
      split: true,
      share: 0.8,
      terminal: 'chat',
      dockOpen: false,
      dockHeight: 6,
    });
    expect(readCodePanelLayout({ lower: 'nonsense', share: Number.NaN, terminal: 'elsewhere' })).toEqual(D);
  });
});

describe('resolveHalves', () => {
  it('shows no bottom half until it is opened', () => {
    expect(resolveHalves(ALL, 'files', D)).toEqual({ top: 'files', bottom: null });
  });

  it('shows the saved bottom tab, Terminal by default', () => {
    expect(resolveHalves(ALL, 'files', split())).toEqual({ top: 'files', bottom: 'terminal' });
  });

  it('never shows one tab in both halves', () => {
    expect(resolveHalves(ALL, 'terminal', split())).toEqual({ top: 'terminal', bottom: 'issues' });
  });

  it('falls back when the bottom tab is not there (terminals off, or the terminal under the chat)', () => {
    const noTerminal = ALL.filter((t) => t !== 'terminal');
    expect(resolveHalves(noTerminal, 'issues', split())).toEqual({ top: 'issues', bottom: 'deck' });
  });

  it('keeps the single panel fallbacks for the top', () => {
    expect(resolveHalves(['files', 'chat'], 'terminal', D).top).toBe('files');
    expect(resolveHalves(['issues', 'files', 'chat'], 'terminal', D).top).toBe('issues');
    expect(resolveHalves(['files', 'chat'], 'deck', D).top).toBe('files');
  });

  it('closes the bottom half when there is nothing else to show', () => {
    expect(resolveHalves(['files'], 'files', split())).toEqual({ top: 'files', bottom: null });
  });
});

describe('pickTab', () => {
  it('swaps when the other half shows the picked tab', () => {
    expect(pickTab('top', 'terminal', { top: 'files', bottom: 'terminal' })).toEqual({ top: 'terminal', bottom: 'files' });
    expect(pickTab('bottom', 'files', { top: 'files', bottom: 'terminal' })).toEqual({ top: 'terminal', bottom: 'files' });
  });

  it('changes only its own half otherwise', () => {
    expect(pickTab('top', 'deck', { top: 'files', bottom: 'terminal' })).toEqual({ top: 'deck', bottom: 'terminal' });
    expect(pickTab('bottom', 'deck', { top: 'files', bottom: 'terminal' })).toEqual({ top: 'files', bottom: 'deck' });
    expect(pickTab('top', 'deck', { top: 'files', bottom: null })).toEqual({ top: 'deck', bottom: null });
  });
});

describe('showTab', () => {
  it('leaves a tab the open bottom half shows where it is', () => {
    expect(showTab('issues', split({ lower: 'files' }), 'files')).toEqual({ top: 'issues', lower: 'files' });
  });

  it('opens a Nextcloud part in the bottom half when that holds the Nextcloud tab', () => {
    expect(showTab('issues', split({ lower: 'wiki' }), 'deck')).toEqual({ top: 'issues', lower: 'deck' });
  });

  it('shows it in the top half otherwise', () => {
    expect(showTab('issues', D, 'files')).toEqual({ top: 'files', lower: 'terminal' });
    expect(showTab('issues', { ...D, lower: 'files' }, 'files')).toEqual({ top: 'files', lower: 'files' });
    expect(showTab('wiki', split({ lower: 'deck' }), 'deck')).toEqual({ top: 'deck', lower: 'deck' });
  });
});

describe('the Nextcloud tab is one tab across its parts', () => {
  it('never shows two parts in the two halves', () => {
    expect(sameTab('deck', 'wiki')).toBe(true);
    expect(sameTab('deck', 'files')).toBe(false);
    expect(resolveHalves(['issues', 'deck', 'files'], 'wiki', split({ lower: 'deck' }))).toEqual({ top: 'wiki', bottom: 'issues' });
  });

  it('Issues and Git are one tab too, as Git takes Issues’ place', () => {
    expect(sameTab('issues', 'git')).toBe(true);
    expect(showTab('files', split({ lower: 'git' }), 'issues')).toEqual({ top: 'files', lower: 'issues' });
  });

  it('a swap carries the part that was open', () => {
    expect(pickTab('bottom', 'deck', { top: 'wiki', bottom: 'files' })).toEqual({ top: 'files', bottom: 'wiki' });
    expect(pickTab('top', 'deck', { top: 'wiki', bottom: 'files' })).toEqual({ top: 'wiki', bottom: 'files' });
  });
});

describe('movedTerminal', () => {
  it('moves it from the top half to under the chat, the top showing Files', () => {
    expect(movedTerminal('terminal', D, 'chat')).toEqual({ top: 'files', layout: { ...D, terminal: 'chat', dockOpen: true } });
  });

  it('shows Chat in the top when the bottom half has Files', () => {
    expect(movedTerminal('terminal', split({ lower: 'files' }), 'chat').top).toBe('chat');
  });

  it('closes the bottom half when the terminal leaves it', () => {
    expect(movedTerminal('issues', split(), 'chat')).toEqual({ top: 'issues', layout: { ...D, split: false, terminal: 'chat', dockOpen: true } });
  });

  it('reads a bottom tab the same as the top as stale: the terminal is in the top half', () => {
    expect(movedTerminal('terminal', split(), 'chat')).toEqual({ top: 'files', layout: split({ terminal: 'chat', dockOpen: true }) });
  });

  it('moves it into the bottom half, swapping with what that showed', () => {
    expect(movedTerminal('terminal', { ...D, lower: 'deck' }, 'bottom')).toEqual({ top: 'deck', layout: { ...D, split: true, lower: 'terminal' } });
    expect(movedTerminal('issues', { ...D, terminal: 'chat', dockOpen: true }, 'bottom')).toEqual({ top: 'issues', layout: { ...D, split: true, lower: 'terminal', dockOpen: true } });
  });

  it('moves it into the top half, swapping with the bottom', () => {
    expect(movedTerminal('issues', split(), 'top')).toEqual({ top: 'terminal', layout: split({ lower: 'issues' }) });
    expect(movedTerminal('issues', { ...D, terminal: 'chat', dockOpen: true }, 'top')).toEqual({ top: 'terminal', layout: { ...D, dockOpen: true } });
  });
});

describe('shownTerminal', () => {
  it('opens the strip under the chat when it lives there', () => {
    expect(shownTerminal('issues', { ...D, terminal: 'chat' })).toEqual({ top: 'issues', layout: { ...D, terminal: 'chat', dockOpen: true } });
  });

  it('leaves a half that shows it alone', () => {
    expect(shownTerminal('issues', split())).toEqual({ top: 'issues', layout: split() });
    expect(shownTerminal('terminal', D)).toEqual({ top: 'terminal', layout: D });
  });

  it('shows it in the top half otherwise', () => {
    expect(shownTerminal('issues', D)).toEqual({ top: 'terminal', layout: D });
  });
});
