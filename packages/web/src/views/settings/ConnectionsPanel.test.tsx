import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { Connection, ModelInfo, Profile } from '@otherbench/core/types/config.js';
import { useOtherBenchStore } from '../../state/store.js';
import { ConnectionsPanel } from './ConnectionsPanel.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return {
    ...actual,
    api: {
      connections: {
        list: vi.fn(),
        create: vi.fn(),
        get: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
        test: vi.fn(),
        discoverModels: vi.fn(),
        mediaModels: vi.fn(),
        findComfyui: vi.fn(),
        comfyRecent: vi.fn(async () => []),
        comfyTemplates: vi.fn(async () => ({ templates: [] })),
      },
      codex: {
        install: vi.fn(async () => ({ version: '0.180.0', downloadMb: 173, unpackedMb: 492, licence: 'Apache-2.0', folder: null, triedFolder: null, install: { state: 'missing' }, lastFailure: null, canChange: true })),
        signIn: vi.fn(async () => ({ account: { via: 'none' }, waiting: false, problem: null, canChange: true })),
      },
      profiles: { list: vi.fn() },
      mediaWorkflows: { list: vi.fn(async () => []), detect: vi.fn(), create: vi.fn(), delete: vi.fn() },
    },
  };
});

import { ApiError, api } from '../../state/api.js';

const mockedCreate = vi.mocked(api.connections.create);
const mockedPatch = vi.mocked(api.connections.patch);
const mockedDelete = vi.mocked(api.connections.delete);
const mockedTest = vi.mocked(api.connections.test);
const mockedDiscover = vi.mocked(api.connections.discoverModels);

function makeConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    id: 'conn-1',
    name: 'My Ollama',
    kind: 'ollama',
    baseUrl: null,
    secretRef: null,
    extraHeaders: {},
    status: 'unknown',
    statusMessage: null,
    checkedAt: null,
    ...overrides,
  };
}

function makeModel(overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: 'model-1',
    connectionId: 'conn-1',
    modelId: 'llama3.2',
    displayName: 'llama3.2',
    source: 'discovered',
    supportsVision: false,
    supportsTools: false,
    supportsReasoning: false,
    contextWindow: null,
    maxOutput: null,
    priceInPer1m: null,
    priceOutPer1m: null,
    priceCachedPer1m: null,
    currency: 'USD',
    ...overrides,
  };
}

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'profile-1',
    name: 'Everyday',
    description: null,
    colour: null,
    connectionId: 'conn-1',
    modelId: 'llama3.2',
    systemPrompt: null,
    params: {},
    toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
    isDefault: false,
    archivedAt: null,
    ...overrides,
  };
}

