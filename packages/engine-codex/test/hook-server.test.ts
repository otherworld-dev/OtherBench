import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { connect, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideEscalation } from '../src/hook-gate.js';
import { HELPER_FILE_ENV, HookServer, type HookProcess, type TokenSource } from '../src/hook-server.js';
import { HookChat, windows } from './hook-helpers.js';

// Node runs the TypeScript as it is, so this is the program itself.
const PROGRAM = fileURLToPath(new URL('../src/hook-program.ts', import.meta.url));
const TOKEN = 'tok-1.abc_DEF-123';

let chat: HookChat;
let server: HookServer;
let tokens: TokenSource & { current: ReturnType<typeof vi.fn> };
let codex: HookProcess;
const servers: HookServer[] = [];
const others: Server[] = [];
const register = (home = chat.home, over = {}) => server.register({ home, connectionId: 'conn1', chatId: 'c1', ...over });
beforeEach(async () => {
  chat = new HookChat();
  tokens = { current: vi.fn(async () => ({ token: TOKEN, expiresAt: null })) };
  server = await HookServer.start({ program: PROGRAM, tokens });
  servers.push(server);
  codex = await register();
  codex.reply = chat.reply();
});
afterEach(async () => {
  vi.restoreAllMocks();
  chat.stop.abort();
  await Promise.all(servers.splice(0).map((s) => s.close()));
  for (const other of others.splice(0)) {
    other.closeAllConnections();
    other.close();
  }
  chat.clean();
});

const input = (command = 'npm test', over: object = {}): string =>
  JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', turn_id: 't1', tool_use_id: 'call1', tool_name: 'Bash', tool_input: { command }, cwd: chat.work, ...over });

interface Told {
  port: number;
  secret: string;
  hookMs: number;
  tokenMs: number;
}
const fileOf = (of: HookProcess): string => of.env[HELPER_FILE_ENV]!;
const told = (of: HookProcess = codex): Told => JSON.parse(readFileSync(fileOf(of), 'utf8')) as Told;

/** What Codex does: runs the program, writes the call to it, and reads what it says. */
function run(what: 'hook' | 'token', { text = input(), of = codex, env = {} } = {}): Promise<{ code: number | null; out: string; err: string }> {
  const { command, args } = of[what];
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: { SystemRoot: process.env.SystemRoot ?? '', ...of.env, ...env }, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => {});
    child.stdin.end(text);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}
