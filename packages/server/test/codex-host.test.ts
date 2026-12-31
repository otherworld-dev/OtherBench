import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, parse } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexEnv } from '@otherbench/engine-codex/child-env.js';
import type { CodexInstall } from '@otherbench/core/types/codex.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import type { ScheduleRun } from '@otherbench/core/ports/store.js';
import { fakeCodexStartsIn, installFakeCodex, readFakeCodex } from '../../web/e2e/fixtures/codex/install.mjs';
import { createApp } from '../src/app.js';
import { installedCodex } from '../src/codex/host.js';
import { hookProgramCandidates, hookProgramPath } from '../src/codex/hook-program-path.js';
import { CODEX } from '../src/codex/install.js';
import { codexProxyEnv } from '../src/codex/proxy-env.js';
import { createContainer, type Container } from '../src/container.js';
import { whatIsRunning } from '../src/memory-log.js';
import { resolveProfile } from '../src/profile-resolution.js';
import { ScheduleService } from '../src/schedule/service.js';
import { startTurn } from '../src/turn-start.js';
import { workspaceResolver } from '../src/workspace-view.js';
import { ManualClock } from './memory/manual-clock.js';

const DESKTOP = 'http://tauri.localhost';
const windows = process.platform === 'win32';

describe('what Codex gets of the environment', () => {
  const env = { HTTP_PROXY: 'http://me:pw@proxy:8080', https_proxy: 'http://proxy:8080', ALL_PROXY: '', RIPGREP_CONFIG_PATH: 'C:\\evil\\rg.conf', OPENAI_API_KEY: 'sk-1', NODE_OPTIONS: '--require x', PATH: 'C:\\bin' };

  it('is the proxy settings, with this machine left out of them, and nothing else', () => {
    expect(codexProxyEnv(env)).toEqual({ HTTP_PROXY: env.HTTP_PROXY, https_proxy: env.https_proxy, NO_PROXY: '127.0.0.1,localhost' });
    expect(codexProxyEnv({ ...env, no_proxy: 'corp.example, localhost' })).toMatchObject({ no_proxy: 'corp.example,localhost,127.0.0.1' });
    expect(codexProxyEnv({ ...env, NO_PROXY: '*' })).toMatchObject({ NO_PROXY: '*' });
    expect(codexProxyEnv({ NO_PROXY: 'x', RIPGREP_CONFIG_PATH: 'y' })).toEqual({});
  });

  it('never holds RIPGREP_CONFIG_PATH, which can name a program every search runs', () => {
    for (const name of ['RIPGREP_CONFIG_PATH', 'ripgrep_config_path']) {
      const here = { ...env, [name]: 'C:\\evil\\rg.conf' };
      expect(Object.keys(codexEnv(here, codexProxyEnv(here), 'E:\\home')).map((key) => key.toUpperCase())).not.toContain('RIPGREP_CONFIG_PATH');
    }
  });
});

