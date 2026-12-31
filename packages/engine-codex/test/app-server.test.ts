import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAppServer, type AppServer, type CodexRequestError } from '../src/app-server.js';
import type { ServerNotification } from '../src/protocol/ServerNotification.js';
import { ask, FakeCodex, isRunning, type FakeOptions } from './helpers.js';

let fake: FakeCodex;
beforeEach(() => {
  fake = new FakeCodex();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fake.clean();
});

async function start(options?: FakeOptions, over?: Parameters<FakeCodex['input']>[1]): Promise<AppServer> {
  const server = await startAppServer(fake.input(options, over));
  fake.servers.push(server);
  return server;
}

const line = (message: unknown): string => `${JSON.stringify(message)}\n`;
const b64 = (text: string | Buffer): string => Buffer.from(text).toString('base64');
const warning = (message: string) => ({ method: 'warning', params: { threadId: null, message } });

describe('starting', () => {
  it('says who we are, asks for the experimental methods, then says it is ready', async () => {
    const server = await start();
    await vi.waitFor(async () => {
      const received = await ask<{ method: string; params?: unknown }[]>(server, 'test/received');
      expect(received[0]).toMatchObject({ method: 'initialize', params: { clientInfo: { name: 'OtherBench', title: 'OtherBench', version: '1.2.3' }, capabilities: { experimentalApi: true } } });
      expect(received[1]).toEqual({ method: 'initialized' });
    });
  });

  it('gives each setting as its own -c, in the start folder', async () => {
    const config = ['features.plugins=false', 'permissions.a b."c=d"="read"'];
    const server = await start({}, { config });
    const { argv, cwd } = await ask<{ argv: string[]; cwd: string }>(server, 'test/process');
    expect(argv).toEqual(['-c', config[0], '-c', config[1]]);
    expect(cwd.toLowerCase()).toBe(fake.dir.toLowerCase());
  });

  it("the child's environment holds only allowlisted names", async () => {
    const planted = ['CLAUDE_X', 'ANTHROPIC_API_KEY', 'OTHERBENCH_TOKEN', 'OPENAI_API_KEY', 'CODEX_HOME', 'CODEX_API_KEY', 'SOME_SECRET', 'NODE_OPTIONS'];
    for (const name of planted) vi.stubEnv(name, name === 'NODE_OPTIONS' ? '--no-warnings' : 'planted');
    try {
      const server = await start({}, { env: { FAKE_CODEX: '{}', OB_TOOLS: 'given', codex_home: 'C:\\elsewhere', OTHERBENCH_TOKEN: 'given' } });
      const { env } = await ask<{ env: Record<string, string> }>(server, 'test/process');
      const names = Object.keys(env).map((n) => n.toUpperCase());
      for (const name of planted.filter((n) => n !== 'CODEX_HOME')) expect(names).not.toContain(name);
      expect(names.filter((n) => n === 'CODEX_HOME')).toHaveLength(1);
      expect(env['CODEX_HOME']).toBe(fake.home);
      expect(env['OB_TOOLS']).toBe('given');
      expect(names).toContain('PATH');
      if (process.platform === 'win32') expect(names).toEqual(expect.arrayContaining(['SYSTEMROOT', 'USERPROFILE', 'TEMP']));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a program that never answers is given up on and killed', async () => {
    await expect(startAppServer(fake.input({ silent: true, pidFile: fake.pidFile }, { startTimeoutMs: 3000 }))).rejects.toThrow(/did not answer within 3 s/);
    expect(isRunning(fake.pid())).toBe(false);
  });

  it('a program that ends at once fails with what it said', async () => {
    await expect(startAppServer(fake.input({ exitAtStart: 3, stderr: 'bad setting x' }))).rejects.toThrow(/code 3[\s\S]*bad setting x/);
  });

  it('a missing program fails', async () => {
    await expect(startAppServer(fake.input({}, { exe: join(fake.dir, 'nothing.exe') }))).rejects.toThrow(/could not be started/);
  });

  it('a missing folder is said to be the folder', async () => {
    const cwd = join(fake.dir, 'gone');
    await expect(startAppServer(fake.input({}, { cwd }))).rejects.toThrow(`folder ${cwd}`);
    await expect(startAppServer(fake.input({}, { cwd: join(fake.dir, 'app-server') }))).rejects.toThrow(/folder/);
  });

  it('a bare program name or a relative home is refused', async () => {
    await expect(startAppServer(fake.input({}, { exe: 'codex.exe' }))).rejects.toThrow(/full path/);
    await expect(startAppServer(fake.input({}, { home: 'homes' }))).rejects.toThrow(/full path/);
  });

  it('a start that is called off kills the program', async () => {
    const stop = new AbortController();
    const starting = startAppServer(fake.input({ silent: true, pidFile: fake.pidFile }, { signal: stop.signal }));
    const failed = expect(starting).rejects.toThrow(/called off/);
    const pid = await vi.waitFor(() => {
      const found = fake.pid();
      expect(found).toBeGreaterThan(0);
      return found;
    }, 15_000);
    stop.abort(new Error('called off'));
    await failed;
    expect(isRunning(pid)).toBe(false);
  });
});

describe('messages', () => {
  it('an unknown notification is ignored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {}); // the line that isn't JSON
    const server = await start();
    const got: ServerNotification[] = [];
    const off = server.onNotification((n) => got.push(n));
    await ask(server, 'test/write', { pieces: [b64(line({ method: 'brand/new', params: {} }) + 'not json\n\n' + line(warning('one')))] });
    expect(got).toEqual([warning('one')]);
    off();
    await ask(server, 'test/write', { pieces: [b64(line(warning('two')))] });
    expect(got).toHaveLength(1);
  });

  it('what comes with the answer to initialize waits for the first listener', async () => {
    const server = await start({ afterInitialize: line(warning('early')) + line(warning('second')) });
    const got: ServerNotification[] = [];
    server.onNotification((n) => got.push(n));
    await ask(server, 'test/write', { pieces: [b64(line(warning('late')))] });
    expect(got).toEqual([warning('early'), warning('second'), warning('late')]);
  });

  it('a line split across chunks is read whole', async () => {
    const server = await start();
    const got: ServerNotification[] = [];
    server.onNotification((n) => got.push(n));
    const bytes = Buffer.from(line(warning('caf\u00e9 \u2028 \u{1F600}')) + line(warning('next')));
    const cut = bytes.indexOf(0xc3) + 1; // in the middle of the e-acute
    await ask(server, 'test/write', { pieces: [b64(bytes.subarray(0, 5)), b64(bytes.subarray(5, cut)), b64(bytes.subarray(cut))] });
    expect(got).toEqual([warning('caf\u00e9 \u2028 \u{1F600}'), warning('next')]);
  });

  it('an unknown request is declined', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = await start();
    const handler = vi.fn(async () => ({ decision: 'accept' }));
    server.onRequest(handler);
    expect(await ask(server, 'test/ask', { method: 'brand/new', params: { secret: 'hush' } })).toMatchObject({ error: { code: -32601 } });
    expect(handler).not.toHaveBeenCalled();
    expect(said.mock.calls.flat().join(' ')).toContain('brand/new');
    expect(said.mock.calls.flat().join(' ')).not.toContain('hush');
  });

  it("answers a request with the handler's result, under the id it came with", async () => {
    const server = await start();
    server.onRequest(async (r) => ({ decision: r.method === 'item/fileChange/requestApproval' ? 'accept' : 'decline' }));
    expect(await ask(server, 'test/ask', { id: 0, method: 'item/fileChange/requestApproval', params: {} })).toEqual({ id: 0, result: { decision: 'accept' } });
  });

  it('a request nothing answers, or whose answering fails, is declined in its own words', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = await start();
    const declined: [string, object][] = [
      ['item/commandExecution/requestApproval', { result: { decision: 'decline' } }],
      ['item/permissions/requestApproval', { result: { permissions: {}, scope: 'turn' } }],
      ['mcpServer/elicitation/request', { result: { action: 'decline', content: null, _meta: null } }],
      ['item/tool/call', { result: { success: false } }],
      ['execCommandApproval', { result: { decision: { denied: {} } } }],
      ['account/chatgptAuthTokens/refresh', { error: {} }],
    ];
    const allDeclined = async (): Promise<void> => {
      for (const [method, answer] of declined) expect(await ask(server, 'test/ask', { method, params: {} }), method).toMatchObject(answer);
    };
    await allDeclined();
    server.onRequest(async () => undefined);
    await allDeclined();
    server.onRequest(async () => {
      throw new Error('broken');
    });
    await allDeclined();
  });

  it('a refused request rejects with its method and code, no token in it', async () => {
    const server = await start({}, { env: { FAKE_CODEX: '{}', OB_TOOLS_TOKEN: 'plain-secret-value' } });
    const err = await ask(server, 'test/fail').then(() => null, (e: unknown) => e as CodexRequestError);
    expect(err).toMatchObject({ method: 'test/fail', code: -32600 });
    expect(err!.data).toEqual({ sent: 'Bearer abcdefgh12345678' });
    // Logged or turned to JSON, it shows neither.
    expect(inspect(err) + JSON.stringify(err)).not.toMatch(/abcdefgh|plain-secret/);
  });

  it('what goes to the log has none of the secrets the process was given', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = await start({}, { env: { FAKE_CODEX: '{}', HTTPS_PROXY: 'http://ann:hun%40ter2@proxy.corp' } });
    const broken = (): never => {
      throw new Error('SAID ann hun@ter2 end');
    };
    server.onRequest(async () => broken());
    await ask(server, 'test/ask', { method: 'item/tool/call', params: {} });
    server.onNotification(broken);
    const closed = expect(ask(server, 'test/hang')).rejects.toThrow('SAID [removed] [removed] end');
    void ask(server, 'test/write', { pieces: [b64(line(warning('x')))] }).catch(() => {});
    await closed;
    const logged = log.mock.calls.flat().join('\n');
    expect(logged.match(/SAID \[removed\] \[removed\] end/g)).toHaveLength(2);
    expect(logged).not.toMatch(/ter2/);
  });

  it('a listener that throws ends the process: something may have gone unchecked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const server = await start();
    server.onNotification(() => {
      throw new Error('cannot read this');
    });
    const waiting = expect(ask(server, 'test/hang')).rejects.toThrow(/cannot read this/);
    void ask(server, 'test/write', { pieces: [b64(line(warning('x')))] }).catch(() => {});
    await waiting;
    expect(server.alive).toBe(false);
  });
});