function makeChat(overrides: Partial<Chat> = {}): Chat {
  return {
    id: 'chat-1',
    title: 'Hello',
    profileId: 'profile-1',
    headMessageId: null,
    workspace: null,
    runsOn: 'node-self',
    workspaceRoot: null,
    pinned: false,
    projectPinned: false,
    unread: false,
    autoMode: false,
    projectId: null, appId: null,
    memoryCursor: null,
    memoryExcluded: false,
    sortOrder: 0,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function reset(): void {
  useOtherBenchStore.setState(useOtherBenchStore.getInitialState(), true);
  mockedCreate.mockReset();
  mockedPatch.mockReset();
  mockedDelete.mockReset();
  mockedTest.mockReset();
  mockedDiscover.mockReset();
}

describe('ConnectionsPanel', () => {
  beforeEach(reset);
  afterEach(cleanup);

  it('never populates the API key field from an existing connection, only shows whether one is set', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', name: 'Has a key', secretRef: 'conn:conn-1' })]);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));

    expect(await screen.findByTestId('connection-form')).toBeInTheDocument();
    // The GET-derived `secretRef` never becomes a plaintext value in the form.
    expect(screen.getByLabelText('Replace API key')).toHaveValue('');
    expect(screen.getByTestId('api-key-status')).toHaveTextContent(/a key is currently set/i);
  });

  it('shows "no key set" for a connection with no secretRef, and still never pre-fills the input', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', secretRef: null })]);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));

    expect(screen.getByTestId('api-key-status')).toHaveTextContent(/no key is currently set/i);
    expect(screen.getByLabelText('Replace API key')).toHaveAttribute('placeholder', 'Optional');
    expect(screen.getByLabelText('Replace API key')).toHaveValue('');
  });

  it.each([
    ['comfyui', 'ComfyUI (recommended)', 'http://127.0.0.1:8188'],
    ['a1111', 'Automatic1111', 'http://127.0.0.1:7860'],
    ['openai_images', 'OpenAI-compatible images', 'http://127.0.0.1:8080/v1'],
  ])('labels the %s kind and suggests its usual address', async (kind, label, placeholder) => {
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    expect(screen.getByRole('option', { name: label })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Connection kind'), kind);
    expect(screen.getByLabelText('Base URL')).toHaveAttribute('placeholder', placeholder);
    expect(screen.queryByTestId('workflows-section')).toBeNull();
  });

  it('offers LM Studio as a chat kind with its default address and setup hint, and saves it with no base URL', async () => {
    mockedCreate.mockResolvedValue(makeConnection({ id: 'new-conn', name: 'LM Studio', kind: 'lmstudio' }));
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    expect(screen.getByRole('option', { name: 'LM Studio' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Connection name'), 'LM Studio');
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'lmstudio');
    expect(screen.getByLabelText('Base URL')).toHaveAttribute('placeholder', 'Defaults to http://127.0.0.1:1234');
    expect(screen.getByText(/Start LM Studio.s server first/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'LM Studio', kind: 'lmstudio', baseUrl: null })));
  });

  it('offers Codex under a plain name, with nothing to do with Claude Code', async () => {
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'codex');
    expect(screen.getByRole('option', { name: 'ChatGPT (Codex)' })).toBeDefined();
    expect(screen.queryByText(/local Claude Code/)).toBeNull();
  });

  it('sets Codex up in its own form: no address or headers, and its key kept on this machine unless told otherwise', async () => {
    mockedCreate.mockResolvedValue(makeConnection({ id: 'cx', name: 'ChatGPT', kind: 'codex', secretRef: 'r', syncSecret: false }));
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.type(screen.getByLabelText('Connection name'), 'ChatGPT');
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'codex');
    expect(await screen.findByRole('button', { name: 'Install Codex' })).toBeInTheDocument();
    expect(screen.getByText(/Save this connection first/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Base URL')).toBeNull();
    expect(screen.queryByText('Extra headers')).toBeNull();
    expect(screen.getByRole('checkbox', { name: /Keep the API key on this machine/ })).toBeChecked();
    await user.type(screen.getByLabelText('API key'), 'sk-1');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockedCreate).toHaveBeenCalledWith({ name: 'ChatGPT', kind: 'codex', baseUrl: null, extraHeaders: {}, syncSecret: false, apiKey: 'sk-1' });
    // Saved, the form goes on to the sign-in.
    expect(await screen.findByRole('button', { name: 'Continue with ChatGPT' })).toBeInTheDocument();
  });

  it('keeps the key here for a connection changed to Codex, and shares it when the user says so', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ kind: 'openai', baseUrl: 'https://proxy.example/v1', extraHeaders: { 'X-A': 'b' } })]);
    mockedPatch.mockResolvedValue(makeConnection({ kind: 'codex' }));
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByText('My Ollama'));
    const keep = (): HTMLElement => screen.getByRole('checkbox', { name: /Keep the API key on this machine/ });
    expect(keep()).not.toBeChecked();
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'codex');
    expect(keep()).toBeChecked();
    await user.click(keep());
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockedPatch).toHaveBeenCalledWith('conn-1', { name: 'My Ollama', kind: 'codex', baseUrl: null, extraHeaders: {}, syncSecret: true });
  });

  it('lists ComfyUI first among the generation kinds', async () => {
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    const names = screen.getAllByRole('option').map((o) => o.textContent);
    expect(names.indexOf('ComfyUI (recommended)')).toBeLessThan(names.indexOf('Automatic1111'));
  });

  it("shows a ComfyUI connection's workflows in its edit form, and no other kind's", async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'cu', name: 'Comfy', kind: 'comfyui', baseUrl: 'http://127.0.0.1:8188' })]);
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByText('Comfy'));
    expect(await screen.findByTestId('workflows-section')).toBeInTheDocument();
  });

  it('Find ComfyUI fills the base URL and says which ComfyUI it found; only ComfyUI forms have it', async () => {
    vi.mocked(api.connections.findComfyui).mockResolvedValue({ baseUrl: 'http://127.0.0.1:8000', version: '0.8.2', gpu: 'RTX 3090', vramGb: 24 });
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    expect(screen.queryByRole('button', { name: 'Find ComfyUI' })).toBeNull();
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'comfyui');
    expect(api.connections.findComfyui).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Find ComfyUI' }));
    expect(await screen.findByText('Found ComfyUI 0.8.2 at http://127.0.0.1:8000')).toBeInTheDocument();
    expect(screen.getByLabelText('Base URL')).toHaveValue('http://127.0.0.1:8000');
  });

  it("Find ComfyUI says plainly when neither address answers, and leaves the URL alone", async () => {
    vi.mocked(api.connections.findComfyui).mockResolvedValue({ found: false });
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'comfyui');
    await user.type(screen.getByLabelText('Base URL'), 'http://10.0.0.5:8188');
    await user.click(screen.getByRole('button', { name: 'Find ComfyUI' }));
    expect(await screen.findByText("Couldn't find ComfyUI on this PC (tried 8188 and 8000). Is it running?")).toBeInTheDocument();
    expect(screen.getByLabelText('Base URL')).toHaveValue('http://10.0.0.5:8188');
  });

  it('treats an empty base URL on a saved ComfyUI connection as the default address', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'cu', name: 'Comfy', kind: 'comfyui', baseUrl: '' })]);
    vi.mocked(api.connections.comfyTemplates).mockResolvedValue({ templates: [{ name: 'image_x', title: 'X', category: 'Image', media: 'image', models: [], sizeBytes: null }] });
    const opened = vi.fn();
    vi.stubGlobal('open', opened);
    const user = userEvent.setup();
    render(<ConnectionsPanel />);
    await user.click(screen.getByText('Comfy'));
    await user.click(await screen.findByRole('tab', { name: 'Templates' }));
    await user.click(await screen.findByRole('button', { name: 'Open X in ComfyUI' }));
    expect(opened).toHaveBeenCalledWith('http://127.0.0.1:8188/?template=image_x', '_blank', 'noopener,noreferrer');
    vi.unstubAllGlobals();
  });

  it('rejects an openai_compatible connection with no base URL client-side, without calling the API', async () => {
    const user = userEvent.setup();
    render(<ConnectionsPanel />);

    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.type(screen.getByLabelText('Connection name'), 'My custom endpoint');
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'openai_compatible');
    // Base URL deliberately left blank.
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    expect(await screen.findByText(/base url is required/i)).toBeInTheDocument();
    expect(mockedCreate).not.toHaveBeenCalled();
  });

  it('accepts an openai_compatible connection once a base URL is supplied, and creates it', async () => {
    mockedCreate.mockResolvedValue(makeConnection({ id: 'new-conn', name: 'Custom', kind: 'openai_compatible', baseUrl: 'https://api.example.com' }));
    const user = userEvent.setup();
    render(<ConnectionsPanel />);

    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.type(screen.getByLabelText('Connection name'), 'Custom');
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'openai_compatible');
    await user.type(screen.getByLabelText('Base URL'), 'https://api.example.com');
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() =>
      expect(mockedCreate).toHaveBeenCalledWith({
        name: 'Custom',
        kind: 'openai_compatible',
        baseUrl: 'https://api.example.com',
        extraHeaders: {},
      })
    );
    // Saving switches straight into edit mode for the new connection (Test/Discover need an id).
    expect(await screen.findByRole('button', { name: /^test$/i })).toBeInTheDocument();
  });

  it('can keep the API key on this machine and say it works on any machine', async () => {
    mockedCreate.mockResolvedValue(makeConnection({ id: 'new-conn', name: 'Ollama', kind: 'ollama' }));
    const user = userEvent.setup();
    render(<ConnectionsPanel />);

    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.type(screen.getByLabelText('Connection name'), 'Ollama');
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'ollama');
    await user.click(screen.getByLabelText(/Keep the API key on this machine/));
    await user.selectOptions(screen.getByLabelText('Works on'), 'anywhere');
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(mockedCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Ollama', syncSecret: false, availability: 'anywhere' })));
  });

  it('a failed Test renders its message instead of throwing', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1' })]);
    mockedTest.mockResolvedValue({ ok: false, message: 'Connection refused', latencyMs: 4 });
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('button', { name: /^test$/i }));

    expect(await screen.findByTestId('test-result')).toHaveTextContent('Connection refused');
  });

  it('a Test call that rejects also renders a message instead of throwing/crashing', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1' })]);
    mockedTest.mockRejectedValue(new ApiError(502, 'Bad gateway from provider'));
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('button', { name: /^test$/i }));

    expect(await screen.findByTestId('test-result')).toHaveTextContent('Bad gateway from provider');
  });

  it('Discover models saves results into the shared models store', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1' })]);
    mockedDiscover.mockResolvedValue([
      {
        id: 'm1',
        connectionId: 'conn-1',
        modelId: 'llama3.2',
        displayName: 'llama3.2',
        source: 'discovered',
        supportsVision: false,
        supportsTools: false,
        supportsReasoning: false,
        contextWindow: null,
        maxOutput: null,
        priceInPer1m: null,
        priceOutPer1m: null,
        priceCachedPer1m: null,
        currency: 'USD',
      },
    ]);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('button', { name: /discover models/i }));

    expect(await screen.findByTestId('discover-result')).toHaveTextContent('Discovered 1 model');
    expect(useOtherBenchStore.getState().models).toHaveLength(1);
    expect(useOtherBenchStore.getState().models[0]?.modelId).toBe('llama3.2');
  });

  it('replacing the API key on an existing connection sends the new value; leaving it blank omits it entirely', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', secretRef: 'conn:conn-1' })]);
    mockedPatch.mockResolvedValue(makeConnection({ id: 'conn-1', secretRef: 'conn:conn-1' }));
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    // Save without touching anything: apiKey must be OMITTED, not sent as ''.
    await user.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
    expect(mockedPatch.mock.calls[0]?.[1]).not.toHaveProperty('apiKey');

    await user.type(screen.getByLabelText('Replace API key'), 'sk-new-secret');
    await user.click(screen.getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(2));
    expect(mockedPatch.mock.calls[1]?.[1]).toMatchObject({ apiKey: 'sk-new-secret' });
  });

  it('clearing the API key sends apiKey: null', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', secretRef: 'conn:conn-1' })]);
    mockedPatch.mockResolvedValue(makeConnection({ id: 'conn-1', secretRef: null }));
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('checkbox', { name: /clear the stored api key/i }));
    await user.click(screen.getByRole('button', { name: /^save$/i }));

    await waitFor(() => expect(mockedPatch).toHaveBeenCalledWith('conn-1', expect.objectContaining({ apiKey: null })));
  });

  it('deleting a connection asks for confirmation and, once confirmed, removes it from the list', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', name: 'Doomed' })]);
    mockedDelete.mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('button', { name: /^delete$/i }));

    await waitFor(() => expect(mockedDelete).toHaveBeenCalledWith('conn-1'));
    expect(confirmSpy).toHaveBeenCalled();
    expect(confirmSpy.mock.calls[0]?.[0]).toMatch(/this cannot be undone/i);
    expect(screen.queryByTestId('connections-list')).not.toBeInTheDocument();

    confirmSpy.mockRestore();
  });

  // Finding 9 regression: the confirmation used to say "every model and
  // profile that uses it, and any chat built on one of those profiles" --
  // vague enough that the user has to reconstruct the actual blast radius in
  // their head. The store already has the exact counts (removeConnection,
  // state/store.ts); this asserts they actually appear.
  it('the delete confirmation states the REAL dependent model/profile/chat counts, not a vague blanket warning', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', name: 'Doomed' })]);
    useOtherBenchStore.getState().setModels([
      makeModel({ id: 'm1', connectionId: 'conn-1' }),
      makeModel({ id: 'm2', connectionId: 'conn-1' }),
    ]);
    useOtherBenchStore.getState().setProfiles([
      makeProfile({ id: 'p1', connectionId: 'conn-1' }),
      makeProfile({ id: 'p2', connectionId: 'conn-1' }),
    ]);
    useOtherBenchStore.getState().setChats([makeChat({ id: 'chat-1', profileId: 'p1' })]);
    mockedDelete.mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('button', { name: /^delete$/i }));

    await waitFor(() => expect(mockedDelete).toHaveBeenCalled());
    const message = confirmSpy.mock.calls[0]?.[0] ?? '';
    expect(message).toMatch(/2 models/i);
    expect(message).toMatch(/2 profiles/i);
    expect(message).toMatch(/1 chat/i);

    confirmSpy.mockRestore();
  });

  it('the delete confirmation omits the chat clause entirely when no chat depends on it', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1', name: 'Lonely' })]);
    useOtherBenchStore.getState().setModels([makeModel({ id: 'm1', connectionId: 'conn-1' })]);
    useOtherBenchStore.getState().setProfiles([]);
    mockedDelete.mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(screen.getByRole('button', { name: /^delete$/i }));

    await waitFor(() => expect(mockedDelete).toHaveBeenCalled());
    const message = confirmSpy.mock.calls[0]?.[0] ?? '';
    expect(message).toMatch(/1 model/i);
    expect(message).toMatch(/0 profiles/i);
    expect(message).not.toMatch(/chat/i);

    confirmSpy.mockRestore();
  });

  it('does not delete when the confirmation is declined', async () => {
    useOtherBenchStore.getState().setConnections([makeConnection({ id: 'conn-1' })]);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const user = userEvent.setup();

    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));
    await user.click(within(screen.getByTestId('connection-form')).getByRole('button', { name: /^delete$/i }));

    expect(mockedDelete).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("reads the profiles again when a connection's kind changed, and only then", async () => {
    const user = userEvent.setup();
    const policy = makeProfile().toolPolicy;
    const now = makeProfile({ toolPolicy: { ...policy, agentUserSettings: false } });
    vi.mocked(api.profiles.list).mockReset().mockResolvedValue([now]);
    useOtherBenchStore.getState().setConnections([makeConnection({ kind: 'claude_code' })]);
    useOtherBenchStore.getState().setProfiles([makeProfile({ toolPolicy: { ...policy, agentUserSettings: true } })]);
    render(<ConnectionsPanel />);
    await user.click(screen.getByTestId('connection-row-conn-1'));

    mockedPatch.mockResolvedValue(makeConnection({ kind: 'claude_code' }));
    await user.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(mockedPatch).toHaveBeenCalledTimes(1));
    expect(api.profiles.list).not.toHaveBeenCalled();

    mockedPatch.mockResolvedValue(makeConnection({ kind: 'ollama' }));
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'ollama');
    await user.click(screen.getByRole('button', { name: /^save/i }));
    await waitFor(() => expect(useOtherBenchStore.getState().profiles).toEqual([now]));

    // The profiles kept here are old then, and may not be sent back unnoticed.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.profiles.list).mockRejectedValue(new Error('offline'));
    mockedPatch.mockResolvedValue(makeConnection({ kind: 'claude_code' }));
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'claude_code');
    await user.click(screen.getByRole('button', { name: /^save/i }));
    expect(await screen.findByText(/reload the page/i)).toBeInTheDocument();
    expect(useOtherBenchStore.getState().connections[0]!.kind).toBe('claude_code');
    logged.mockRestore();
  });

  it('explains the Claude Code backends when that kind is picked', async () => {
    const user = userEvent.setup();
    render(<ConnectionsPanel />);

    await user.click(screen.getByRole('button', { name: '+ New connection' }));
    await user.selectOptions(screen.getByLabelText('Connection kind'), 'claude_code');

    expect(screen.getByPlaceholderText('Leave empty to use your Claude login')).toBeInTheDocument();
    expect(screen.getByText(/http:\/\/localhost:11434/)).toBeInTheDocument();
  });
});
