import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App, Project } from '@otherbench/core/ports/store.js';
import type { Profile } from '@otherbench/core/types/config.js';

vi.mock('../desktop/bridge.js', () => ({ isDesktop: vi.fn(() => true), pickFolder: vi.fn() }));
vi.mock('../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../state/api.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      apps: { ...actual.api.apps, create: vi.fn(), patch: vi.fn(), detectRepo: vi.fn() },
      nextcloud: { ...actual.api.nextcloud, boards: vi.fn(), collectives: vi.fn(), collectivePages: vi.fn(), detectLinks: vi.fn() },
      health: vi.fn(async () => ({ status: 'ok', time: '', platform: 'linux' })),
      releaseCommands: { ...actual.api.releaseCommands, list: vi.fn(async () => ({ commands: [] })) },
    },
  };
});

import { isDesktop, pickFolder } from '../desktop/bridge.js';
import { ApiError, api } from '../state/api.js';
import { useFeatures } from '../state/features.js';
import { useOtherBenchStore } from '../state/store.js';
import { AppView, folderName } from './AppView.js';

const mockedCreate = vi.mocked(api.apps.create);
const mockedPatch = vi.mocked(api.apps.patch);
const mockedDetect = vi.mocked(api.apps.detectRepo);
const mockedPick = vi.mocked(pickFolder);
const mockedBoards = vi.mocked(api.nextcloud.boards);
const mockedCollectives = vi.mocked(api.nextcloud.collectives);
const mockedCollectivePages = vi.mocked(api.nextcloud.collectivePages);
const mockedLinks = vi.mocked(api.nextcloud.detectLinks);
const NO_LINKS = { deckBoard: null, collective: null, pagePath: null, bookmarkTag: null, deckBoardId: null };
const NC = { deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null };

const profile: Profile = {
  id: 'profile-1',
  name: 'Everyday',
  description: null,
  colour: null,
  connectionId: 'conn-1',
  modelId: 'm',
  systemPrompt: null,
  params: {},
  toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
  isDefault: true,
  archivedAt: null,
};

function project(over: Partial<Project> & { id: string }): Project {
  return { name: over.id, description: '', instructions: '', workspace: null, workspaceRoot: null, defaultProfileId: null, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over };
}

function app(over: Partial<App> & { id: string }): App {
  return { name: over.id, workspace: null, workspaceRoot: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1, ...over };
}

beforeEach(() => {
  useFeatures.setState({ github: true, nextcloud: true });
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  useOtherBenchStore.setState({
    profiles: [profile],
    projects: [project({ id: 'p-a', name: 'Planning', sortOrder: 0 }), project({ id: 'p-b', name: 'Design', parentId: 'p-a' })],
  });
  vi.mocked(isDesktop).mockReturnValue(true);
  mockedCreate.mockReset();
  mockedPatch.mockReset();
  mockedDetect.mockReset().mockResolvedValue({ githubRepo: null, isRepo: false });
  mockedPick.mockReset();
  mockedBoards.mockReset().mockResolvedValue([{ id: 7, title: 'OtherBench' }]);
  mockedCollectives.mockReset().mockResolvedValue(['Otherworld Dev', 'PhD']);
  mockedCollectivePages.mockReset().mockResolvedValue([]);
  mockedLinks.mockReset().mockResolvedValue(NO_LINKS);
});
afterEach(cleanup);

describe('folderName', () => {
  it("is a path's last segment, either separator, ignoring a trailing one", () => {
    expect(folderName('/home/me/otherbench')).toBe('otherbench');
    expect(folderName('E:\\Git\\OtherBench\\')).toBe('OtherBench');
    expect(folderName('')).toBe('');
  });
});