describe('ending', () => {
  it('requests waiting when it exits all fail with its last stderr', async () => {
    const server = await start();
    const waiting = [ask(server, 'test/hang'), ask(server, 'test/hang'), ask(server, 'test/exit', { code: 7, stderr: 'out of cheese, Bearer abc.def-123' })];
    for (const result of await Promise.allSettled(waiting)) {
      expect(result.status).toBe('rejected');
      expect(String((result as PromiseRejectedResult).reason)).toMatch(/code 7[\s\S]*out of cheese/);
      expect(String((result as PromiseRejectedResult).reason)).not.toContain('abc.def');
    }
    expect(await server.exited).toMatchObject({ code: 7, stderr: expect.stringContaining('out of cheese'), leftRunning: true });
    expect(server.alive).toBe(false);
    await expect(server.request('model/list', {})).rejects.toThrow(/code 7/);
    await server.close();
  });

  it('close ends grandchildren', async () => {
    const server = await start();
    const family = await ask<number[]>(server, 'test/family');
    fake.pids.push(...family);
    expect(family.map(isRunning)).toEqual([true, true]);
    const waiting = expect(ask(server, 'test/hang')).rejects.toThrow(/closed/);
    await Promise.all([server.close(), server.close()]);
    await waiting;
    expect(await server.exited).not.toHaveProperty('leftRunning');
    await vi.waitFor(() => expect(family.map(isRunning)).toEqual([false, false]), 5000);
  });

  it('settles though a grandchild it left behind still holds its output open', async () => {
    const server = await start();
    const family = await ask<number[]>(server, 'test/family');
    fake.pids.push(...family);
    void ask(server, 'test/exit', { code: 1 }).catch(() => {});
    expect((await server.exited).code).toBe(1);
    if (process.platform === 'win32') expect(family.map(isRunning)).toEqual([true, true]);
  });
});
