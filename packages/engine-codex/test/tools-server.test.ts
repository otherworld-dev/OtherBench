import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import { VIDEO_FOR_USER_NOTE } from '@otherbench/core/domain/tool-images.js';
import type { ApprovalChoice, ApprovalRequest, ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { FAKE_PNG } from '@otherbench/core/testing/fake-computer.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { BrowserManager } from '@otherbench/tools/browser/manager.js';
import { OtherBenchToolProvider } from '@otherbench/tools/provider.js';
import { FakeFactory, fakeProxy } from '../../tools/test/browser/fakes.js';
import { TOOLS_SERVER_NAME } from '../src/start-config.js';
import { startToolsServer, toolsForCodex, toolsSignature, type ToolsServer } from '../src/tools-server.js';

const spec = (over: Partial<ToolSpec> = {}): ToolSpec => ({
  name: 'mcp__nextcloud__deck_add',
  description: 'Add a Deck card',
  parameters: { type: 'object', properties: { title: { type: 'string' } } },
  risk: 'mutate',
  source: 'mcp',
  serverId: 's1',
  execute: async () => [{ type: 'text', text: 'ok' }],
  ...over,
});

let stop: AbortController;
let running: { tools: ToolSpec[]; ctx: ToolContext } | null;
let server: ToolsServer;
const clients: Client[] = [];

const context = (over: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'c1', messageId: 'm1', profileId: 'p1', workspaceRoot: null, signal: stop.signal, ...over });

/** Starts the server with these tools, and a reply that has them. */
async function serve(tools: ToolSpec[], ctx: Partial<ToolContext> = {}): Promise<void> {
  running = { tools, ctx: context(ctx) };
  server = await startToolsServer(tools, () => running);
}

async function connect(headers: Record<string, string> = { authorization: `Bearer ${server.token}` }): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
  return client;
}

async function callTool(name: string, args: Record<string, unknown> = {}, client?: Client): Promise<CallToolResult> {
  return (await (client ?? (await connect())).callTool({ name, arguments: args })) as CallToolResult;
}

/** One plain request, for what no MCP client would send. */
function send(headers: Record<string, string>, body = '{}', path = '/mcp'): Promise<{ status: number; headers: NodeJS.Dict<string | string[]>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: new URL(server.url).port, path, method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += String(chunk)));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

beforeEach(() => {
  stop = new AbortController();
  running = null;
});

afterEach(async () => {
  stop.abort();
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await server?.close();
});