const reasonIn = (out: string): string => {
  const { hookSpecificOutput: said } = JSON.parse(out) as { hookSpecificOutput: Record<string, string> };
  expect(said).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
  return said.permissionDecisionReason!;
};
/** Something else on the port the program was told. */
async function standIn(answer: Parameters<typeof createServer>[1], ms = 5_000): Promise<Record<string, string>> {
  const other = createServer(answer as never);
  others.push(other);
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  return tellIt({ port: (other.address() as AddressInfo).port, hookMs: ms, tokenMs: ms });
}
function tellIt(over: Partial<Told>): Record<string, string> {
  const file = join(chat.base, `told-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify({ ...told(), ...over }));
  return { [HELPER_FILE_ENV]: file };
}

function post(path: string, { headers = {}, body = input(), method = 'POST' }: { headers?: Record<string, string>; body?: string | Buffer; method?: string } = {}): Promise<{ status: number; body: string }> {
  const { port, secret } = told();
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { 'x-otherbench-secret': secret, ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('the hook program', () => {
  it('says nothing and exits 0 for a yes', async () => {
    expect(await run('hook')).toEqual({ code: 0, out: '', err: '' });
    expect(chat.cards).toHaveLength(1);
  });
  it("prints the user's no", async () => {
    chat.answer = { choice: 'deny' };
    const { code, out } = await run('hook');
    expect(code).toBe(0);
    expect(reasonIn(out)).toBe('The user denied this tool call.');
  });
  it('prints a reason in plain ASCII, whatever is in it', async () => {
    const { out } = await run('hook', { text: input('x', { tool_name: 'größe\u2028' }) });
    expect(out).toMatch(/^[\x20-\x7e]+$/);
    expect(reasonIn(out)).toContain('größe\u2028');
  });
  it('blocks when OtherBench has gone', async () => {
    await server.close();
    expect(await run('hook')).toMatchObject({ code: 2, out: '' });
  });
  it('blocks with a wrong secret', async () => {
    const got = await run('hook', { env: tellIt({ secret: 'f'.repeat(64) }) });
    expect(got).toMatchObject({ code: 2, out: '' });
    expect(got.err).toContain('403');
    expect(chat.cards).toEqual([]);
  });
  it('blocks when the answer comes too late', async () => {
    expect(await run('hook', { env: await standIn((_req, res) => setTimeout(() => res.end('{"allow":true}'), 3_000), 300) })).toMatchObject({ code: 2, out: '', err: expect.stringContaining('in time') });
  });
  it.each([
    ['nothing', ''],
    ['no JSON', 'yes'],
    ['null', 'null'],
    ['an empty object', '{}'],
    ['a yes in text', '{"allow":"true"}'],
    ['a yes and a no', '{"allow":true,"deny":7}'],
    ['a yes as 1', '{"allow":1}'],
    ['a list', '[true]'],
  ])('blocks when the answer is rubbish: %s', async (_what, answer) => {
    expect(await run('hook', { env: await standIn((_req, res) => res.end(answer)) })).toMatchObject({ code: 2, out: '' });
  });
  it('blocks a yes that came with another status, or was cut off', async () => {
    expect(await run('hook', { env: await standIn((_req, res) => res.writeHead(500).end('{"allow":true}')) })).toMatchObject({ code: 2, out: '' });
    const cut = await standIn((_req, res) => {
      res.writeHead(200, { 'content-length': '500' });
      res.write('{"allow":true}', () => res.destroy());
    });
    expect(await run('hook', { env: cut })).toMatchObject({ code: 2, out: '' });
  });
  it('blocks when its file is missing, unreadable or says too little, and in no known mode', async () => {
    rmSync(fileOf(codex));
    expect(await run('hook')).toMatchObject({ code: 2, out: '' });
    const bad = join(chat.base, 'bad.json');
    for (const text of ['', '{', '[]', '{"port":1}']) {
      writeFileSync(bad, text);
      expect(await run('hook', { env: { [HELPER_FILE_ENV]: bad } })).toMatchObject({ code: 2, out: '' });
    }
    expect(await run('hook', { of: { ...codex, hook: { ...codex.hook, args: [PROGRAM, 'other'] } } })).toMatchObject({ code: 2, out: '' });
  });
  it('blocks a call it cannot make sense of', async () => {
    for (const text of ['', 'x', input('x', { turn_id: undefined })]) expect(await run('hook', { text })).toMatchObject({ code: 2, out: '' });
  });
});

describe('the token program', () => {
  it('token mode prints CodexTokens.current() and nothing else, and a second call after expiry gets the refreshed one', async () => {
    expect(await run('token', { text: '' })).toEqual({ code: 0, out: TOKEN, err: '' });
    tokens.current.mockResolvedValue({ token: 'tok-2', expiresAt: 5 });
    expect(await run('token', { text: '' })).toEqual({ code: 0, out: 'tok-2', err: '' });
    expect(tokens.current.mock.calls).toEqual([['conn1'], ['conn1']]);
  });
  it('token mode exits 1 when signed out, and no part of a sign-in is written anywhere', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    tokens.current.mockRejectedValue(new Error(`refused ${TOKEN}`));
    const got = await run('token', { text: '' });
    expect(got).toMatchObject({ code: 1, out: '' });
    expect(got.err + JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
  });
  it.each([
    ['nothing', ''],
    ['two lines', 'a\nb'],
    ['a page', '<html> </html>'],
  ])('exits 1 when what it gets is no token: %s', async (_what, answer) => {
    expect(await run('token', { text: '', env: await standIn((_req, res) => res.end(answer)) })).toMatchObject({ code: 1, out: '' });
  });
  it('exits 1 with a wrong secret, with OtherBench gone, and too late', async () => {
    expect(await run('token', { text: '', env: tellIt({ secret: 'x' }) })).toMatchObject({ code: 1, out: '' });
    expect(await run('token', { text: '', env: await standIn(() => {}, 200) })).toMatchObject({ code: 1, out: '' });
    await server.close();
    expect(await run('token', { text: '' })).toMatchObject({ code: 1, out: '' });
  });
});

describe('the hook server', () => {
  it('a wrong secret gets 403, as do none and one of a process that has ended', async () => {
    const { secret } = told();
    for (const headers of [{ 'x-otherbench-secret': `${secret}0` }, { 'x-otherbench-secret': '' }]) for (const path of ['/hook', '/token']) expect(await post(path, { headers })).toEqual({ status: 403, body: '' });
    const ended = told();
    await codex.close();
    expect(existsSync(fileOf(codex))).toBe(false);
    codex = await register();
    expect(await post('/token', { headers: { 'x-otherbench-secret': ended.secret } })).toMatchObject({ status: 403 });
    expect(tokens.current).not.toHaveBeenCalled();
  });
  it('refuses what a web page could send', async () => {
    const { port } = told();
    for (const headers of [{ origin: 'http://evil.example' }, { origin: 'null' }, { host: 'evil.example' }, { host: `localhost:${port}` }] as Record<string, string>[]) expect(await post('/token', { headers })).toEqual({ status: 403, body: '' });
    expect(await post('/token', { method: 'GET', body: '' })).toMatchObject({ status: 403 });
    expect(await post('/other')).toMatchObject({ status: 404 });
  });
  it('listens on this machine alone', async () => {
    const reached = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.2', port: told().port });
      socket.on('connect', () => (socket.destroy(), resolve(true))).on('error', () => resolve(false));
    });
    expect(reached).toBe(false);
  });
  it('bounds what it reads', async () => {
    const answer = await post('/hook', { body: Buffer.alloc(21 * 1024 * 1024, 'x') }).catch(() => ({ status: 413 }));
    expect(answer.status).toBe(413);
  });
  it.each([
    ['another event', { hook_event_name: 'PostToolUse' }],
    ['no id', { tool_use_id: '' }],
    ['a sub-agent', { agent_id: 'a' }],
    ['another machine', { tool_target_is_remote: true }],
    ['no folder', { cwd: null }],
  ])('refuses a call from %s', async (_what, over) => {
    expect(await post('/hook', { body: input('x', over) })).toMatchObject({ status: 400 });
    expect(chat.cards).toEqual([]);
  });
  it('refuses every call with no reply running, or that of another chat, or one that ended while a card waited', async () => {
    codex.reply = null;
    expect((await post('/hook')).body).toContain('No reply is running');
    codex.reply = chat.reply({ ctx: { chatId: 'c2' } });
    expect((await post('/hook')).body).toContain('No reply is running');
    expect(chat.cards).toEqual([]);
    codex.reply = chat.reply();
    chat.answer = null;
    const answer = post('/hook');
    await vi.waitFor(() => expect(chat.cards).toHaveLength(1));
    codex.reply = chat.reply();
    // Its card is taken away with it.
    expect(chat.provider.resolveApproval(chat.cards[0]!.id, { choice: 'once' })).toBe(false);
    expect((await answer).body).toContain('has ended');
  });
  it('ends a reply for a command that waits to leave the sandbox as well', async () => {
    const reply = codex.reply!;
    codex.reply = reply;
    reply.checks.set('call1', { toolName: 'Bash', cwd: chat.work, command: 'x', refused: null, parentToolUseId: null, paths: null });
    codex.reply = null;
    expect(await decideEscalation({ itemId: 'call1', command: 'x', reason: null }, reply)).toEqual({ deny: 'The reply this call was for has ended.' });
  });
  it('takes a waiting card away when Codex stops waiting, and when the process ends', async () => {
    chat.answer = null;
    const resolved = vi.fn();
    chat.provider.onApprovalEvent((event) => event.type === 'resolved' && resolved(event.choice));
    const { command, args } = codex.hook;
    const child = spawn(command, args, { env: { SystemRoot: process.env.SystemRoot ?? '', ...codex.env } });
    child.stdin.end(input());
    await vi.waitFor(() => expect(chat.cards).toHaveLength(1), 5_000);
    child.kill();
    await vi.waitFor(() => expect(resolved.mock.calls).toEqual([['deny']]), 5_000);
    const answer = post('/hook');
    await vi.waitFor(() => expect(chat.cards).toHaveLength(2));
    await codex.close();
    expect((await answer).body).toContain('deny');
  });
  it('refuses a call whose process is closed while a card waits, a yes that came first included', async () => {
    chat.answer = null;
    const waiting = post('/hook');
    await vi.waitFor(() => expect(chat.cards).toHaveLength(1));
    await codex.close();
    expect(chat.provider.resolveApproval(chat.cards[0]!.id, { choice: 'once' })).toBe(false);
    expect((await waiting).body).toContain('deny');

    // The yes is given, and the process closed before it is passed on.
    codex = await register();
    const closing = codex;
    let closed: Promise<void> | undefined;
    closing.reply = chat.reply({
      approvals: {
        requestApproval: async () => {
          queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => void (closed = closing.close()))));
          return { allowed: true, grantedBy: 'ask:once' };
        },
      },
    });
    expect((await post('/hook')).body).toContain('deny');
    await closed;
  });
  it('gives no token once the process is closed', async () => {
    let give: (value: { token: string; expiresAt: null }) => void = () => {};
    tokens.current.mockReturnValue(new Promise((r) => (give = r)));
    const answer = post('/token');
    await vi.waitFor(() => expect(tokens.current).toHaveBeenCalled());
    await codex.close();
    give({ token: TOKEN, expiresAt: null });
    expect(await answer).toEqual({ status: 403, body: '' });
  });
  it('gives each process its own secret and sign-in, with one command line for all of a home', async () => {
    const second = await register(chat.home, { connectionId: 'conn2' });
    expect(second.hook).toEqual(codex.hook);
    expect(second.token).toEqual(codex.token);
    expect(told(second).secret).not.toBe(told().secret);
    await run('token', { text: '', of: second });
    expect(tokens.current).toHaveBeenLastCalledWith('conn2');
    for (const { args } of [codex.hook, codex.token]) expect(args.join(' ')).not.toContain(told().secret);
    expect(JSON.stringify(codex.env)).not.toContain(told().secret);
  });
  it('writes the secret where only this user can read it', () => {
    if (!windows) return expect(statSync(fileOf(codex)).mode & 0o777).toBe(0o600);
    const rights = execFileSync('icacls', [fileOf(codex)], { encoding: 'utf8' }).split(/\r?\n/).filter((line) => /:\(/.test(line));
    expect(rights).toHaveLength(1);
    expect(rights[0]!.toLowerCase()).toContain(process.env.USERNAME!.toLowerCase());
  });
  it('clears up the files of one that ended badly, and no others', async () => {
    const name = (pid: number): string => join(chat.home, `otherbench-helper-${pid}-1-a`);
    for (const pid of [4_000_000_001, process.pid]) {
      mkdirSync(name(pid));
      writeFileSync(join(name(pid), 'ask.json'), '{}');
    }
    writeFileSync(join(chat.home, 'auth.txt'), '');
    await register();
    expect(readdirSync(chat.home)).toEqual(expect.arrayContaining(['auth.txt', `otherbench-helper-${process.pid}-1-a`]));
    expect(existsSync(name(4_000_000_001))).toBe(false);
  });
  it("takes a process's file away when it is closed, and those of all the others when the server is", async () => {
    const [second, third] = [await register(), await register()];
    await second.close();
    expect([codex, second, third].map((of) => existsSync(fileOf(of)))).toEqual([true, false, true]);
    await server.close();
    expect(readdirSync(chat.home)).toEqual([]);
    await third.close();
  });
  it('does not start without its program, by full path', async () => {
    await expect(HookServer.start({ program: join(chat.base, 'none.js'), tokens })).rejects.toThrow('missing');
    await expect(HookServer.start({ program: 'package.json', tokens })).rejects.toThrow('missing');
    mkdirSync(join(chat.base, 'dir.js'));
    await expect(HookServer.start({ program: join(chat.base, 'dir.js'), tokens })).rejects.toThrow('missing');
  });

  describe('tries its program first', () => {
    const program = (text: string): string => {
      const file = join(chat.base, 'program.mjs');
      writeFileSync(file, text);
      return file;
    };
    const start = async (file: string, startMs?: number): Promise<HookServer> => {
      const started = await HookServer.start({ program: file, tokens, ...(startMs === undefined ? {} : { programWaits: { startMs } }) });
      servers.push(started);
      return started;
    };

    it('and starts with the real one, as it is built', async () => {
      const built = join(chat.base, 'built.mjs');
      writeFileSync(built, stripTypeScriptTypes(readFileSync(PROGRAM, 'utf8')));
      await start(built);
    });
    it.each([
      ['lets every call through', 'process.exit(0)', undefined],
      ['ends as a crash does', 'process.exit(1)', undefined],
      ['is no program', 'not one', undefined],
      ['hangs', 'setInterval(() => {}, 1000)', 500],
    ])('and does not with one that %s', async (_name, text, startMs) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const file = program(text);
      const error = await start(file, startMs).then(() => null, (err: Error) => err);
      expect(error?.message).toMatch(/^Codex can't be used: .*doesn't work/);
      expect(error?.message).not.toContain(file);
      expect(log.mock.calls.flat().join(' ')).toContain(file);
    });
    it('without telling it where to ask, and again after it failed', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      process.env[HELPER_FILE_ENV] = 'E:/somewhere';
      try {
        const file = program('process.exit(0)');
        await expect(start(file)).rejects.toThrow("doesn't work");
        program(`process.exit(process.argv[2] === 'hook' && !process.env.${HELPER_FILE_ENV} ? 2 : 0)`);
        await start(file);
      } finally {
        delete process.env[HELPER_FILE_ENV];
      }
    });
  });
});