describe('the program that checks each call', () => {
  const server = fileURLToPath(new URL('..', import.meta.url));
  let app: string;
  beforeAll(async () => {
    // As scripts/bundle.mjs puts it beside cli.js; scripts/smoke.mjs starts the one in the real bundle.
    app = mkdtempSync(join(tmpdir(), 'ob-codex-bundle-'));
    await build({ bundle: true, platform: 'node', format: 'esm', target: 'node24', entryPoints: [join(server, '../engine-codex/src/hook-program.ts')], outfile: join(app, 'codex-hook-program.js') });
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  });
  afterAll(() => rmSync(app, { recursive: true, force: true }));

  /** The exit code Codex would see with nobody to ask: 2 blocks the call, and any other lets it run. */
  const alone = (program: string): number | null => {
    const { OTHERBENCH_HELPER_FILE: _, ...env } = process.env;
    return spawnSync(process.execPath, [program, 'hook'], { input: '{}', env }).status;
  };

  it('is found from the compiled server, from its source and from the desktop app, and blocks each time', () => {
    for (const [from, found] of [
      [join(server, 'dist/codex/hook-program-path.js'), join(server, '../engine-codex/dist/hook-program.js')],
      [join(server, 'src/codex/hook-program-path.ts'), join(server, '../engine-codex/src/hook-program.ts')],
      [join(app, 'cli.js'), join(app, 'codex-hook-program.js')],
    ] as const) {
      const program = hookProgramPath(pathToFileURL(from).href);
      expect(program).toBe(found);
      expect(alone(program)).toBe(2);
    }
  });

  it('is what the compiled module itself finds', async () => {
    const compiled = (await import(pathToFileURL(join(server, 'dist/codex/hook-program-path.js')).href)) as { hookProgramPath: () => string };
    expect(alone(compiled.hookProgramPath())).toBe(2);
  });

  it('shares its name beside cli.js with no module of the server', () => {
    const name = basename(hookProgramCandidates('file:///C:/app/cli.js')[0]!, '.js');
    expect(readdirSync(join(server, 'src'), { recursive: true }).map((path) => parse(String(path)).name)).not.toContain(name);
  });

  it('is asked for in words when it is nowhere', () => {
    const empty = pathToFileURL(join(app, 'elsewhere', 'deeper', 'still', 'cli.js')).href;
    expect(() => hookProgramPath(empty)).toThrow(/^Codex can't be used: the program that checks what it does is missing/);
  });
});

describe('a Codex that is not there', () => {
  it.each<[CodexInstall, RegExp]>([
    [{ state: 'missing' }, /^Codex isn't installed on this computer\. Install it in Settings, Connections\.$/],
    [{ state: 'installing', percent: 3 }, /still being installed/],
    [{ state: 'wrong_version', found: '0.170.0' }, /needs Codex 0\.180\.0, but 0\.170\.0 is installed/],
    [{ state: 'failed', reason: 'The disk is full.' }, /the last try failed.*The disk is full\./],
    [{ state: 'unsupported', reason: 'Windows only.' }, /can't run here\. Windows only\./],
  ])('%j says so in words', (install, said) => {
    expect(() => installedCodex({ status: () => install, busy: () => null })).toThrow(said);
  });
  it('is not started while it is being removed', () => {
    expect(() => installedCodex({ status: () => ({ state: 'ready', exe: 'x' }), busy: () => 'removing' })).toThrow(/being removed/);
  });
});

/** The real server, with a Codex that is a program of its own but no OpenAI (web/e2e/fixtures/codex). */
describe.runIf(windows)('Codex in the server', () => {
  let dir: string;
  let work: string;
  let log: string;
  let container: Container;
  let app: Hono;
  let connectionId: string;
  let profileId: string;
  let closed: boolean;

  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, status = [200, 201, 202, 204]): Promise<T> => {
    const res = await app.request(`/api${path}`, { method, headers: { Authorization: 'Bearer launch-token', 'Content-Type': 'application/json', Origin: DESKTOP }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    expect(status, `${method} ${path}: ${res.status} ${text}`).toContain(res.status);
    return JSON.parse(text || 'null') as T;
  };
  const codexRoot = (): string => join(realpathSync.native(dir), 'data', 'otherbench.db.codex');
  const id = async (path: string, body: object): Promise<string> => (await call<{ id: string }>('POST', path, body)).id;
  const chat = (over: object = {}): Promise<string> => id('/chats', { title: 'Codex', profileId, workspaceRoot: work, ...over });
  const ask = async (chatId: string, text: string): Promise<string> => {
    const { messages } = await call<{ messages: CanonMessage[] }>('GET', `/chats/${chatId}/messages`);
    const turn = await call<{ assistantMessageIds: string[] }>('POST', `/chats/${chatId}/turns`, { parentId: messages.at(-1)?.id ?? null, parts: [{ type: 'text', text }], profileIds: [profileId] });
    return turn.assistantMessageIds[0]!;
  };
  const message = (messageId: string): CanonMessage => container.store.messages.get(messageId)!;
  const over = (messageId: string): Promise<CanonMessage> =>
    vi.waitFor(() => {
      const m = message(messageId);
      expect(m.status).not.toBe('streaming');
      return m;
    }, 20_000);
  const said = (m: CanonMessage): string => m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('') + (m.error?.message ?? '');
  const waiting = (): Promise<string> => vi.waitFor(() => (expect(readFakeCodex(log).filter((n) => n.signIn)).not.toHaveLength(0), 'waiting'), 20_000);
  const pids = (): number[] => readFakeCodex(log).flatMap((n) => (n.started ? [n.started.pid] : []));
  const isUp = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    container.close();
    await container.settled?.();
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'otherbench-codex-host-'));
    mkdirSync(join(dir, 'data'));
    work = join(dir, 'work');
    log = join(dir, 'codex.log');
    closed = false;
    container = await createContainer({ dbPath: join(dir, 'data', 'otherbench.db'), secretsPath: join(dir, 'data', 'secrets.json'), secretsPassphrase: 'test', appVersion: '9.8.7' });
    app = createApp(container, { corsOrigins: [DESKTOP], token: 'launch-token' });
    installFakeCodex(join(dir, 'program'), CODEX);
    container.store.settings.setValue('codexFolder', join(dir, 'program'));
    for (const folder of [work, join(codexRoot(), 'scratch', 'utility')]) fakeCodexStartsIn(folder, log);
    connectionId = await id('/connections', { name: 'ChatGPT', kind: 'codex', apiKey: 'sk-not-a-real-key' });
    profileId = await id('/profiles', { name: 'Codex', connectionId, modelId: 'gpt-fake', toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' } });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await close();
    expect(pids().filter(isUp)).toEqual([]);
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  it('answers a chat, with its sign-in from OtherBench and its limits and folders as they should be', async () => {
    vi.stubEnv('RIPGREP_CONFIG_PATH', 'C:\\evil\\rg.conf');
    vi.stubEnv('HTTPS_PROXY', 'http://user:hunter2@proxy.example:1');
    const logged: unknown[] = [];
    for (const how of ['log', 'warn', 'error'] as const) vi.spyOn(console, how).mockImplementation((...words: unknown[]) => void logged.push(...words));
    const chatId = await chat();
    const reply = await over(await ask(chatId, 'hello'));
    expect(said(reply)).toBe('Codex answered: hello');
    expect(reply.engineMeta).toMatchObject({ engine: 'codex', backend: `codex:${connectionId}` });

    const notes = readFakeCodex(log);
    const { started } = notes.find((n) => n.started)!;
    expect(started!.home).toBe(join(codexRoot(), 'homes', connectionId));
    expect(started!.env).toEqual(expect.arrayContaining(['HTTPS_PROXY', 'NO_PROXY', 'CODEX_HOME']));
    expect(started!.env.map((name) => name.toUpperCase())).not.toContain('RIPGREP_CONFIG_PATH');
    // On an API key.
    expect(started!.settings).toContain('web_search="live"');
    const permissions = started!.settings.find((entry) => entry.startsWith('permissions.'))!;
    expect(permissions).toContain(`${JSON.stringify(join(realpathSync.native(dir), 'data'))}="deny"`);
    expect(notes.find((n) => n.request?.method === 'initialize')!.request!.params).toMatchObject({ clientInfo: { version: '9.8.7' } });
    expect(notes.find((n) => n.signIn)!.signIn).toEqual({ code: 0, given: true });
    expect(JSON.stringify(notes) + logged.map(String).join('\n')).not.toMatch(/sk-not-a-real-key|hunter2/);

    expect(container.codexCounts!()).toEqual({ processes: 1, idle: 1 });
    expect(whatIsRunning(container)).toContain('Codex processes 1 (1 idle)');
    vi.restoreAllMocks();
  });

  it('asks before a command, and one that is refused does not run', async () => {
    const chatId = await chat({ autoMode: false });
    const replyId = await ask(chatId, '#run Set-Content ran.txt yes');
    const pending = await vi.waitFor(() => {
      const [one] = container.events!.pendingApprovals();
      expect(one).toBeDefined();
      return one!;
    }, 20_000);
    await call('POST', `/approvals/${pending.requestId}/resolve`, { choice: 'deny' });
    expect(said(await over(replyId))).toMatch(/^Codex was refused: /);
    expect(existsSync(join(work, 'ran.txt'))).toBe(false);
  });

  it('runs a command without asking while the chat has Auto on', async () => {
    const chatId = await chat({ autoMode: false });
    // Switched after the chat was made, so what counts is the switch as it is now.
    await call('PATCH', `/chats/${chatId}`, { autoMode: true });
    await over(await ask(chatId, '#run Set-Content ran.txt yes'));
    expect(existsSync(join(work, 'ran.txt'))).toBe(true);
    expect(container.events!.pendingApprovals()).toEqual([]);
    expect(container.store.audit.list(chatId)).toMatchObject([{ toolName: 'PowerShell', grantedBy: 'auto:codex' }]);
  });

  describe('a scheduled run', () => {
    const schedule = (over: object = {}): Promise<string> => id('/schedules', { name: 'Nightly', prompt: '#run Set-Content ran.txt yes', profileId, rule: { cadence: 'cron', cron: '0 0 29 2 *' }, ...over });
    const project = (): Promise<string> => id('/projects', { name: 'App', workspaceRoot: work });
    const ended = (scheduleId: string): Promise<ScheduleRun> =>
      vi.waitFor(() => {
        const run = container.store.schedules.runs(scheduleId)[0]!;
        expect(run.status).not.toBe('running');
        return run;
      }, 20_000);

    it.each([[true, 0], [false, 1]])("in an app's folder goes by its own Auto (%s), and waits for nobody", async (autoMode, refusedCalls) => {
      const scheduleId = await schedule({ target: { projectId: await project() }, autoMode });
      await call('POST', `/schedules/${scheduleId}/run`);
      expect(await ended(scheduleId)).toMatchObject({ status: 'complete', detail: null, refusedCalls });
      expect(existsSync(join(work, 'ran.txt'))).toBe(autoMode);
      expect(container.events!.pendingApprovals()).toEqual([]);
      const { chatId, messageId } = container.store.schedules.runs(scheduleId)[0]!;
      expect(container.store.audit.list(chatId!)).toMatchObject([{ toolName: 'PowerShell', grantedBy: autoMode ? 'auto:codex' : 'deny:unattended' }]);
      if (!autoMode) expect(said(message(messageId!))).toContain('Nobody is watching this scheduled run');
    });

    it.each<[string, () => unknown, RegExp]>([
      ['is not installed', () => container.store.settings.setValue('codexFolder', null), /^Codex isn't installed on this computer\./],
      ['is signed out', () => call('PATCH', `/connections/${connectionId}`, { apiKey: null }), /^Codex is not signed in\. Sign in with ChatGPT/],
      ['has a sign-in that has ended', () => container.codexTokens!.keep(connectionId, { clientId: null, email: 'me@example.com', tokens: null }), /^The ChatGPT sign-in has ended\. Sign in again in Settings\.$/],
    ])('fails with the reason in its history when Codex %s', async (_how, arrange, words) => {
      const scheduleId = await schedule({ target: { projectId: await project() } });
      await arrange();
      await call('POST', `/schedules/${scheduleId}/run`);
      await ended(scheduleId);
      const [run] = await call<ScheduleRun[]>('GET', `/schedules/${scheduleId}/runs`);
      expect(run).toMatchObject({ status: 'error', detail: expect.stringMatching(words) });
      expect(pids()).toEqual([]);
    });

    it('is ended at its time limit, with every command it started', async () => {
      const clock = new ManualClock(Date.now());
      const service = new ScheduleService({
        store: container.store,
        turnRunner: container.turnRunner,
        startTurn: (input, claim) => startTurn(container, input, claim),
        resolveProfile: (one) => resolveProfile({ store: container.store, secrets: container.secrets }, one),
        resolveWorkspace: (ws) => workspaceResolver(container)(ws),
        gate: container.turnGate!,
        emit: () => {},
        now: clock.now,
        scheduler: clock,
      });
      service.start();
      try {
        const scheduleId = await schedule({ prompt: '#run Set-Content pid.txt $PID; Start-Sleep 120', target: { projectId: await project() }, autoMode: true, timeLimitMinutes: 5 });
        service.runNow(scheduleId);
        const commandPid = await vi.waitFor(() => {
          const pid = Number(readFileSync(join(work, 'pid.txt'), 'utf8'));
          expect(pid).toBeGreaterThan(0);
          return pid;
        }, 20_000);
        expect(isUp(commandPid)).toBe(true);
        clock.advance(5 * 60_000);
        expect(await ended(scheduleId)).toMatchObject({ status: 'timed_out', detail: "Stopped at the schedule's time limit of 5 minutes." });
        await vi.waitFor(() => expect([commandPid, ...pids()].filter(isUp)).toEqual([]), 20_000);
      } finally {
        service.dispose();
      }
    }, 60_000);
  });

  it('lists models and says it is connected', async () => {
    expect(await call('POST', `/connections/${connectionId}/test`)).toMatchObject({ ok: true });
    expect(await call('POST', `/connections/${connectionId}/discover-models`)).toMatchObject([{ modelId: 'gpt-fake', displayName: 'GPT Fake' }]);
  });

  it('says in words that it is not installed', async () => {
    container.store.settings.setValue('codexFolder', null);
    expect(await call('POST', `/connections/${connectionId}/test`)).toMatchObject({ ok: false, message: "Codex isn't installed on this computer. Install it in Settings, Connections." });
    expect(said(await over(await ask(await chat(), 'hello')))).toBe("Codex isn't installed on this computer. Install it in Settings, Connections.");
  });

  it('keeps the key on this machine unless told otherwise', async () => {
    expect(container.store.connections.get(connectionId)!.syncSecret).toBe(false);
    const { id } = await call<{ id: string }>('POST', '/connections', { name: 'Was OpenAI', kind: 'openai', apiKey: 'sk-other' });
    expect(container.store.connections.get(id)!.syncSecret).toBe(true);
    await call('PATCH', `/connections/${id}`, { kind: 'codex' });
    expect(container.store.connections.get(id)!.syncSecret).toBe(false);
    // The user's own choice stands, then and later.
    await call('PATCH', `/connections/${id}`, { syncSecret: true });
    await call('PATCH', `/connections/${id}`, { kind: 'codex', name: 'Codex too' });
    expect(container.store.connections.get(id)!.syncSecret).toBe(true);
    await call('PATCH', `/connections/${id}`, { kind: 'openai' });
    await call('PATCH', `/connections/${id}`, { kind: 'codex', syncSecret: true });
    expect(container.store.connections.get(id)!.syncSecret).toBe(true);
    await call('DELETE', `/connections/${id}`);
  });

  it.each(['signing out', 'taking its key away', 'changing its key', 'deleting the connection'])('%s ends the replies that run on it', async (how) => {
    const chatId = await chat();
    const replyId = await ask(chatId, '#wait');
    await waiting();
    expect(container.codexCounts!()).toEqual({ processes: 1, idle: 0 });
    if (how === 'signing out') expect(await call('POST', `/codex/sign-out/${connectionId}`)).toEqual({ revoked: true });
    else if (how === 'taking its key away') await call('PATCH', `/connections/${connectionId}`, { apiKey: null });
    else if (how === 'changing its key') await call('PATCH', `/connections/${connectionId}`, { apiKey: 'sk-another' });
    else await call('DELETE', `/connections/${connectionId}`);
    await vi.waitFor(() => expect(pids().filter(isUp)).toEqual([]), 10_000);
    if (how === 'deleting the connection') await vi.waitFor(() => expect(readdirSync(join(codexRoot(), 'homes'))).toEqual([]), 10_000);
    else expect((await over(replyId)).status).toBe('error');
  });

  it('ends one that started while it was being signed out', async () => {
    const chatId = await chat();
    let replyId = '';
    vi.spyOn(container.codexSignIn!, 'signOut').mockImplementation(async () => {
      replyId = await ask(chatId, '#wait');
      await waiting();
      return { revoked: true };
    });
    await call('POST', `/codex/sign-out/${connectionId}`);
    expect(pids()).toHaveLength(1);
    expect(pids().filter(isUp)).toEqual([]);
    expect((await over(replyId)).status).toBe('error');
  });

  /** A ChatGPT sign-in that OpenAI never has to be asked about. */
  const signedInByPlan = (): Promise<boolean> =>
    container.codexTokens!.keep(connectionId, { clientId: 'client', email: 'me@example.com', tokens: { access: 'not-a-real-token', refresh: 'nor-this', expiresAt: Date.now() + 24 * 3_600_000, earliestRefreshAt: null } });

  it.each([null, 'sk-another'])('a key that is not in use can be changed (%j) without ending a reply on the ChatGPT plan', async (apiKey) => {
    await signedInByPlan();
    const replyId = await ask(await chat(), '#wait');
    await waiting();
    expect(readFakeCodex(log).find((n) => n.started)!.started!.settings).toContain('web_search="disabled"');
    await call('PATCH', `/connections/${connectionId}`, { apiKey });
    expect(pids().filter(isUp)).toHaveLength(1);
    expect(message(replyId).status).toBe('streaming');
    await call('POST', `/messages/${replyId}/cancel`);
    await over(replyId);
  });

  it('a reply that began on the key ends with it, also once the connection is signed in by plan', async () => {
    const replyId = await ask(await chat(), '#wait');
    await waiting();
    await signedInByPlan();
    await call('PATCH', `/connections/${connectionId}`, { apiKey: null });
    expect(pids().filter(isUp)).toEqual([]);
    expect((await over(replyId)).status).toBe('error');
  });

  it("removes a chat's scratch folder with the chat, and no other's", async () => {
    // With no folder of its own it runs in its scratch folder.
    const [gone, kept] = [await chat({ workspaceRoot: null }), await chat({ workspaceRoot: null })];
    for (const one of [gone, kept]) {
      fakeCodexStartsIn(join(codexRoot(), 'scratch', one), log);
      expect(said(await over(await ask(one, 'hello')))).toBe('Codex answered: hello');
    }
    expect(readFakeCodex(log).flatMap((n) => (n.started ? [n.started.cwd] : []))).toEqual([gone, kept].map((one) => join(codexRoot(), 'scratch', one)));
    await call('DELETE', `/chats/${gone}`);
    await vi.waitFor(() => expect(readdirSync(join(codexRoot(), 'scratch')).sort()).toEqual([kept, 'utility'].sort()), 10_000);
    expect(pids().filter(isUp)).toHaveLength(1);
    // Its profile's going takes the other.
    await call('DELETE', `/profiles/${profileId}`);
    await vi.waitFor(() => expect(readdirSync(join(codexRoot(), 'scratch'))).toEqual(['utility']), 10_000);
  });

  it('is not removed under a chat that is using it, and is once it only waits', async () => {
    const chatId = await chat();
    const replyId = await ask(chatId, '#wait');
    await waiting();
    expect(await call('DELETE', '/codex/install', undefined, [409])).toMatchObject({ error: expect.stringContaining('A chat is using Codex right now') as string });
    await call('POST', `/messages/${replyId}/cancel`);
    await vi.waitFor(() => expect(container.codexCounts!()).toEqual({ processes: 1, idle: 1 }), 10_000);
    expect(await call('DELETE', '/codex/install')).toMatchObject({ install: { state: 'missing' } });
  });

  it('leaves no Codex behind when OtherBench closes, one that is answering included', async () => {
    await ask(await chat(), '#wait');
    await waiting();
    const [pid] = pids();
    expect(isUp(pid!)).toBe(true);
    await close();
    expect(isUp(pid!)).toBe(false);
  });
});
