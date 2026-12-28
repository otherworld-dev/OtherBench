import { cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { useToasts } from '../lib/toasts.js';
import { PhoneBar } from '../panes/PhoneBar.js';
import { useReadingChatIds } from '../state/chatStatus.js';
import { useOtherBenchStore } from '../state/store.js';
import { PhoneTabsView } from './PhoneTabsView.js';

vi.mock('../state/api.js', () => ({ api: { chats: { create: vi.fn() } } }));
import { api } from '../state/api.js';

function chat(id: string, over: Partial<Chat> = {}): Chat {
  return {
    id, title: `Chat ${id}`, profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-self', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null, autoMode: false,
    projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}
const doneHead = { role: 'assistant', status: 'complete', createdAt: 1, finishedAt: 1, agentStatus: { done: true, left: [] } } as unknown as Chat['head'];
const app = { id: 'a', name: 'Budget', open: true } as App;
const s = () => useOtherBenchStore.getState();
const row = (id: string): HTMLElement => screen.getByTestId(`phone-tab-${id}`);

function swipe(el: HTMLElement, dx: number, dy = 0): void {
  const at = (x: number, y: number) => [{ identifier: 0, target: el, clientX: x, clientY: y } as unknown as Touch];
  fireEvent.touchStart(el, { touches: at(200, 100), changedTouches: at(200, 100) });
  fireEvent.touchMove(el, { touches: at(200 + dx, 100 + dy), changedTouches: at(200 + dx, 100 + dy) });
  fireEvent.touchEnd(el, { touches: [], changedTouches: at(200 + dx, 100 + dy) });
}

const original = window.matchMedia;
beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: true, media, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  window.localStorage.clear();
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useToasts.setState({ toasts: [] });
  useOtherBenchStore.setState({
    chats: [chat('p1'), chat('p2', { head: doneHead }), chat('c1', { appId: 'a' }), chat('c2', { appId: 'a', head: doneHead })],
    apps: [app],
    profiles: [{ id: 'p', isDefault: true, archivedAt: null } as never],
  });
  for (const id of ['p1', 'p2', 'c1', 'c2']) s().setActiveChatId(id);
  s().setActiveChatId('c1');
});
afterEach(() => {
  cleanup();
  window.matchMedia = original;
});

describe('the Tabs screen', () => {
  it("lists Chat's and Code's tabs under their names, with the open one marked and Done ones faded in Code", () => {
    render(<PhoneTabsView onClose={() => {}} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('4 tabs');
    expect(within(screen.getByRole('region', { name: 'Chat' })).getAllByRole('listitem')).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'Code' })).getAllByRole('listitem')).toHaveLength(2);
    expect(row('c1')).toHaveAttribute('data-active');
    expect(row('c1')).toHaveTextContent('Budget');
    expect(row('c2')).toHaveTextContent('Done');
    expect(row('c2')).toHaveAttribute('data-done');
    expect(row('p2')).not.toHaveAttribute('data-done');
  });

  it('goes to a tapped tab, on whichever side it lives', async () => {
    render(<PhoneTabsView onClose={() => {}} />);
    s().setPhoneTabsOpen(true);
    await userEvent.click(within(row('p1')).getByRole('button', { name: /^(?!Close).*Chat p1$/ }));
    expect([s().mode, s().activeChatId, s().phoneTabsOpen]).toEqual(['chat', 'p1', false]);
  });

  it('closes a tab by its ✕ or a long enough sideways swipe, not by a short or an up-and-down one', async () => {
    render(<PhoneTabsView onClose={() => {}} />);
    swipe(row('p1'), 60);
    swipe(row('p1'), 120, 300);
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    swipe(row('p1'), -140);
    expect(screen.queryByTestId('phone-tab-p1')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Close tab Chat c2' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('closes the Done tabs, or all of them, with one Undo', async () => {
    const user = userEvent.setup();
    render(<PhoneTabsView onClose={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Tab options' }));
    await user.click(screen.getByRole('menuitem', { name: 'Close Done tabs' }));
    expect(screen.getAllByRole('listitem').map((l) => l.dataset.testid)).toEqual(['phone-tab-p1', 'phone-tab-c1']);
    expect(useToasts.getState().toasts.at(-1)).toMatchObject({ text: 'Closed 2 tabs.', action: { label: 'Undo' } });
    await user.click(screen.getByRole('button', { name: 'Tab options' }));
    await user.click(screen.getByRole('menuitem', { name: 'Close all tabs' }));
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it("starts a new chat in the open chat's app, and a plain one outside an app", async () => {
    vi.mocked(api.chats.create).mockResolvedValueOnce(chat('c9', { appId: 'a' }) as never).mockResolvedValueOnce(chat('p9') as never);
    render(<PhoneTabsView onClose={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'New chat in Budget' }));
    expect(api.chats.create).toHaveBeenLastCalledWith({ appId: 'a' });
    await vi.waitFor(() => expect(s().activeChatId).toBe('c9'));
    s().setActiveChatId('p1');
    await userEvent.click(await screen.findByRole('button', { name: 'New chat' }));
    expect(api.chats.create).toHaveBeenLastCalledWith({ profileId: 'p' });
    await vi.waitFor(() => expect(s().paneState.tabs).toContain('p9'));
  });

  it('counts nothing as being read while it covers the chat', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { result, rerender } = renderHook(() => useReadingChatIds(true));
    expect([...result.current]).toEqual(['c1']);
    s().setPhoneTabsOpen(true);
    rerender();
    expect(result.current.size).toBe(0);
  });
});

describe('the top bar', () => {
  it('names the open chat and its app, and counts the tabs', () => {
    render(<PhoneBar onOpenDrawer={() => {}} />);
    expect(screen.getByTestId('phone-title')).toHaveTextContent('BudgetChat c1');
    expect(screen.getByRole('button', { name: '4 open tabs' })).toBeInTheDocument();
  });

  it('a swipe goes along the tabs and stops at each end', () => {
    render(<PhoneBar onOpenDrawer={() => {}} />);
    const go = (dx: number): string | null => {
      swipe(screen.getByTestId('phone-title'), dx);
      return s().activeChatId;
    };
    expect(go(-80)).toBe('c2');
    expect(go(-80)).toBe('c2');
    expect(go(80)).toBe('c1');
    expect(go(80)).toBe('p2');
    expect(go(20)).toBe('p2');
    expect(go(80)).toBe('p1');
    expect(go(80)).toBe('p1');
  });
});
