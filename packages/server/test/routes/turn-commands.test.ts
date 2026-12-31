import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FILLED_COMMAND } from '@otherbench/core/domain/commands.js';
import { INCOGNITO_LOCK, JOB_LOCK } from '@otherbench/core/domain/chat-lock.js';
import type { CommandRow } from '@otherbench/core/domain/context-lines.js';
import { COMMAND_MID_REPLY } from '@otherbench/core/domain/notes.js';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import type { ChatEngine, EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import { FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ConnectionKind } from '@otherbench/core/types/config.js';
import type { Part } from '@otherbench/core/types/messages.js';
import { createApp } from '../../src/app.js';
import type { Container } from '../../src/container.js';
import { createCommandLibrary } from '../../src/library/commands.js';
import { createProjectTrust } from '../../src/library/trust.js';
import { subscribeAutoTitle } from '../../src/routes/chats.js';
import { StreamRegistry } from '../../src/stream/registry.js';

let tmp: string;
let container: Container;
let asked: EngineRequest[];
let offAutoTitle: () => void;
let engineRows: CommandRow[];
const ROWS: CommandRow[] = [{ name: 'release', description: "Claude's", argumentHint: '', aliases: [] }, { name: 'start', description: 'Start', argumentHint: '', aliases: [] }];

const FILLED = '[Command /release]\nRelease v1 now';
const PART = { type: 'text', text: FILLED, command: { name: 'release', args: 'v1' } };
function put(path: string, body: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\ndescription: About it.\nargument-hint: "[version]"\n---\n${body}`);
}
const mine = (name: string, body: string): void => put(join(tmp, 'data', 'library', 'commands', `${name}.md`), body);
const theirs = (name: string, body: string): void => put(join(tmp, 'project', '.agents', 'commands', `${name}.md`), body);

function profile(id: string, kind: ConnectionKind): void {
  container.store.connections.create({ id: `conn-${id}`, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  container.store.profiles.create({
    id, name: id, description: null, colour: null, connectionId: `conn-${id}`, modelId: 'm', systemPrompt: null, params: {},
    toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: false, archivedAt: null,
  });
}
function chat(over: Record<string, unknown> = {}): string {
  const id = `chat-${container.store.chats.list().length}`;
  container.store.chats.create({ id, title: 'New Chat', profileId: 'api', headMessageId: null, workspaceRoot: join(tmp, 'project'), pinned: false, archivedAt: null, ...over });
  return id;
}

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-turn-commands-')));
  mkdirSync(join(tmp, 'data'));
  mkdirSync(join(tmp, 'project'));
  asked = [];
  engineRows = ROWS;
  const store = new InMemoryStore();
  const engine: ChatEngine = {
    async *stream(req: EngineRequest): AsyncIterable<EngineEvent> {
      asked.push(req);
      // A title call fails, so the chat is named by its first message.
      if (req.purpose === 'utility') throw new Error('no titles here');
      yield { type: 'text-delta', text: 'ok' };
      yield { type: 'finish', usage: { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
    },
    listModels: async () => [],
    testConnection: async () => ({ ok: true, message: 'ok', latencyMs: 0 }),
    listCommands: async ({ profile: p }) => (p.connection.kind === 'claude_code' ? engineRows : []),
  };
  const turnRunner = new TurnRunner(store, engine);
  container = {
    store, engine, turnRunner, secrets: new FakeSecretStore(), registry: {} as never, toolProvider: {} as never, mcpManager: {} as never,
    streamRegistry: new StreamRegistry(turnRunner, store), blobStore: {} as never, close: () => {},
    commands: createCommandLibrary({ dataDir: join(tmp, 'data'), trust: createProjectTrust(store.settings) }),
  };
  offAutoTitle = subscribeAutoTitle(container);
  profile('api', 'mock');
  profile('local', 'lmstudio');
  profile('claude', 'claude_code');
  mine('release', 'Release $ARGUMENTS now');
});
afterEach(async () => {
  await vi.waitFor(() => expect(container.store.messages.listByStatus('streaming')).toEqual([]));
  offAutoTitle();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const request = (path: string, body?: unknown) =>
  createApp(container).request(`/api/chats/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const post = (chatId: string, text: string | Part[], profileIds: string[] = ['api'], parentId: string | null = null) =>
  request(`${chatId}/turns`, { parentId, parts: typeof text === 'string' ? [{ type: 'text', text }] : text, profileIds });
/** The user message a send stored. */
async function stored(chatId: string, text: string | Part[], profileIds?: string[]): Promise<Part[]> {
  const res = await post(chatId, text, profileIds);
  expect(res.status).toBe(202);
  const { userMessageId, userParts } = (await res.json()) as { userMessageId: string; userParts: Part[] };
  const { parts } = container.store.messages.get(userMessageId)!;
  expect(userParts).toEqual(parts);
  return parts;
}

describe('a command the user sends', () => {
  it.each([[['api']], [['local']], [['claude']], [['api', 'claude']]])('is stored and sent as its text, with what was typed, for %j', async (profileIds) => {
    expect(await stored(chat(), '/release v1', profileIds)).toEqual([PART]);
    await vi.waitFor(() => expect(asked.filter((req) => req.purpose !== 'utility')).toHaveLength(profileIds.length));
    for (const req of asked.filter((r) => r.purpose !== 'utility')) expect(req.messages.at(-1)!.parts[0]).toEqual(PART);
  });

  it('keeps its attachments', async () => {
    const id = chat();
    container.store.attachments.create({ id: 'att', chatId: id, messageId: null, filename: 'a.png', mime: 'image/png', size: 1, sha256: 'x', extractedText: null } as never);
    const image: Part = { type: 'image', attachmentId: 'att', mime: 'image/png' };
    expect(await stored(id, [image, { type: 'text', text: '/release v1' }])).toEqual([image, PART]);
  });

  it.each(['/etc/hosts is wrong', 'please /release', '/unknown x', FILLED, '/start d1'])('%j is sent as typed', async (text) => {
    for (const p of ['api', 'claude']) expect(await stored(chat(), text, [p])).toEqual([{ type: 'text', text }]);
  });

  it('is only one because the server says so: a client’s own `command` is dropped', async () => {
    expect(await stored(chat(), [{ type: 'text', text: 'hello', command: { name: 'release', args: 'v1' } }])).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('compacts a Codex chat on the profile that wrote the reply above', async () => {
    profile('codex', 'codex');
    const chatId = chat({ profileId: 'codex' });
    container.store.messages.create({ id: 'u-x', chatId, parentId: null, role: 'user', parts: [{ type: 'text', text: 'q' }], status: 'complete', error: null, producedBy: null });
    container.store.messages.create({
      id: 'a-x', chatId, parentId: 'u-x', role: 'assistant', parts: [{ type: 'text', text: 'a' }], status: 'complete', error: null,
      producedBy: { profileId: 'codex', profileName: 'codex', connectionId: 'conn-codex', modelId: 'm' },
      engineMeta: { engine: 'codex', sessionId: 't1', backend: 'codex', cwd: join(tmp, 'project') },
    });
    const res = await createApp(container).request(`/api/chats/${chatId}/turns`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: 'a-x', parts: [{ type: 'text', text: '/compact' }], profileIds: ['codex'] }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ profileIds: ['codex'], userParts: [{ type: 'context', kind: 'compact' }] });
  });

  it('leaves /clear and /compact alone', async () => {
    mine('clear', 'Boo.');
    mine('compact', 'Boo.');
    expect(await stored(chat(), '/clear', ['claude'])).toEqual([{ type: 'context', kind: 'clear' }]);
    expect(await stored(chat(), '/compact', ['api'])).toEqual([{ type: 'text', text: '/compact' }]);
    expect((await post(chat(), '/compact', ['claude'])).status).toBe(409);
  });

  it('names the chat by what was typed, not by its instructions', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const id = chat();
    await post(id, '/release v1');
    await vi.waitFor(() => expect(container.store.chats.get(id)!.title).toBe('/release v1'));
    const prompt = JSON.stringify(asked.find((req) => req.purpose === 'utility')!.messages);
    expect(prompt).toContain('/release v1');
    expect(prompt).not.toContain('[Command');
  });

  it('is found by what was typed', async () => {
    const id = chat();
    await post(id, '/release v1');
    expect(container.store.messages.searchText('/release v1', 5)).toMatchObject([{ chatId: id, snippet: expect.not.stringContaining('[Command') as string }]);
  });

  it('is sent as typed when edited and sent again after the command has gone', async () => {
    const id = chat();
    expect(await stored(id, '/release v1')).toEqual([PART]);
    rmSync(join(tmp, 'data', 'library', 'commands', 'release.md'));
    // As the edit box sends it: what was typed, beside the first one.
    expect(await stored(id, '/release v1')).toEqual([{ type: 'text', text: '/release v1' }]);
    expect(container.store.messages.roots(id)).toHaveLength(2);
  });

  it('is refused when it makes too long a message, writing nothing', async () => {
    const id = chat();
    const res = await post(id, `/release ${'x'.repeat(MAX_FILLED_COMMAND)}`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ kind: 'command', error: '/release makes a message over 200,000 characters with that text. Send less with it.' });
    expect(container.store.messages.roots(id)).toEqual([]);
  });
});