describe('AppView, creating (spec 2026-10-20-code-tab-design, "Creating an app")', () => {
  it('picking a folder detects its GitHub repo and names the app after the folder; Create sends every field', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    mockedPick.mockResolvedValue('/home/me/otherbench');
    mockedDetect.mockResolvedValue({ githubRepo: 'o/r', isRepo: true });
    mockedCreate.mockResolvedValue(app({ id: 'a-new', name: 'otherbench', workspaceRoot: '/home/me/otherbench', githubRepo: 'o/r' }));
    render(<AppView page={{ mode: 'create' }} onClose={onClose} />);

    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    expect(mockedDetect).toHaveBeenCalledWith('/home/me/otherbench');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'GitHub repo' })).toHaveValue('o/r'));
    expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveValue('/home/me/otherbench');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('otherbench');

    await user.selectOptions(screen.getByRole('combobox', { name: 'Linked chat project' }), 'p-b');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Default profile' }), 'profile-1');
    await user.click(screen.getByRole('button', { name: 'Create app' }));

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(mockedCreate).toHaveBeenCalledWith({
      name: 'otherbench',
      workspacePath: '/home/me/otherbench',
      githubRepo: 'o/r',
      linkedProjectId: 'p-b',
      defaultProfileId: 'profile-1',
      ...NC,
    });
    expect(useOtherBenchStore.getState().apps.map((a) => a.id)).toEqual(['a-new']);
  });

  it("a new app starts from its folder's git remotes, which can be changed before Create sends them", async () => {
    const user = userEvent.setup();
    mockedPick.mockResolvedValue('/home/me/swarf');
    mockedDetect.mockResolvedValue({ githubRepo: null, isRepo: true, remotes: [{ name: 'origin', url: 'https://git.example.com/me/swarf.git' }] });
    mockedCreate.mockResolvedValue(app({ id: 'a-new', name: 'swarf', workspaceRoot: '/home/me/swarf' }));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    const group = screen.getByRole('group', { name: 'Git remotes' });
    await waitFor(() => expect(within(group).getByRole('textbox', { name: 'Remote 1 address' })).toHaveValue('https://git.example.com/me/swarf.git'));
    await user.click(within(group).getByRole('button', { name: 'Add remote' }));
    await user.type(within(group).getByRole('textbox', { name: 'Remote 2 name' }), 'github');
    await user.type(within(group).getByRole('textbox', { name: 'Remote 2 address' }), 'git@github.com:o/swarf.git');
    await user.click(screen.getByRole('button', { name: 'Create app' }));

    await waitFor(() => expect(mockedCreate).toHaveBeenCalled());
    expect(mockedCreate.mock.calls[0]![0]).toMatchObject({
      name: 'swarf',
      remotes: [
        { name: 'origin', url: 'https://git.example.com/me/swarf.git' },
        { name: 'github', url: 'git@github.com:o/swarf.git' },
      ],
    });
  });

  it('sends null for an empty GitHub repo, project and profile', async () => {
    const user = userEvent.setup();
    mockedDetect.mockResolvedValue({ githubRepo: null, isRepo: false });
    mockedCreate.mockResolvedValue(app({ id: 'a-new' }));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/notes');
    await user.tab();
    await waitFor(() => expect(mockedDetect).toHaveBeenCalledWith('/home/me/notes'));
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    await waitFor(() =>
      expect(mockedCreate).toHaveBeenCalledWith({ name: 'notes', workspacePath: '/home/me/notes', githubRepo: null, linkedProjectId: null, defaultProfileId: null, ...NC })
    );
  });

  it('a typed folder is checked when the field is left; a GitHub repo or name the user typed is never overwritten', async () => {
    const user = userEvent.setup();
    mockedDetect.mockResolvedValue({ githubRepo: 'o/r', isRepo: true });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Mine');
    await user.type(screen.getByRole('textbox', { name: 'GitHub repo' }), 'me/fork');
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/otherbench');
    await user.tab();

    await waitFor(() => expect(mockedDetect).toHaveBeenCalledWith('/home/me/otherbench'));
    expect(screen.getByRole('textbox', { name: 'GitHub repo' })).toHaveValue('me/fork');
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Mine');
  });

  it('a later folder replaces a detected repo the user left alone', async () => {
    const user = userEvent.setup();
    mockedPick.mockResolvedValueOnce('/home/a').mockResolvedValueOnce('/home/b');
    mockedDetect.mockResolvedValueOnce({ githubRepo: 'o/a', isRepo: true }).mockResolvedValueOnce({ githubRepo: null, isRepo: false });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'GitHub repo' })).toHaveValue('o/a'));
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'GitHub repo' })).toHaveValue(''));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('b');
  });

  it('says so under an empty GitHub repo', async () => {
    const user = userEvent.setup();
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    expect(screen.getByText('No GitHub repo set for this app')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'GitHub repo' }), 'o/r');
    expect(screen.queryByText('No GitHub repo set for this app')).toBeNull();
  });

  it('lists sub-projects as "Parent / Child" in Linked chat project', () => {
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    const options = Array.from(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Linked chat project' }).options).map((o) => o.textContent);
    expect(options).toEqual(['None', 'Planning', 'Planning / Design']);
  });

  it('asks for a folder, and a valid GitHub repo, before sending anything', async () => {
    const user = userEvent.setup();
    mockedDetect.mockResolvedValue({ githubRepo: null, isRepo: false });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'X');
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    expect(screen.getByRole('alert')).toHaveTextContent("Choose the app's folder.");

    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/x');
    await user.type(screen.getByRole('textbox', { name: 'GitHub repo' }), 'not a repo');
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    expect(screen.getByRole('alert')).toHaveTextContent('owner/name');
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it("keeps the form open with the server's message when it refuses", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    mockedDetect.mockResolvedValue({ githubRepo: null, isRepo: false });
    mockedCreate.mockRejectedValue(new ApiError(400, 'That folder does not exist.'));
    render(<AppView page={{ mode: 'create' }} onClose={onClose} />);
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/nope');
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That folder does not exist.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Create clicked straight after typing a folder waits for its repo lookup and sends the detected repo (D2)', async () => {
    const user = userEvent.setup();
    let answer: (v: { githubRepo: string | null; isRepo: boolean }) => void = () => {};
    mockedDetect.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    mockedCreate.mockResolvedValue(app({ id: 'a-new' }));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/otherbench');
    // The click itself leaves the field: the lookup starts, and Create comes before its answer.
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    expect(mockedDetect).toHaveBeenCalledWith('/home/me/otherbench');
    expect(mockedCreate).not.toHaveBeenCalled();
    answer({ githubRepo: 'o/r', isRepo: true });
    await waitFor(() =>
      expect(mockedCreate).toHaveBeenCalledWith({ name: 'otherbench', workspacePath: '/home/me/otherbench', githubRepo: 'o/r', linkedProjectId: null, defaultProfileId: null, ...NC })
    );
  });

  it('is a dialog named for what it does', () => {
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'New app' })).toBe(screen.getByTestId('app-view'));
  });

  it('Escape with nothing typed closes; with a draft it asks first', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<AppView page={{ mode: 'create' }} onClose={onClose} />);
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'X');
    fireEvent.keyDown(screen.getByTestId('app-view'), { key: 'Escape' });
    expect(screen.getByRole('alertdialog', { name: 'Discard changes?' })).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('AppView, editing', () => {
  const existing = app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha', githubRepo: 'o/alpha', linkedProjectId: 'p-a', defaultProfileId: null });

  it('starts from the app and sends only what changed', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    useOtherBenchStore.setState({ apps: [existing] });
    mockedPatch.mockResolvedValue({ ...existing, name: 'Alpha 2' });
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={onClose} />);

    expect(screen.getByRole('textbox', { name: 'Folder' })).toHaveValue('/alpha');
    expect(screen.getByRole('textbox', { name: 'GitHub repo' })).toHaveValue('o/alpha');
    expect(screen.getByRole('combobox', { name: 'Linked chat project' })).toHaveValue('p-a');
    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Alpha 2');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockedPatch).toHaveBeenCalledWith('A', { name: 'Alpha 2' });
    expect(mockedDetect).not.toHaveBeenCalled();
    expect(useOtherBenchStore.getState().apps[0]!.name).toBe('Alpha 2');
  });

  it('git remotes are typed by hand, a name and an address each, and saved with the form', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const withRemote = app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha', remotes: [{ name: 'origin', url: 'https://git.example.com/me/alpha.git' }] });
    useOtherBenchStore.setState({ apps: [withRemote] });
    mockedPatch.mockResolvedValue(withRemote);
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={onClose} />);

    const group = screen.getByRole('group', { name: 'Git remotes' });
    expect(within(group).getByRole('textbox', { name: 'Remote 1 name' })).toHaveValue('origin');
    expect(within(group).getByRole('textbox', { name: 'Remote 1 address' })).toHaveValue('https://git.example.com/me/alpha.git');
    // One remote: nothing to choose between for a clone.
    expect(within(group).queryByRole('combobox', { name: 'Clone from' })).toBeNull();

    await user.click(within(group).getByRole('button', { name: 'Add remote' }));
    await user.type(within(group).getByRole('textbox', { name: 'Remote 2 name' }), 'github');
    await user.type(within(group).getByRole('textbox', { name: 'Remote 2 address' }), 'git@github.com:o/alpha.git');
    await user.selectOptions(within(group).getByRole('combobox', { name: 'Clone from' }), 'github');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(mockedPatch).toHaveBeenCalledWith('A', {
      remotes: [
        { name: 'origin', url: 'https://git.example.com/me/alpha.git' },
        { name: 'github', url: 'git@github.com:o/alpha.git' },
      ],
      cloneRemote: 'github',
    });
  });

  it('an address with a password in it, or a remote with no address, stops the save and says why', async () => {
    const user = userEvent.setup();
    useOtherBenchStore.setState({ apps: [existing] });
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={vi.fn()} />);
    const group = screen.getByRole('group', { name: 'Git remotes' });
    expect(within(group).getByText('None set.')).toBeInTheDocument();
    await user.click(within(group).getByRole('button', { name: 'Add remote' }));
    // The first remote added is offered as origin.
    expect(within(group).getByRole('textbox', { name: 'Remote 1 name' })).toHaveValue('origin');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Give the git remote "origin" its address.');

    await user.type(within(group).getByRole('textbox', { name: 'Remote 1 address' }), 'https://me:secret@git.example.com/me/alpha.git');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('with no password or token in it');
    expect(mockedPatch).not.toHaveBeenCalled();

    // Removing the row leaves nothing to complain about, and nothing to send.
    await user.click(within(group).getByRole('button', { name: 'Remove remote origin' }));
    expect(within(group).getByText('None set.')).toBeInTheDocument();
  });

  it('opens with the Name field focused, so Escape closes the form straight away (D3)', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    useOtherBenchStore.setState({ apps: [existing] });
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={onClose} />);
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('says so when the app is gone', () => {
    render(<AppView page={{ mode: 'edit', appId: 'gone' }} onClose={vi.fn()} />);
    expect(screen.getByText(/This app no longer exists/)).toBeInTheDocument();
  });
});