describe('toolsForCodex', () => {
  const provider = new OtherBenchToolProvider(new InMemoryStore(), new PermissionBroker(new InMemoryStore()), { listFor: () => [], refresh: async () => {}, shutdown: async () => {} });
  const names = async (over: Partial<ToolPolicy>, codexShell: boolean) => {
    const tools = await provider.listTools({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', subagents: true, ...over });
    return toolsForCodex(tools, codexShell).map((tool) => tool.name);
  };
  const reads = ['read_file', 'list_dir', 'search_files'];

  it('the host shell is never listed, nor sub-agents', async () => {
    for (const codexShell of [true, false]) {
      expect(await names({}, codexShell)).not.toContain('run_command');
      expect(await names({}, codexShell)).not.toContain('subagent');
    }
  });

  it('with the shell off, read_file, list_dir and search_files are listed', async () => {
    expect(await names({ shell: false }, false)).toEqual(expect.arrayContaining([...reads, 'write_file', 'edit_file', 'artifact', 'recall']));
  });

  it("with Codex's shell on, only the reads it does itself are left out", async () => {
    const listed = await names({}, true);
    expect(listed).toEqual(expect.arrayContaining(['write_file', 'edit_file', 'artifact', 'recall']));
    for (const read of reads) expect(listed).not.toContain(read);
    expect(toolsForCodex([spec({ name: 'mcp__files__read_file', risk: 'read' })], true)).toHaveLength(1);
  });

  it('the sandboxed shell is kept', async () => {
    expect(await names({ shellRuns: 'sandbox' }, false)).toContain('run_command');
  });
});

describe('who is answered', () => {
  beforeEach(() => serve([spec()]));
  const bearer = () => ({ authorization: `Bearer ${server.token}` });

  it('no token or a wrong one gets 401', async () => {
    expect((await send({})).status).toBe(401);
    for (const authorization of ['Bearer ', 'Bearer wrong', server.token, `Basic ${server.token}`, `Bearer ${server.token}x`]) expect((await send({ authorization })).status).toBe(401);
    await expect(connect({})).rejects.toThrow();
    await expect(connect({ authorization: 'Bearer wrong' })).rejects.toThrow();
    // Said before anything of the request is read.
    expect((await send({}, 'x'.repeat(100), '/elsewhere')).status).toBe(401);
  });

  it('a request with a browser Origin header is refused', async () => {
    for (const origin of ['https://example.com', 'null', server.url]) {
      const answer = await send({ ...bearer(), origin });
      expect(answer.status).toBe(403);
      expect(Object.keys(answer.headers).filter((name) => name.startsWith('access-control'))).toEqual([]);
    }
    expect((await send({ origin: 'https://example.com' })).status).toBe(403);
  });

  it('a request that reached it by another name is refused', async () => {
    const { port } = new URL(server.url);
    for (const host of ['evil.example', `localhost:${port}`, '127.0.0.1', `127.0.0.1:${Number(port) + 1}`]) expect((await send({ ...bearer(), host })).status).toBe(403);
  });

  it('a request that is too long is refused, whether or not it says so', async () => {
    const long = ' '.repeat(20 * 1024 * 1024 + 1);
    expect((await send({ ...bearer(), 'content-length': String(long.length) }, '')).status).toBe(403);
    const said = await new Promise<number>((resolve, reject) => {
      const req = request(server.url, { method: 'POST', headers: { ...bearer(), 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => resolve(res.statusCode!));
      req.on('error', reject);
      req.write(long);
    });
    expect(said).toBe(403);
  });

  it('what is not a request to it is answered as that', async () => {
    expect((await send(bearer(), '{}', '/other')).status).toBe(404);
    expect((await send(bearer(), 'not json')).status).toBe(400);
    expect((await send({ ...bearer(), 'mcp-session-id': 'no-such' })).status).toBe(404);
  });

  it('it listens on this machine alone, with a token of its own each time', async () => {
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const other = await startToolsServer([], () => null);
    expect(other.token).not.toBe(server.token);
    expect(server.token.length).toBeGreaterThanOrEqual(43);
    await other.close();
  });
});

describe('the list', () => {
  it("holds each tool's own words and schema, under names the approval check is told of", async () => {
    await serve([spec(), spec({ name: 'artifact', source: 'artifact', serverId: undefined, parameters: {} })]);
    const { tools } = await (await connect()).listTools();
    expect(tools).toEqual([
      { name: 'nextcloud__deck_add', description: 'Add a Deck card', inputSchema: spec().parameters },
      { name: 'artifact', description: 'Add a Deck card', inputSchema: { type: 'object' } },
    ]);
    expect(server.name).toBe(TOOLS_SERVER_NAME);
    expect(server.name).toMatch(/^otherbench_[0-9a-f]{16}$/);
    expect([...server.toolNames]).toEqual([`mcp__${server.name}__nextcloud__deck_add`, `mcp__${server.name}__artifact`]);
  });

  it('names fit what Codex takes, and two that come to the same stay apart', async () => {
    const long = `mcp__${'a'.repeat(40)}__`;
    const names = ['mcp__s__get-user', 'mcp__s__get_user', 'mcp__s__get.user', `${long}one`, `${long}two`];
    await serve(names.map((name) => spec({ name, execute: async () => name })));
    const listed = (await (await connect()).listTools()).tools.map((tool) => tool.name);
    expect(new Set(listed).size).toBe(names.length);
    for (const full of server.toolNames) expect(full).toMatch(/^[A-Za-z0-9_]{1,64}$/);
    // Each still runs its own tool.
    const client = await connect();
    for (const [i, name] of listed.entries()) expect((await callTool(name, {}, client)).content).toEqual([{ type: 'text', text: names[i] }]);
  });

  it('can be read before a reply runs, and stays as it was at the start', async () => {
    await serve([spec()]);
    running = null;
    const client = await connect();
    expect((await client.listTools()).tools).toHaveLength(1);
    running = { tools: [spec(), spec({ name: 'later' })], ctx: context() };
    expect((await client.listTools()).tools).toHaveLength(1);
    expect(await callTool('later', {}, client)).toMatchObject({ isError: true });
  });

  it('its signature changes with any tool, and not with their order', () => {
    const other = spec({ name: 'recall' });
    const signature = toolsSignature([spec(), other]);
    expect(toolsSignature([other, spec()])).toBe(signature);
    const changes: Partial<ToolSpec>[] = [{ name: 'x' }, { description: 'x' }, { parameters: {} }, { risk: 'read' }, { source: 'addon' }, { serverId: 's2' }];
    for (const change of changes) expect(toolsSignature([spec(change), other])).not.toBe(signature);
    expect(toolsSignature([other])).not.toBe(signature);
  });
});

describe('a call', () => {
  it("runs the running reply's own tool, in its own context", async () => {
    const execute = vi.fn(async () => ({ made: 1 }));
    await serve([spec({ execute: async () => 'the tool of the reply it started with' })]);
    running = { tools: [spec({ execute })], ctx: context({ messageId: 'm2' }) };
    expect(await callTool('nextcloud__deck_add', { title: 'x' })).toEqual({ content: [{ type: 'text', text: '{"made":1}' }] });
    expect(execute).toHaveBeenCalledExactlyOnceWith({ title: 'x' }, expect.objectContaining({ chatId: 'c1', messageId: 'm2' }));
  });

  it('a call with no reply running is an error, not a run', async () => {
    const execute = vi.fn(async () => 'ran');
    await serve([spec({ execute })]);
    const client = await connect();
    running = null;
    expect(await callTool('nextcloud__deck_add', {}, client)).toMatchObject({ isError: true });
    running = { tools: [spec({ execute })], ctx: context() };
    stop.abort();
    expect(await callTool('nextcloud__deck_add', {}, client)).toMatchObject({ isError: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it('a tool this reply lacks, or has as another kind, is not run', async () => {
    const execute = vi.fn(async () => 'ran');
    await serve([spec({ execute })]);
    const client = await connect();
    const others: ToolSpec[][] = [[], [spec({ execute, risk: 'read' })], [spec({ execute, source: 'addon' })], [spec({ execute, serverId: 's2' })]];
    for (const tools of others) {
      running = { tools, ctx: context() };
      expect(await callTool('nextcloud__deck_add', {}, client)).toMatchObject({ isError: true });
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it("is given Codex's own id for it, and hands on what the tool gave as it was", async () => {
    const raw = [{ type: 'image', data: FAKE_PNG.toString('base64'), mimeType: 'image/png' }];
    const seen: (string | undefined)[] = [];
    const tool = spec({ execute: async (_args, ctx) => (seen.push(ctx.toolCallId), raw) });
    await serve([tool]);
    const kept: [string, unknown][] = [];
    const asked: unknown[] = [];
    running = { ...running!, pair: async (name: string, args: unknown) => (asked.push([name, args]), 'exec-1'), keep: (id: string, result: unknown) => void kept.push([id, result]) } as typeof running;
    await callTool('nextcloud__deck_add', { title: 'x' });
    expect(asked).toEqual([[`mcp__${TOOLS_SERVER_NAME}__nextcloud__deck_add`, { title: 'x' }]]);
    expect(seen).toEqual(['exec-1']);
    expect(kept).toEqual([['exec-1', raw]]);
    expect(server.toolName(`mcp__${TOOLS_SERVER_NAME}__nextcloud__deck_add`)).toBe('mcp__nextcloud__deck_add');
    expect(server.toolName('mcp__other__nextcloud__deck_add')).toBeUndefined();
  });

  it('a tool that throws is answered in plain words, with no stack and no token', async () => {
    await serve([
      spec({
        execute: async () => {
          throw new Error(`server went away (Bearer abc.def-1 and ${server.token})\n    at run (C:\\x\\y.js:1:2)\n    at async z`);
        },
      }),
    ]);
    const { content, isError } = await callTool('nextcloud__deck_add');
    expect(isError).toBe(true);
    expect(content).toEqual([{ type: 'text', text: 'server went away (Bearer [hidden] and [hidden])' }]);
  });

  it("a tool's own error is an error", async () => {
    await serve([spec({ execute: async () => ({ error: true, code: 'x', about: 'From the screen.', message: 'Board not found' }) })]);
    expect(await callTool('nextcloud__deck_add')).toEqual({ content: [{ type: 'text', text: 'From the screen.' }, { type: 'text', text: 'Board not found' }], isError: true });
  });

  it("a tool's own error is in plain words too", async () => {
    await serve([spec({ execute: async () => ({ error: true, code: 'x', message: `no answer to Bearer abc.def-1 or ${server.token}\n    at run (C:\\x\\y.js:1:2)` }) })]);
    expect((await callTool('nextcloud__deck_add')).content).toEqual([{ type: 'text', text: 'no answer to Bearer [hidden] or [hidden]' }]);
  });

  it("images go through the same screening as Claude Code's", async () => {
    const png = FAKE_PNG.toString('base64');
    const item = { type: 'image', data: png, mimeType: 'application/pdf' };
    let answer: unknown[] = [item, { type: 'image', data: Buffer.from('%PDF-1.7').toString('base64'), mimeType: 'image/png' }, { type: 'image', attachmentId: 'other', mimeType: 'image/png' }, { type: 'video', data: 'AAAA', mimeType: 'video/mp4' }];
    await serve([spec({ execute: async () => answer })]);
    const client = await connect();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await callTool('nextcloud__deck_add', {}, client)).content).toEqual([
      { type: 'image', data: png, mimeType: 'image/png' },
      { type: 'text', text: '[image not kept]' },
      { type: 'text', text: "[image reference removed: tools can't refer to stored images]" },
      { type: 'text', text: VIDEO_FOR_USER_NOTE },
    ]);
    warn.mockRestore();
    // One reply gets no more than 50, whatever context object each call comes with; the next starts again.
    answer = Array.from({ length: 60 }, () => item);
    const images = async () => {
      running = { ...running!, ctx: { ...running!.ctx } };
      return (await callTool('nextcloud__deck_add', {}, client)).content.filter((c) => c.type === 'image').length;
    };
    expect([await images(), await images()]).toEqual([49, 0]);
    running = { ...running!, ctx: context({ signal: new AbortController().signal }) };
    expect(await images()).toBe(50);
  });
});

describe('ending', () => {
  /** A tool that runs until its signal ends, or for ever. */
  function endless(heeds = true) {
    const seen: AbortSignal[] = [];
    const tool = spec({
      execute: (_args, ctx) =>
        new Promise((resolve) => {
          seen.push(ctx.signal);
          if (heeds) ctx.signal.addEventListener('abort', () => resolve('stopped'));
        }),
    });
    return { tool, seen, started: () => vi.waitFor(() => expect(seen).toHaveLength(1)) };
  }

  it.each([true, false])('Stop ends a running call (a tool that heeds it: %s)', async (heeds) => {
    const { tool, seen, started } = endless(heeds);
    await serve([tool]);
    const answer = callTool('nextcloud__deck_add');
    await started();
    stop.abort();
    await answer;
    expect(seen[0]!.aborted).toBe(true);
  });

  it('a call Codex gives up on is ended, and so is one whose connection goes', async () => {
    const { tool, seen, started } = endless();
    await serve([tool]);
    const client = await connect();
    const cancel = new AbortController();
    const cancelled = client.callTool({ name: 'nextcloud__deck_add' }, undefined, { signal: cancel.signal });
    await started();
    cancel.abort();
    await expect(cancelled).rejects.toThrow();
    await vi.waitFor(() => expect(seen[0]!.aborted).toBe(true));

    const dropped = client.callTool({ name: 'nextcloud__deck_add' });
    dropped.catch(() => {});
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await client.close();
    await expect(dropped).rejects.toThrow();
    await vi.waitFor(() => expect(seen[1]!.aborted).toBe(true));
    expect(stop.signal.aborted).toBe(false);
  });

  it("a call that finished leaves its signal live until the reply ends", async () => {
    const seen: AbortSignal[] = [];
    await serve([spec({ execute: async (_args, ctx) => void seen.push(ctx.signal) })]);
    const client = await connect();
    await callTool('nextcloud__deck_add', {}, client);
    await callTool('nextcloud__deck_add', {}, client);
    // Nor does the connection going afterwards end it.
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen.map((signal) => signal.aborted)).toEqual([false, false]);
    stop.abort();
    expect(seen.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it('a reply keeps hold of its browser page from one call to the next', async () => {
    const browser = new BrowserManager({ factory: new FakeFactory(), startProxy: fakeProxy().start });
    try {
      await serve([
        spec({
          execute: async (_args, ctx) => {
            await browser.acquire(ctx.chatId, ctx.messageId, ctx.signal, []);
            return 'ok';
          },
        }),
      ]);
      const client = await connect();
      const other = () => browser.acquire('c1', 'another reply', new AbortController().signal, []);
      for (let i = 0; i < 2; i++) {
        expect((await callTool('nextcloud__deck_add', {}, client)).isError).toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 50));
        await expect(other()).rejects.toThrow();
      }
      stop.abort();
      await other();
    } finally {
      await browser.closeAll();
    }
  });

  it('a call left over from one reply ends with it, whatever runs next', async () => {
    const { tool, seen, started } = endless(false);
    await serve([tool]);
    const client = await connect();
    const left = callTool('nextcloud__deck_add', {}, client);
    await started();
    const next = new AbortController();
    running = { tools: [spec({ execute: async () => 'next' })], ctx: context({ messageId: 'm2', signal: next.signal }) };
    stop.abort();
    expect((await left).isError).toBe(true);
    expect(seen[0]!.aborted).toBe(true);
    expect((await callTool('nextcloud__deck_add', {}, client)).content).toEqual([{ type: 'text', text: 'next' }]);
    expect(next.signal.aborted).toBe(false);
  });

  it('of the connections Codex left behind only the last 20 are kept, and any with a call running', async () => {
    const { tool, seen, started } = endless();
    await serve([tool]);
    const busy = await connect();
    const answer = callTool('nextcloud__deck_add', {}, busy);
    await started();
    const idle = await connect();
    const used = await connect();
    for (let i = 0; i < 17; i++) await connect();
    // The first of the idle ones, but no longer the longest idle.
    await idle.listTools();
    await connect();
    await expect(used.listTools()).rejects.toThrow();
    expect((await idle.listTools()).tools).toHaveLength(1);
    expect(seen[0]!.aborted).toBe(false);
    stop.abort();
    await answer;
  });

  it('closing it ends the running calls and every connection', async () => {
    const { tool, seen, started } = endless(false);
    await serve([tool]);
    const answer = callTool('nextcloud__deck_add');
    answer.catch(() => {});
    await started();
    await Promise.all([server.close(), server.close()]);
    expect(seen[0]!.aborted).toBe(true);
    await expect(send({ authorization: `Bearer ${server.token}` })).rejects.toThrow('ECONNREFUSED');
  });
});

describe('through the real approval', () => {
  let folder: string;
  let store: InMemoryStore;
  let provider: OtherBenchToolProvider;
  let cards: ApprovalRequest[];
  let answer: ApprovalChoice | null;

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'ob-codex-tools-'));
    store = new InMemoryStore();
    cards = [];
    answer = { choice: 'once' };
    provider = new OtherBenchToolProvider(store, new PermissionBroker(store), { listFor: () => [], refresh: async () => {}, shutdown: async () => {} });
    provider.onApprovalEvent((event) => {
      if (event.type !== 'request') return;
      cards.push(event.request);
      if (answer) provider.resolveApproval(event.request.id, answer);
    });
    const tools = await provider.listTools({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' });
    await serve(toolsForCodex(tools, true), { workspaceRoot: folder });
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  it("a tool's card is raised once", async () => {
    expect((await callTool('write_file', { path: 'a.txt', content: 'x' })).isError).toBeUndefined();
    expect(readFileSync(join(folder, 'a.txt'), 'utf8')).toBe('x');
    expect(cards).toHaveLength(1);
    expect(store.audit.list('c1').map((row) => [row.toolName, row.grantedBy])).toEqual([['write_file', 'ask:once']]);
  });

  it('a card that is denied runs nothing', async () => {
    answer = { choice: 'deny' };
    expect((await callTool('write_file', { path: 'a.txt', content: 'x' })).isError).toBe(true);
    expect(existsSync(join(folder, 'a.txt'))).toBe(false);
  });

  it('a write to AGENTS.md raises a card even with an Always grant', async () => {
    store.grants.create({ id: 'g1', chatId: null, profileId: 'p1', toolName: 'write_file', source: 'fs', scope: 'always', constraint: null, expiresAt: null });
    const client = await connect();
    await callTool('write_file', { path: 'a.txt', content: 'x' }, client);
    expect(cards).toHaveLength(0);
    expect((await callTool('write_file', { path: 'AGENTS.md', content: 'x' }, client)).isError).toBeUndefined();
    expect(cards).toMatchObject([{ toolName: 'write_file', onceOnly: true }]);
    expect(readFileSync(join(folder, 'AGENTS.md'), 'utf8')).toBe('x');
  });

  it('a card left over from a reply that ended is no use to the next', async () => {
    answer = null;
    const call = callTool('write_file', { path: 'a.txt', content: 'x' });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    running = { ...running!, ctx: { ...running!.ctx, messageId: 'm2', signal: new AbortController().signal } };
    stop.abort();
    expect((await call).isError).toBe(true);
    expect(provider.resolveApproval(cards[0]!.id, { choice: 'once' })).toBe(false);
    expect(existsSync(join(folder, 'a.txt'))).toBe(false);
  });

  it('Stop takes a waiting card down, and nothing is written', async () => {
    answer = null;
    const call = callTool('write_file', { path: 'a.txt', content: 'x' });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    stop.abort();
    expect((await call).isError).toBe(true);
    await vi.waitFor(() => expect(store.audit.list('c1').map((row) => row.grantedBy)).toEqual(['deny:cancelled']));
    expect(existsSync(join(folder, 'a.txt'))).toBe(false);
  });
});