describe("a project's command", () => {
  beforeEach(() => theirs('deploy', 'Deploy.'));
  const allow = async (): Promise<void> => {
    const { notAllowed } = await container.commands!.list(join(tmp, 'project'));
    createProjectTrust(container.store.settings).allow(notAllowed!.folder, notAllowed!.hash);
  };

  it('sends nothing until it is allowed, and says so', async () => {
    const id = chat();
    const res = await post(id, '/deploy');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ kind: 'command', error: "This project's /deploy isn't allowed yet." });
    expect(container.store.messages.roots(id)).toEqual([]);
    await allow();
    expect(await stored(id, '/deploy')).toEqual([{ type: 'text', text: '[Command /deploy]\nDeploy.', command: { name: 'deploy', args: '' } }]);
  });

  it('is not there in a chat elsewhere', async () => {
    await allow();
    expect(await stored(chat({ workspaceRoot: null }), '/deploy')).toEqual([{ type: 'text', text: '/deploy' }]);
  });
});

describe("a project's command that isn't allowed, where Claude Code answers", () => {
  // As the Deck button sends it.
  const TYPED = '/start d1';
  const refusal = { kind: 'command', error: "This project's /start isn't allowed yet." };
  const send = async (profileIds: string[]): Promise<unknown> => {
    const res = await post(chat(), TYPED, profileIds);
    const json = (await res.json()) as { userParts?: Part[] };
    return res.status === 202 ? json.userParts : json;
  };
  const makes: [string, () => void][] = [
    ['with a header', () => theirs('start', 'Start $ARGUMENTS.')],
    ['with none', () => {
      theirs('start', '');
      writeFileSync(join(tmp, 'project', '.agents', 'commands', 'start.md'), 'Start $ARGUMENTS.');
    }],
  ];

  describe.each(makes)('%s', (_, make) => {
    beforeEach(() => {
      make();
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    it("doesn't stand in the way of one Claude Code lists", async () => {
      expect(await send(['claude'])).toEqual([{ type: 'text', text: TYPED }]);
    });

    it('is refused when Claude Code lists others and not this one', async () => {
      engineRows = [ROWS[0]!];
      expect(await send(['claude'])).toEqual(refusal);
    });

    it("goes to Claude Code when it can't say: a new chat's list is empty, or it doesn't answer", async () => {
      engineRows = [];
      expect(await send(['claude'])).toEqual([{ type: 'text', text: TYPED }]);
      container.engine.listCommands = async () => {
        throw new Error('no list');
      };
      expect(await send(['claude'])).toEqual([{ type: 'text', text: TYPED }]);
    });

    it('is refused for an API profile, and goes as typed to a whole compare with Claude Code in it', async () => {
      expect(await send(['api'])).toEqual(refusal);
      expect(await send(['api', 'claude'])).toEqual([{ type: 'text', text: TYPED }]);
      engineRows = [ROWS[0]!];
      expect(await send(['api', 'claude'])).toEqual(refusal);
    });

    it('waits for the reply to end, as any command of Claude Code’s', async () => {
      container.notes = { isBusy: () => true, hasWaiting: () => false, heldAttachmentIds: () => [], send: vi.fn(async () => ({ id: 'n' })) } as never;
      const note = async (p: string): Promise<unknown> => (await request(`${chat()}/notes`, { text: TYPED, parentId: null, profileIds: [p], clientId: 'c' })).json();
      expect(await note('claude')).toEqual({ kind: 'command', error: COMMAND_MID_REPLY });
      expect(await note('api')).toEqual(refusal);
      engineRows = [];
      expect(await note('claude')).toEqual({ kind: 'command', error: COMMAND_MID_REPLY });
      engineRows = [ROWS[0]!];
      expect(await note('claude')).toEqual(refusal);
    });
  });
});

describe('chats that get no commands', () => {
  const rows = async (id: string): Promise<string[]> => ((await (await request(`${id}/commands?profileId=api`)).json()) as { commands: CommandRow[] }).commands.map((c) => c.name);

  it('a job, a guided chat and one locked in a way not known here have none, even when one is sent', async () => {
    const guided = chat();
    container.store.guidedChats.add({ chatId: guided, addonId: 'helper', addonName: 'Helper', instructions: '', data: [], tools: [] });
    const job = chat();
    container.store.jobChats.add(job, join(tmp, 'project'));
    for (const id of [guided, job, chat({ locked: JOB_LOCK }), chat({ locked: 'guided:glados' }), chat({ locked: 'later' })]) {
      expect(await rows(id), id).toEqual([]);
      const res = await post(id, '/release v1');
      if (res.status !== 202) continue;
      const { userMessageId } = (await res.json()) as { userMessageId: string };
      expect(container.store.messages.get(userMessageId)!.parts, id).toEqual([{ type: 'text', text: '/release v1' }]);
    }
  });

  it('an incognito chat may use this machine’s', async () => {
    const id = chat({ locked: INCOGNITO_LOCK, workspaceRoot: null, memoryExcluded: true });
    expect(await rows(id)).toEqual(['release']);
    expect(await stored(id, '/release v1')).toEqual([PART]);
  });
});

describe('the / menu', () => {
  const list = async (id: string, profileId: string) => ((await (await request(`${id}/commands?profileId=${profileId}`)).json()) as { commands: CommandRow[] }).commands;

  it('has ours first and once, a project’s marked, and Claude’s after them', async () => {
    theirs('deploy', 'Deploy.');
    const { notAllowed } = await container.commands!.list(join(tmp, 'project'));
    createProjectTrust(container.store.settings).allow(notAllowed!.folder, notAllowed!.hash);
    const id = chat();
    expect((await list(id, 'claude')).map((c) => [c.name, c.library])).toEqual([['clear', undefined], ['compact', undefined], ['deploy', 'project'], ['release', 'machine'], ['start', undefined]]);
    expect(await list(id, 'api')).toEqual([
      { name: 'deploy', description: 'About it.', argumentHint: '[version]', aliases: [], library: 'project' },
      { name: 'release', description: 'About it.', argumentHint: '[version]', aliases: [], library: 'machine' },
    ]);
  });
});

describe('while a reply is running', () => {
  it.each(['api', 'claude'])('one is refused, for %s too', async (p) => {
    container.notes = { isBusy: () => true, hasWaiting: () => false, heldAttachmentIds: () => [], send: vi.fn(async () => ({ id: 'n' })) } as never;
    theirs('deploy', 'Deploy.');
    const id = chat();
    const note = async (text: string) => request(`${id}/notes`, { text, parentId: null, profileIds: [p], clientId: 'c' });
    const res = await note('/release v1');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ kind: 'command', error: COMMAND_MID_REPLY });
    expect(await (await note('/deploy')).json()).toEqual({ kind: 'command', error: "This project's /deploy isn't allowed yet." });
    expect((await note('/etc/hosts is wrong')).status).toBe(202);
  });
});
