import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';

vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return { ...actual, api: { chats: { patch: vi.fn() } } };
});

import { api, type PeersOverview } from '../state/api.js';
import { alsoActive, machineName, remoteUnreachable, remoteVersionMismatch, streamStatusText } from '../state/machines.js';
import { useOtherBenchStore } from '../state/store.js';
import { UnreachableBanner } from './UnreachableBanner.js';

function chat(over: Partial<Chat> = {}): Chat {
  return {
    id: 'c', title: 'T', profileId: 'p', headMessageId: null, workspace: null, runsOn: 'node-pc', workspaceRoot: null, pinned: false, projectPinned: false, unread: false, archivedAt: null,
    autoMode: false, projectId: null, appId: null, memoryCursor: null, memoryExcluded: false, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
  };
}

function machines(status: 'reachable' | 'unreachable' | 'unknown'): PeersOverview {
  return {
    self: { id: 'node-laptop', name: 'Laptop', fingerprint: 'AAAA' },
    listening: { running: true, addresses: [] },
    peers: [{ nodeId: 'node-pc', name: 'PC', fingerprint: 'f', addresses: [], platform: 'win32', lastSeenAt: null, lastSyncSeq: 0, pairedAt: 1, status, since: 0, lastSyncedAt: null, syncError: null }],
  };
}

beforeEach(() => {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  vi.mocked(api.chats.patch).mockReset();
});

afterEach(cleanup);

describe('where a chat runs', () => {
  it('names machines, and tells an unreachable or unpaired one from a reachable one', () => {
    const m = machines('unreachable');
    expect(machineName(m, 'node-pc')).toBe('PC');
    expect(machineName(m, 'node-laptop')).toBe('Laptop');
    expect(machineName(m, 'node-gone')).toBe('a machine no longer paired');
    expect(remoteUnreachable(m, chat())).toBe(true);
    expect(remoteUnreachable(machines('reachable'), chat())).toBe(false);
    expect(remoteUnreachable(machines('unknown'), chat())).toBe(false);
    expect(remoteUnreachable(m, chat({ runsOn: 'node-laptop' }))).toBe(false);
    expect(remoteUnreachable(m, chat({ runsOn: 'node-gone' }))).toBe(true);
  });

  it("says the chat's machine isn't reachable instead of connecting or reconnecting to it, and otherwise how its stream is doing", () => {
    expect(streamStatusText('reconnecting', chat(), machines('unreachable'))).toBe("PC isn't reachable");
    expect(streamStatusText('connecting', chat(), machines('unreachable'))).toBe("PC isn't reachable");
    expect(streamStatusText('reconnecting', chat(), machines('reachable'))).toBe('Reconnecting…');
    expect(streamStatusText('connecting', chat({ runsOn: 'node-laptop' }), machines('unreachable'))).toBe('Connecting…');
    expect(streamStatusText('open', chat(), machines('reachable'))).toBe('');
    expect(streamStatusText('reconnecting', chat(), null)).toBe('Reconnecting…');
  });

  it("finds another machine's running replies in this chat's folder: same location and subfolder, other chats only, while it's reachable", () => {
    const nc = (subpath: string) => ({ kind: 'location' as const, locationId: 'nc', subpath });
    const here = chat({ id: 'here', workspace: nc('Testing') });
    const chats = [
      here,
      chat({ id: 'same-folder', title: 'Refactor', workspace: nc('Testing') }),
      chat({ id: 'other-folder', title: 'Notes', workspace: nc('Elsewhere') }),
      chat({ id: 'machine-bound', title: 'Local', workspace: { kind: 'machine', nodeId: 'node-pc', root: 'E:\\Nextcloud\\Testing' } }),
    ];
    const withActive = (status: 'reachable' | 'unreachable', activeChats: string[]): PeersOverview => {
      const m = machines(status);
      return { ...m, peers: m.peers.map((p) => ({ ...p, activeChats })) };
    };
    const busy = ['here', 'same-folder', 'other-folder', 'machine-bound'];

    expect(alsoActive(withActive('reachable', busy), chats, here)).toEqual([{ machine: 'PC', chatId: 'same-folder', title: 'Refactor' }]);
    expect(alsoActive(withActive('unreachable', busy), chats, here)).toEqual([]);
    expect(alsoActive(withActive('reachable', busy), chats, chat({ id: 'nowhere', workspace: null }))).toEqual([]);
    expect(alsoActive(machines('reachable'), chats, here)).toEqual([]);
  });
});

/** The PC, reachable, on a newer version than this machine. */
function mismatched(): PeersOverview {
  const m = machines('reachable');
  const message = 'PC runs a different version of OtherBench (0.3.0; this machine 0.2.0). Update Laptop to sync.';
  return { ...m, peers: m.peers.map((p) => ({ ...p, syncError: message, versionMismatch: { peerAppVersion: '0.3.0', peerSchemaVersion: 53, peerProtocolVersion: 3, thisMachineOlder: true, at: 1 } })) };
}