describe('AppView, Nextcloud fields', () => {
  const links = { deckBoard: 'OtherBench', collective: 'Otherworld Dev', pagePath: 'Products/OtherBench', bookmarkTag: 'otherbench', deckBoardId: 7 };

  it('creating fills board, page and tag from the folder\'s rules', async () => {
    const user = userEvent.setup();
    mockedPick.mockResolvedValue('/home/me/otherbench');
    mockedDetect.mockResolvedValue({ githubRepo: null, isRepo: true });
    mockedLinks.mockResolvedValue(links);
    mockedCreate.mockResolvedValue(app({ id: 'a-new' }));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    expect(mockedLinks).toHaveBeenCalledWith('/home/me/otherbench');
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Deck board' })).toHaveValue('7'));
    expect(screen.getByRole('combobox', { name: 'Collectives page' })).toHaveValue('Otherworld Dev');
    expect(screen.getByRole('textbox', { name: 'Collectives page path' })).toHaveValue('Products/OtherBench');
    expect(screen.getByRole('textbox', { name: 'Bookmark tag' })).toHaveValue('otherbench');
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    await waitFor(() =>
      expect(mockedCreate).toHaveBeenCalledWith(
        expect.objectContaining({ deckBoardId: 7, wikiCollective: 'Otherworld Dev', wikiPagePath: 'Products/OtherBench', bookmarkTag: 'otherbench' })
      )
    );
  });

  it("lists the chosen collective's pages, and picking one fills the path", async () => {
    const user = userEvent.setup();
    mockedCollectivePages.mockResolvedValue(['Products', 'Products/OtherBench', 'Products/OtherBench/Design']);
    mockedCreate.mockResolvedValue(app({ id: 'a-new' }));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/otherbench');
    await user.tab();
    await waitFor(() => expect(within(screen.getByRole('combobox', { name: 'Collectives page' })).getAllByRole('option')).toHaveLength(3));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Collectives page' }), 'Otherworld Dev');
    expect(mockedCollectivePages).toHaveBeenCalledWith('Otherworld Dev');
    const pick = await screen.findByRole('combobox', { name: 'Pick a page in Otherworld Dev' });
    await waitFor(() => expect(within(pick).getByRole('option', { name: 'Products/OtherBench' })).toBeInTheDocument());
    await user.selectOptions(pick, 'Products/OtherBench');
    expect(screen.getByRole('textbox', { name: 'Collectives page path' })).toHaveValue('Products/OtherBench');
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith(expect.objectContaining({ wikiCollective: 'Otherworld Dev', wikiPagePath: 'Products/OtherBench' })));
  });

  it('a typed field is not overwritten by detection', async () => {
    const user = userEvent.setup();
    mockedLinks.mockResolvedValue(links);
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Bookmark tag' }), 'mine');
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/otherbench');
    await user.tab();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Collectives page path' })).toHaveValue('Products/OtherBench'));
    expect(screen.getByRole('textbox', { name: 'Bookmark tag' })).toHaveValue('mine');
  });

  it('editing: Fill from AGENTS.md overwrites', async () => {
    const user = userEvent.setup();
    const existing = app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha', bookmarkTag: 'old' });
    useOtherBenchStore.setState({ apps: [existing] });
    mockedLinks.mockResolvedValue(links);
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={vi.fn()} />);
    expect(mockedLinks).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Fill from AGENTS.md or CLAUDE.md' }));
    expect(mockedLinks).toHaveBeenCalledWith('/alpha');
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Bookmark tag' })).toHaveValue('otherbench'));
    expect(screen.getByRole('combobox', { name: 'Deck board' })).toHaveValue('7');
  });

  it('an unknown board name shows the not-found hint', async () => {
    const user = userEvent.setup();
    mockedLinks.mockResolvedValue({ ...links, deckBoard: 'Nope', deckBoardId: null });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/x');
    await user.tab();
    expect(await screen.findByText('AGENTS.md or CLAUDE.md names the board "Nope", which wasn\'t found.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Deck board' })).toHaveValue('');
  });

  it("a collective that isn't in Nextcloud is not filled in, and says so", async () => {
    const user = userEvent.setup();
    mockedLinks.mockResolvedValue({ ...links, collective: 'Gone Collective' });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: 'PhD' });
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/x');
    await user.tab();
    expect(await screen.findByText(`AGENTS.md or CLAUDE.md names the collective "Gone Collective", which wasn't found.`)).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'Collectives page' });
    expect(select).toHaveValue('');
    expect(within(select).queryByRole('option', { name: 'Gone Collective' })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Collectives page path' })).toHaveValue('');
    // The rest of the suggestion still lands.
    expect(screen.getByRole('textbox', { name: 'Bookmark tag' })).toHaveValue('otherbench');
  });

  it('a suggested collective is checked when the list loads after it', async () => {
    const user = userEvent.setup();
    let loadCollectives: (names: string[]) => void = () => {};
    mockedCollectives.mockReturnValue(new Promise((resolve) => (loadCollectives = resolve)));
    mockedLinks.mockResolvedValue({ ...links, collective: 'Gone Collective' });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/x');
    await user.tab();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Collectives page path' })).toHaveValue('Products/OtherBench'));
    await act(async () => loadCollectives(['Otherworld Dev', 'PhD']));
    expect(await screen.findByText(`AGENTS.md or CLAUDE.md names the collective "Gone Collective", which wasn't found.`)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Collectives page' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: 'Collectives page path' })).toHaveValue('');
  });

  it("Fill from AGENTS.md says so when it can't read the file", async () => {
    const user = userEvent.setup();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    useOtherBenchStore.setState({ apps: [app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha' })] });
    mockedLinks.mockRejectedValue(new ApiError(404, 'Folder not found.'));
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Fill from AGENTS.md or CLAUDE.md' }));
    expect(await screen.findByText("Couldn't read AGENTS.md or CLAUDE.md from this folder.")).toBeInTheDocument();
    mockedLinks.mockResolvedValue(links);
    await user.click(screen.getByRole('button', { name: 'Fill from AGENTS.md or CLAUDE.md' }));
    await waitFor(() => expect(screen.queryByText("Couldn't read AGENTS.md or CLAUDE.md from this folder.")).not.toBeInTheDocument());
    quiet.mockRestore();
  });

  it("without Nextcloud an unresolved board isn't called not found", async () => {
    const user = userEvent.setup();
    mockedBoards.mockRejectedValue(new ApiError(409, 'Nextcloud is not set up.'));
    mockedLinks.mockResolvedValue({ ...links, deckBoardId: null });
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    expect(await screen.findByText('Set up Nextcloud in Settings to pick a board.')).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Folder' }), '/home/me/x');
    await user.tab();
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Bookmark tag' })).toHaveValue('otherbench'));
    expect(screen.queryByTestId('app-board-not-found')).not.toBeInTheDocument();
  });

  it('patch sends only changed Nextcloud fields', async () => {
    const user = userEvent.setup();
    const existing = app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha', deckBoardId: 7, wikiCollective: 'PhD', wikiPagePath: 'X', bookmarkTag: 'a' });
    useOtherBenchStore.setState({ apps: [existing] });
    mockedPatch.mockResolvedValue(existing);
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={vi.fn()} />);
    await user.clear(screen.getByRole('textbox', { name: 'Bookmark tag' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Deck board' }), '');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith('A', { deckBoardId: null, bookmarkTag: null }));
  });

  it('a collective without a page path is a form problem', async () => {
    const user = userEvent.setup();
    const existing = app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha' });
    useOtherBenchStore.setState({ apps: [existing] });
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={vi.fn()} />);
    await screen.findByRole('option', { name: 'PhD' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Collectives page' }), 'PhD');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('path');
    expect(mockedPatch).not.toHaveBeenCalled();
  });

  it('without Nextcloud the board select is disabled with the hint', async () => {
    mockedBoards.mockRejectedValue(new ApiError(409, 'Nextcloud is not set up.'));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    expect(await screen.findByText('Set up Nextcloud in Settings to pick a board.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Deck board' })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: 'Folder' })).toBeEnabled();
  });
});

describe('AppView, with GitHub or Nextcloud turned off', () => {
  it('GitHub off: creating shows no repo field and never looks one up', async () => {
    const user = userEvent.setup();
    useFeatures.setState({ github: false });
    mockedPick.mockResolvedValue('/home/me/otherbench');
    mockedDetect.mockResolvedValue({ githubRepo: 'o/r', isRepo: true });
    mockedCreate.mockResolvedValue(app({ id: 'a-new' }));
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    expect(screen.queryByRole('textbox', { name: 'GitHub repo' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create app' }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith(expect.objectContaining({ githubRepo: null })));
    expect(mockedDetect).not.toHaveBeenCalled();
  });

  it('GitHub off: an edit leaves the stored repo alone', async () => {
    const user = userEvent.setup();
    useFeatures.setState({ github: false });
    const existing = app({ id: 'A', name: 'Alpha', workspaceRoot: '/alpha', githubRepo: 'o/alpha' });
    useOtherBenchStore.setState({ apps: [existing] });
    mockedPatch.mockResolvedValue({ ...existing, name: 'Alpha 2' });
    render(<AppView page={{ mode: 'edit', appId: 'A' }} onClose={vi.fn()} />);
    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Alpha 2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith('A', { name: 'Alpha 2' }));
  });

  it('Nextcloud off: no board, page or tag fields, and Nextcloud is never asked', async () => {
    const user = userEvent.setup();
    useFeatures.setState({ nextcloud: false });
    mockedPick.mockResolvedValue('/home/me/otherbench');
    render(<AppView page={{ mode: 'create' }} onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Choose…' }));
    await waitFor(() => expect(mockedDetect).toHaveBeenCalled());
    expect(screen.queryByRole('combobox', { name: 'Deck board' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Collectives page' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Bookmark tag' })).toBeNull();
    expect(mockedBoards).not.toHaveBeenCalled();
    expect(mockedCollectives).not.toHaveBeenCalled();
    expect(mockedLinks).not.toHaveBeenCalled();
  });
});
