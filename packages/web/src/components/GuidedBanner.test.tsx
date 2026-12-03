import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import { GuidedBanner } from './GuidedBanner.js';
import { useOtherBenchStore } from '../state/store.js';

const chat = (guided: Chat['guided']): Chat => ({ id: 'c1', title: 'VAT fixes', guided }) as unknown as Chat;

afterEach(cleanup);

describe('GuidedBanner', () => {
  it('names the add-on that made a guided chat and what the chat cannot do', () => {
    render(<GuidedBanner chat={chat({ addonId: 'helper', addonName: 'Helper', endedReason: null, here: true })} />);
    expect(screen.getByTestId('guided-banner').textContent).toMatch(/Guided by Helper\..*only that add-on's own tools: no files, commands, web, browser or other chats/);
  });

  it('says the app is only where it is listed, when it is in one', () => {
    render(<GuidedBanner chat={{ ...chat({ addonId: 'helper', addonName: 'Helper', endedReason: null, here: true }), appId: 'a' }} />);
    expect(screen.getByTestId('guided-banner').textContent).toMatch(/only where it is listed: it has none of its folder, tools, notes or instructions/);
  });

  it('says why once its add-on ended it', () => {
    render(<GuidedBanner chat={chat({ addonId: 'helper', addonName: 'Helper', endedReason: 'it was taken back.', here: true })} />);
    expect(screen.getByTestId('guided-ended').textContent).toBe('This guided chat from Helper has ended: it was taken back.');
    expect(screen.queryByTestId('guided-banner')).toBeNull();
  });

  it('says a guided chat from another machine runs there, and that what is sent here goes to it', () => {
    useOtherBenchStore.setState({ machines: { self: { id: 'laptop', name: 'Laptop' }, peers: [{ nodeId: 'pc', name: 'PC' }] } as never });
    render(<GuidedBanner chat={{ ...chat({ addonId: 'helper', addonName: 'helper', endedReason: null, here: false }), runsOn: 'pc' }} />);
    expect(screen.getByTestId('guided-elsewhere').textContent).toBe("This is a guided chat from helper, made on PC. It runs there: what you send here goes to it and is answered there, with its tools. It can't be moved here.");
    expect(screen.queryByTestId('guided-banner')).toBeNull();
  });

  it('shows nothing on any other chat', () => {
    const { container } = render(<GuidedBanner chat={chat(undefined)} />);
    expect(container.innerHTML).toBe('');
  });
});