describe('a chat on a machine that runs another version', () => {
  it('is told apart, in the words the server gives, and only for a chat that runs there', () => {
    expect(remoteVersionMismatch(mismatched(), chat())).toBe('PC runs a different version of OtherBench (0.3.0; this machine 0.2.0). Update Laptop to sync.');
    expect(remoteVersionMismatch(mismatched(), chat({ runsOn: 'node-laptop' }))).toBeNull();
    expect(remoteVersionMismatch(machines('reachable'), chat())).toBeNull();
    expect(remoteVersionMismatch(null, chat())).toBeNull();
    // An older server gives the mismatch without words.
    const wordless = mismatched();
    wordless.peers[0]!.syncError = null;
    expect(remoteVersionMismatch(wordless, chat())).toBe('PC runs a different version of OtherBench. Update Laptop to use this chat.');
  });

  it('says so in the header rather than connecting forever, and unreachable still comes first', () => {
    expect(streamStatusText('reconnecting', chat(), mismatched())).toBe('PC runs a different version');
    expect(streamStatusText('reconnecting', chat({ runsOn: 'node-laptop' }), mismatched())).toBe('Reconnecting…');
    const away = mismatched();
    away.peers[0]!.status = 'unreachable';
    expect(streamStatusText('reconnecting', chat(), away)).toBe("PC isn't reachable");
  });

  it('shows the reason above the message box, with Run here', async () => {
    useOtherBenchStore.setState({ machines: mismatched(), chats: [chat()] });
    vi.mocked(api.chats.patch).mockResolvedValue(chat({ runsOn: 'node-laptop' }));
    render(<UnreachableBanner chat={chat()} />);
    expect(screen.queryByTestId('unreachable-banner')).toBeNull();
    expect(screen.getByTestId('version-mismatch-banner')).toHaveTextContent('PC runs a different version of OtherBench (0.3.0; this machine 0.2.0). Update Laptop to sync.');
    await userEvent.click(screen.getByRole('button', { name: 'Run here' }));
    await waitFor(() => expect(api.chats.patch).toHaveBeenCalledWith('c', { runsOn: 'node-laptop' }));
  });
});

describe('UnreachableBanner', () => {
  it('shows nothing while the machine is reachable, or for a chat that runs here', () => {
    useOtherBenchStore.setState({ machines: machines('reachable') });
    const { container, unmount } = render(<UnreachableBanner chat={chat()} />);
    expect(container).toBeEmptyDOMElement();
    unmount();
    useOtherBenchStore.setState({ machines: machines('unreachable') });
    render(<UnreachableBanner chat={chat({ runsOn: 'node-laptop' })} />);
    expect(screen.queryByTestId('unreachable-banner')).toBeNull();
  });

  it('never offers to run a locked chat (a job or guided chat) here: it says to wait for its machine', () => {
    useOtherBenchStore.setState({ machines: machines('unreachable'), chats: [chat({ locked: 'guided:helper' })] });
    render(<UnreachableBanner chat={chat({ locked: 'guided:helper' })} />);
    expect(screen.getByTestId('unreachable-locked')).toHaveTextContent("This chat runs on PC, which isn't reachable. It runs only there, so it can't be moved here: wait for PC.");
    expect(screen.queryByRole('button', { name: 'Run here' })).toBeNull();
    expect(api.chats.patch).not.toHaveBeenCalled();
  });

  it('offers to run the chat here, which moves it to this machine', async () => {
    useOtherBenchStore.setState({ machines: machines('unreachable'), chats: [chat()] });
    vi.mocked(api.chats.patch).mockResolvedValue(chat({ runsOn: 'node-laptop' }));
    render(<UnreachableBanner chat={chat()} />);

    expect(screen.getByTestId('unreachable-banner')).toHaveTextContent("This chat runs on PC, which isn't reachable.");
    await userEvent.click(screen.getByRole('button', { name: 'Run here' }));

    await waitFor(() => expect(api.chats.patch).toHaveBeenCalledWith('c', { runsOn: 'node-laptop' }));
    await waitFor(() => expect(useOtherBenchStore.getState().chats[0]!.runsOn).toBe('node-laptop'));
  });

  it('says where the chat runs once it has moved, until dismissed', async () => {
    useOtherBenchStore.setState({ machines: machines('unreachable'), chats: [chat()] });
    vi.mocked(api.chats.patch).mockResolvedValue(chat({ runsOn: 'node-laptop' }));
    const { rerender } = render(<UnreachableBanner chat={chat()} />);

    await userEvent.click(screen.getByRole('button', { name: 'Run here' }));
    await waitFor(() => expect(api.chats.patch).toHaveBeenCalled());
    rerender(<UnreachableBanner chat={chat({ runsOn: 'node-laptop' })} />);

    expect(await screen.findByRole('status')).toHaveTextContent('This chat now runs on Laptop. Send a message to carry on.');
    expect(screen.queryByTestId('unreachable-banner')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it("doesn't carry the note over to another chat shown in the same place", async () => {
    useOtherBenchStore.setState({ machines: machines('unreachable'), chats: [chat()] });
    vi.mocked(api.chats.patch).mockResolvedValue(chat({ runsOn: 'node-laptop' }));
    const { rerender } = render(<UnreachableBanner chat={chat()} />);

    await userEvent.click(screen.getByRole('button', { name: 'Run here' }));
    await waitFor(() => expect(api.chats.patch).toHaveBeenCalled());
    rerender(<UnreachableBanner chat={chat({ id: 'other', runsOn: 'node-laptop' })} />);

    expect(screen.queryByRole('status')).toBeNull();
  });
});
