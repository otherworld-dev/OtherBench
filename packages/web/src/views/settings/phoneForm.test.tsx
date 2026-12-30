import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, Profile } from '@otherbench/core/types/config.js';
import { PHONE_BREAKPOINT } from '../../lib/useMediaQuery.js';
import { useOtherBenchStore } from '../../state/store.js';
import { ConnectionsPanel } from './ConnectionsPanel.js';
import { ProfilesPanel } from './ProfilesPanel.js';

vi.mock('../../state/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../state/api.js')>()),
  api: {
    connections: { create: vi.fn(), patch: vi.fn() },
    profiles: { list: vi.fn(async () => []), create: vi.fn(), patch: vi.fn() },
    mcpServers: { list: vi.fn(async () => []) },
    node: { get: vi.fn(async () => ({ id: 'here' })) },
    schedules: { list: vi.fn(async () => []) },
    settings: { get: vi.fn(async () => ({})) },
    library: { skills: async () => ({ skills: [] }) },
  },
}));

import { api } from '../../state/api.js';

const connection = (over: Partial<Connection> = {}): Connection => ({ id: 'one', name: 'One', kind: 'ollama', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null, ...over });
const profile = (over: Partial<Profile> = {}): Profile =>
  ({ id: 'one', name: 'One', description: null, colour: null, connectionId: 'one', modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, createdAt: 0, updatedAt: 0, ...over }) as Profile;

const original = window.matchMedia;
const onA = (phone: boolean): void => {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: phone && media === PHONE_BREAKPOINT, media, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
};
/** As the phone's Back: once the form's entry is in the history. */
async function back(): Promise<void> {
  await waitFor(() => expect((window.history.state as { otherbenchLayers?: number } | null)?.otherbenchLayers).toBeGreaterThan(0));
  act(() => window.history.back());
}
const user = userEvent.setup();
const list = (): HTMLElement => screen.getByRole('button', { name: /^\+ New/ });

beforeEach(() => {
  vi.clearAllMocks();
  onA(true);
  useOtherBenchStore.setState({ connections: [connection()], profiles: [profile()], models: [], chats: [] });
});
afterEach(async () => {
  cleanup();
  // Lets the history go back to where it began.
  await waitFor(() => expect((window.history.state as { otherbenchLayers?: number } | null)?.otherbenchLayers ?? 0).toBe(0));
  window.matchMedia = original;
});

describe.each([
  { what: 'connection', Panel: ConnectionsPanel, save: () => vi.mocked(api.connections.patch).mockResolvedValue(connection({ name: 'Two' })) },
  { what: 'profile', Panel: ProfilesPanel, save: () => vi.mocked(api.profiles.patch).mockResolvedValue(profile({ name: 'Two' })) },
])('the $what form on a phone', ({ what, Panel, save }) => {
  const label = `${what === 'connection' ? 'Connection' : 'Profile'} name`;
  const row = (): HTMLElement => screen.getByTestId(`${what}-row-one`);

  it('is a page of its own: Back returns to the row, and the focus goes with it', async () => {
    render(<Panel />);
    await user.click(row());
    expect(screen.getByRole('heading', { name: 'One' })).toHaveFocus();
    await back();
    await waitFor(() => expect(screen.queryByLabelText(label)).toBeNull());
    expect(row()).toHaveFocus();
    await user.click(row());
    await user.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(row()).toHaveFocus();
    await user.click(list());
    expect(screen.getByRole('heading', { name: `New ${what}` })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(list()).toHaveFocus();
  });

  it("asks before it drops what isn't saved, and has nothing to ask once it is", async () => {
    render(<Panel />);
    await user.click(row());
    await user.clear(screen.getByLabelText(label));
    await user.type(screen.getByLabelText(label), 'Two');
    expect(screen.queryByRole('button', { name: 'Back to the list' })).toBeNull();
    await back();
    expect(await screen.findByRole('alertdialog', { name: 'Discard changes?' })).toBeInTheDocument();
    await back();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByLabelText(label)).toHaveValue('Two');
    await waitFor(() => expect(screen.getByLabelText(label)).toHaveFocus());

    save();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: 'Back to the list' }));
    expect(row()).toHaveFocus();

    await user.click(row());
    await user.type(screen.getByLabelText(label), '!');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByLabelText(label)).toBeNull();
    expect(row()).toHaveFocus();
  });

  it('is as it was beside its list on a wider screen', async () => {
    onA(false);
    render(<Panel />);
    await user.click(row());
    expect(screen.queryByRole('heading', { name: 'One' })).toBeNull();
    expect(row()).toHaveFocus();
    await user.type(screen.getByLabelText(label), '!');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByLabelText(label)).toBeNull();
  });
});
