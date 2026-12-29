import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPUTER_SCREEN_ABOUT } from '@otherbench/core/domain/computer-apps.js';
import { NO_MEMORY_MODEL_MESSAGE } from '@otherbench/core/domain/memory.js';
import { FakeSandbox } from '@otherbench/core/testing/fakes.js';
import type { OtherBenchToolProvider } from '@otherbench/tools/provider.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { encodeHlc } from '@otherbench/core/domain/hlc.js';
import type { SaveToolImage } from '@otherbench/core/domain/tool-images.js';
import { FAKE_PNG, FakeComputerDriver } from '@otherbench/core/testing/fake-computer.js';
import { openDatabase } from '@otherbench/store-sqlite/db.js';
import { MIGRATIONS, runMigrations } from '@otherbench/store-sqlite/migrations/index.js';
import { COMPUTER_NO_SCREENSHOT_REASON } from '@otherbench/tools/computer-tool.js';
import { createApp } from '../src/app.js';
import { DESKTOP_NOT_AVAILABLE_REASON, type DesktopComputerDriver } from '../src/computer/desktop-driver.js';
import { COMPUTER_END_UNCONFIRMED_REASON, ComputerSessions } from '../src/computer/sessions.js';
import { connect, HELLO_OFF, HELLO_ON } from './computer/fake-shell.js';
import { ProjectMemoryService } from '../src/memory/service.js';
import { createContainer, loopbackPortsFromEnv, realFolderPath, resolveSecretsPassphrase, withoutOwnPorts, type Container } from '../src/container.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'otherbench-container-test-'));
});

afterEach(async () => {
  delete process.env['OTHERBENCH_SECRETS_PASSPHRASE'];
  await rm(dir, { recursive: true, force: true });
});

describe('resolveSecretsPassphrase', () => {
  it('uses the passphrase it is given (OTHERBENCH_SECRETS_PASSPHRASE, read by the CLI), without touching the filesystem', async () => {
    const secretsPath = join(dir, 'secrets.json');

    const passphrase = await resolveSecretsPassphrase(secretsPath, 'env-supplied-passphrase');

    expect(passphrase).toBe('env-supplied-passphrase');
    await expect(stat(`${secretsPath}.key`)).rejects.toThrow();
  });

  it('no longer reads OTHERBENCH_SECRETS_PASSPHRASE itself: the CLI scrubs it from the environment before this runs', async () => {
    process.env['OTHERBENCH_SECRETS_PASSPHRASE'] = 'left-in-the-environment';
    const secretsPath = join(dir, 'secrets.json');

    const passphrase = await resolveSecretsPassphrase(secretsPath);

    expect(passphrase).not.toBe('left-in-the-environment');
    expect((await readFile(`${secretsPath}.key`, 'utf8')).trim()).toBe(passphrase);
  });

  it('generates and persists a random passphrase on first call', async () => {
    const secretsPath = join(dir, 'secrets.json');

    const passphrase = await resolveSecretsPassphrase(secretsPath);

    expect(passphrase.length).toBeGreaterThan(20);
    const keyFileContents = (await readFile(`${secretsPath}.key`, 'utf8')).trim();
    expect(keyFileContents).toBe(passphrase);
  });

  // Split out from the test above (rather than an `if (platform !== win32)`
  // inside it) so the Windows skip is visible in the test-runner's own
  // output -- a conditional assertion buried inside a passing test would
  // quietly stop checking anything on this platform without saying so
  // anywhere a reader would notice.
  it.skipIf(process.platform === 'win32')(
    'creates the key file with mode 0600 on POSIX -- a documented no-op on Windows',
    async () => {
      const secretsPath = join(dir, 'secrets.json');

      await resolveSecretsPassphrase(secretsPath);

      const mode = (await stat(`${secretsPath}.key`)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  );

  it('reuses the persisted passphrase on subsequent calls instead of generating a new one', async () => {
    const secretsPath = join(dir, 'secrets.json');

    const first = await resolveSecretsPassphrase(secretsPath);
    const second = await resolveSecretsPassphrase(secretsPath);

    expect(second).toBe(first);
  });

  it('generates independent passphrases for different secrets paths', async () => {
    const a = await resolveSecretsPassphrase(join(dir, 'a.json'));
    const b = await resolveSecretsPassphrase(join(dir, 'b.json'));

    expect(a).not.toBe(b);
  });
});

describe('loopbackPortsFromEnv', () => {
  it('reads comma-separated ports and drops anything that is not one', () => {
    expect(loopbackPortsFromEnv(undefined)).toEqual([]);
    expect(loopbackPortsFromEnv('')).toEqual([]);
    expect(loopbackPortsFromEnv('4766, 5000,abc,0,70000,12.5')).toEqual([4766, 5000]);
    expect(loopbackPortsFromEnv('0x1F90,1e3,+80,-80, ,8080')).toEqual([8080]);
  });
});

describe('withoutOwnPorts', () => {
  it("drops OtherBench's own API and peer ports, and says which", () => {
    expect(withoutOwnPorts([4797, 4796, 4748], [4796, 4748])).toEqual({ ports: [4797], dropped: [4796, 4748] });
    expect(withoutOwnPorts([4797], [undefined, 0])).toEqual({ ports: [4797], dropped: [] });
  });
});

describe('createContainer', () => {
  it("leaves OtherBench's own ports out of OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS, with a warning", async () => {
    const before = process.env['OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS'];
    process.env['OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS'] = '4797,4796,4790';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json'), apiPort: 4796, peerPort: 4790 });
      container.close();
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toContainEqual(expect.stringContaining("names OtherBench's own port(s) 4796, 4790"));
      expect(lines).toContainEqual(expect.stringContaining('may reach 127.0.0.1 on port(s) 4797. This is for tests only.'));
    } finally {
      warn.mockRestore();
      if (before === undefined) delete process.env['OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS'];
      else process.env['OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS'] = before;
    }
  });

  it("makes the model's browser (nothing launches until a call) and closes it with the container", async () => {
    const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    expect(container.browser).toBeDefined();
    expect(container.browser!.state('no-such-chat')).toMatchObject({ open: false });
    const closeAll = vi.spyOn(container.browser!, 'closeAll');
    container.close();
    expect(closeAll).toHaveBeenCalledTimes(1);
  });

  it('wires a working store, secrets, and engine over a real (temp-file) SQLite database', async () => {
    const dbPath = join(dir, 'otherbench.db');
    const secretsPath = join(dir, 'secrets.json');

    const container = await createContainer({ dbPath, secretsPath });
    try {
      // Store: migrations ran, repos are usable.
      const connection = container.store.connections.create({
        id: 'conn-1',
        name: 'Test',
        kind: 'mock',
        baseUrl: null,
        secretRef: null,
        extraHeaders: {},
        status: 'unknown',
        statusMessage: null,
        checkedAt: null,
      });
      expect(container.store.connections.get(connection.id)).toMatchObject({ id: 'conn-1', name: 'Test' });

      // Secrets: round-trips a value.
      await container.secrets.set('conn:conn-1', 'sk-super-secret');
      expect(await container.secrets.get('conn:conn-1')).toBe('sk-super-secret');

      // Engine: the mock connection works with no API key (decision #3).
      const result = await container.engine.testConnection(connection, null);
      expect(result.ok).toBe(true);
    } finally {
      container.close();
    }
  });

  it('accepts :memory: as a database path', async () => {
    const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    expect(container.store.connections.list()).toEqual([]);
    container.close();
  });

  it("wires the overview: checked at startup, and each check's gh login told to paired machines", async () => {
    const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    const overview = container.overview!;
    await overview.refresh();
    expect(overview.view()).toMatchObject({ checking: false, githubLogin: null });
    expect(overview.view().checkedAt).not.toBeNull();

    // The same github the issue routes use: the container's own when set.
    container.github = { notifications: async () => ({ list: [], more: false }), login: async () => 'alex' } as unknown as NonNullable<Container['github']>;
    container.store.apps.create({ id: 'a1', name: 'OtherBench', githubRepo: 'o/ob', deckBoardId: 1 });
    const announce = vi.spyOn(container.peers!, 'announceActivity');
    await overview.refresh();
    expect(overview.githubLogin()).toBe('alex');
    expect(container.peers!.activity().githubLogin).toBe('alex');
    expect(announce).toHaveBeenCalled();
    // Nextcloud isn't set up here: the tile says so.
    expect(overview.view().tiles.find((t) => t.key === 'a1')).toMatchObject({ notifications: [], notificationsError: null, deckError: "Nextcloud isn't set up" });
    container.close();
  });

  it('wires scheduled tasks: a run left running by the previous process is marked as an error at startup', async () => {
    const dbPath = join(dir, 'otherbench.db');
    const secretsPath = join(dir, 'secrets.json');
    const first = await createContainer({ dbPath, secretsPath });
    first.store.connections.create({ id: 'conn', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
    first.store.profiles.create({ id: 'p1', name: 'Mock', description: null, colour: null, connectionId: 'conn', modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: true, archivedAt: null });
    first.store.projects.create({ id: 'proj', name: 'Alpha', workspace: null, defaultProfileId: null });
    first.store.schedules.create({ id: 's1', name: 'S', prompt: 'p', profileId: 'p1', target: { kind: 'project', projectId: 'proj' }, rule: { cadence: 'daily', time: '09:00' }, timezone: 'UTC', enabled: false, nextRunAt: null });
    first.store.schedules.addRun({ id: 'r1', scheduleId: 's1', trigger: 'manual', dueAt: null, startedAt: 1, status: 'running' });
    expect(first.schedules).toBeDefined();
    first.close();

    const second = await createContainer({ dbPath, secretsPath });
    expect(second.store.schedules.runs('s1')[0]).toMatchObject({ status: 'error', detail: 'OtherBench stopped before this run finished.' });
    second.close();
  });

  it("puts Claude Code clean chats' scratch folders next to the database, or in a private temp folder for :memory:", async () => {
    const onDisk = await createContainer({ dbPath: join(dir, 'otherbench.db'), secretsPath: join(dir, 'secrets.json') });
    expect(onDisk.claudeScratchRoot).toBe(join(dir, 'claude-scratch'));
    onDisk.close();
    const a = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    const b = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    expect(a.claudeScratchRoot!.startsWith(tmpdir())).toBe(true);
    expect(existsSync(a.claudeScratchRoot!)).toBe(true);
    expect(a.claudeScratchRoot).not.toBe(b.claudeScratchRoot);
    a.close();
    b.close();
  });

  it('wires project memory: a restart re-queues a project chat that went quiet while the server was down', async () => {
    const dbPath = join(dir, 'otherbench.db');
    const secretsPath = join(dir, 'secrets.json');
    const old = Date.now() - 10 * 60_000;

    const first = await createContainer({ dbPath, secretsPath });
    try {
      expect(first.memory).toBeDefined();
      first.store.connections.create({ id: 'conn', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
      first.store.profiles.create({
        id: 'prof',
        name: 'Mock',
        description: null,
        colour: null,
        connectionId: 'conn',
        modelId: 'mock-standard',
        systemPrompt: null,
        params: {},
        toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
        isDefault: true,
        archivedAt: null,
      });
      first.store.projects.create({ id: 'proj', name: 'Alpha', workspaceRoot: null, defaultProfileId: null });
      first.store.chats.create({ id: 'chat', title: 'Chat', profileId: 'prof', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null, projectId: 'proj' });
      first.store.messages.create({ id: 'u1', chatId: 'chat', parentId: null, role: 'user', parts: [{ type: 'text', text: 'hi' }], status: 'complete', error: null, producedBy: null, createdAt: old });
      first.store.messages.create({
        id: 'a1',
        chatId: 'chat',
        parentId: 'u1',
        role: 'assistant',
        parts: [{ type: 'text', text: 'hello' }],
        status: 'complete',
        error: null,
        producedBy: { profileId: 'prof', profileName: 'Mock', connectionId: 'conn', modelId: 'mock-standard' },
        createdAt: old + 1,
      });
      first.store.chats.update('chat', { headMessageId: 'u1' });
    } finally {
      first.close();
    }

    const second = await createContainer({ dbPath, secretsPath });
    try {
      await second.memory!.idle();
      // The only profile is the mock, which project memory never picks by
      // itself (it can't write a note), so the update fails for want of a
      // model -- which proves the startup sweep ran it.
      expect(second.memory!.lastError('proj')).toMatchObject({ chatId: 'chat', message: NO_MEMORY_MODEL_MESSAGE });
      expect(second.store.chats.get('chat')!.memoryCursor).toBeNull();
    } finally {
      second.close();
    }
  });

  // Task 32 fix round 2, Minor #2: a `:memory:` database's blob write root
  // is a fresh per-process temp directory (resolveAttachmentsRoots) that
  // nothing else will ever reuse -- without cleaning it up, it accumulates
  // forever under %TEMP%/$TMPDIR across every restart and every test run
  // (confirmed: 28 stray `otherbench-attachments-*` directories already there
  // from exactly this, before this fix). Fails against 22cee46: the
  // directory survives `close()` there.
  it(':memory:\'s temp attachments directory is removed once the container is closed', async () => {
    const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    const tempRoot = container.blobStore.root;
    expect(tempRoot).toContain('otherbench-attachments-');
    await expect(stat(tempRoot)).resolves.toBeTruthy();

    container.close();
    // close() removes it best-effort and unawaited (same fire-and-forget
    // pattern as toolProvider.shutdown()), so wait for it -- a fixed short
    // sleep was too tight on a busy machine.
    await vi.waitFor(() => expect(stat(tempRoot)).rejects.toThrow(), { timeout: 5_000, interval: 25 });
  });

  it('a real FILE database\'s attachments directory is NEVER removed on close -- it is the user\'s own attachment storage, not scratch', async () => {
    const dbPath = join(dir, 'otherbench.db');
    const container = await createContainer({ dbPath, secretsPath: join(dir, 'secrets.json') });
    const writeRoot = container.blobStore.root;
    await container.blobStore.put(Buffer.from('a real user attachment'));

    container.close();
    await new Promise((r) => setTimeout(r, 50));

    await expect(stat(writeRoot)).resolves.toBeTruthy();
  });

  it(
    'reconciles a message left "streaming" by a previous process on startup, over a real reopened database -- ' +
      'simulates the process dying mid-turn (kill -9 / power loss / crash): the row is never cleanly closed, so ' +
      'nothing but the next process opening this same file can ever move it out of "streaming"',
    async () => {
      const dbPath = join(dir, 'otherbench.db');
      const secretsPath = join(dir, 'secrets.json');

      // First "process": creates the referential chain a message needs, and
      // a row left mid-stream -- as if TurnRunner.runVariant was still
      // writing to it when this process died, with SOME partial content
      // already checkpointed.
      const first = await createContainer({ dbPath, secretsPath });
      first.store.connections.create({
        id: 'conn-1', name: 'Test', kind: 'mock', baseUrl: null, secretRef: null,
        extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null,
      });
      first.store.models.create({
        id: 'model-1', connectionId: 'conn-1', modelId: 'm', displayName: 'M', source: 'manual',
        supportsVision: false, supportsTools: false, supportsReasoning: false, contextWindow: null,
        maxOutput: null, priceInPer1m: null, priceOutPer1m: null, priceCachedPer1m: null, currency: 'USD',
      });
      first.store.profiles.create({
        id: 'profile-1', name: 'P', description: null, colour: null, connectionId: 'conn-1', modelId: 'model-1',
        systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
        isDefault: false, archivedAt: null,
      });
      first.store.chats.create({ id: 'chat-1', profileId: 'profile-1', title: 'Chat', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
      first.store.messages.create({
        id: 'user-1', chatId: 'chat-1', parentId: null, role: 'user',
        parts: [{ type: 'text', text: 'hello' }], status: 'complete', error: null, producedBy: null,
      });
      first.store.messages.create({
        id: 'msg-orphaned', chatId: 'chat-1', parentId: 'user-1', role: 'assistant',
        parts: [{ type: 'text', text: 'partial answer before the crash' }],
        status: 'streaming', error: null, producedBy: null,
      });
      // No graceful shutdown call exists that would flush a terminal status
      // -- `close()` here only releases the file handle, exactly like a
      // crash would (kill -9 doesn't run any of this process's JS either).
      first.close();

      // Second "process": reopens the SAME database file.
      const second = await createContainer({ dbPath, secretsPath });
      try {
        const reconciled = second.store.messages.get('msg-orphaned');
        expect(reconciled?.status).toBe('error');
        expect(reconciled?.status).not.toBe('streaming');
        expect(reconciled?.error?.message.toLowerCase()).toContain('restart');
        // Partial content survives -- reconciliation never touches parts.
        expect(reconciled?.parts).toEqual([{ type: 'text', text: 'partial answer before the crash' }]);
      } finally {
        second.close();
      }
    }
  );

  it(
    'startup blob sweep (task 32 decision #2c): removes a pre-existing orphan blob, and leaves a still-referenced ' +
      'blob and a stray non-blob file completely alone -- over a real reopened database and a real on-disk BlobStore',
    async () => {
      const dbPath = join(dir, 'otherbench.db');
      const secretsPath = join(dir, 'secrets.json');

      // First "process": seeds a referential chain, an attachment row that
      // legitimately references one blob, and writes a SECOND blob directly
      // via BlobStore with no attachment row at all -- simulating a blob
      // orphaned before this GC existed, or left behind by a crash between
      // a row delete and its (not-yet-existing) blob cleanup.
      const first = await createContainer({ dbPath, secretsPath });
      first.store.connections.create({
        id: 'conn-1', name: 'Test', kind: 'mock', baseUrl: null, secretRef: null,
        extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null,
      });
      first.store.models.create({
        id: 'model-1', connectionId: 'conn-1', modelId: 'm', displayName: 'M', source: 'manual',
        supportsVision: false, supportsTools: false, supportsReasoning: false, contextWindow: null,
        maxOutput: null, priceInPer1m: null, priceOutPer1m: null, priceCachedPer1m: null, currency: 'USD',
      });
      first.store.profiles.create({
        id: 'profile-1', name: 'P', description: null, colour: null, connectionId: 'conn-1', modelId: 'model-1',
        systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
        isDefault: false, archivedAt: null,
      });
      first.store.chats.create({ id: 'chat-1', profileId: 'profile-1', title: 'Chat', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });

      const referencedBlob = await first.blobStore.put(Buffer.from('still referenced -- must survive'));
      first.store.attachments.create({
        id: 'att-referenced', chatId: 'chat-1', messageId: null, filename: 'keep.txt', mime: 'text/plain',
        size: referencedBlob.size, sha256: referencedBlob.sha256, storagePath: referencedBlob.path, extractedText: null,
      });

      const orphanBlob = await first.blobStore.put(Buffer.from('nobody references me any more'));
      // No attachment row for orphanBlob at all -- that's the orphan.

      // A stray, non-blob file sitting inside a real shard directory --
      // must never be treated as a delete candidate, no matter what.
      const strayShardDir = join(first.blobStore.root, referencedBlob.sha256.slice(0, 2));
      const strayPath = join(strayShardDir, 'not-a-blob.txt');
      await writeFile(strayPath, 'definitely not a content-addressed blob');

      first.close();

      // Second "process": reopens the SAME database (and therefore derives
      // the exact same per-database attachments root). Its startup sweep
      // runs before createContainer even returns.
      const second = await createContainer({ dbPath, secretsPath });
      try {
        await expect(stat(orphanBlob.path)).rejects.toThrow(); // swept away
        await expect(stat(referencedBlob.path)).resolves.toBeTruthy(); // untouched
        await expect(stat(strayPath)).resolves.toBeTruthy(); // untouched
      } finally {
        second.close();
      }
    }
  );

  it('startup blob sweep tolerates an attachments directory that does not exist yet (nothing has ever been uploaded)', async () => {
    const dbPath = join(dir, 'otherbench.db');
    const secretsPath = join(dir, 'secrets.json');

    // A fresh database's derived write root never exists on disk yet.
    const container = await createContainer({ dbPath, secretsPath });
    container.close();
  });
});

describe('project memory on startup (final review)', () => {
  it('a throwing sweep() never stops the container being created', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sweep = vi.spyOn(ProjectMemoryService.prototype, 'sweep').mockImplementation(() => {
      throw new Error('sweep exploded');
    });
    try {
      const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
      expect(sweep).toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
      container.close();
    } finally {
      sweep.mockRestore();
      warn.mockRestore();
    }
  });

  it('upgrading a v7 database queues nothing: old chats are not back-filled through the memory model', async () => {
    const dbPath = join(dir, 'v7.db');
    const secretsPath = join(dir, 'secrets.json');
    const old = Date.now() - 60 * 60_000;
    const raw = openDatabase(dbPath);
    runMigrations(raw, MIGRATIONS.filter((m) => m.version < 8));
    raw.exec(`INSERT INTO connection (id, name, kind) VALUES ('conn', 'Mock', 'mock')`);
    raw.exec(`INSERT INTO profile (id, name, connection_id, model_id, is_default) VALUES ('prof', 'Mock', 'conn', 'mock-standard', 1)`);
    raw.exec(`INSERT INTO project (id, name, created_at, updated_at) VALUES ('proj', 'Alpha', 1, 1)`);
    raw.exec(`INSERT INTO chat (id, title, profile_id, project_id, created_at, updated_at) VALUES ('chat', 'Old chat', 'prof', 'proj', 1, 1)`);
    raw.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('u1', 'chat', NULL, 'user', '[{"type":"text","text":"hi"}]', 'complete', ${old})`);
    raw.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('a1', 'chat', 'u1', 'assistant', '[{"type":"text","text":"hello"}]', 'complete', ${old + 1})`);
    raw.exec(`UPDATE chat SET head_message_id = 'u1' WHERE id = 'chat'`);
    raw.close();

    const container = await createContainer({ dbPath, secretsPath });
    try {
      expect(container.store.chats.get('chat')!.memoryCursor).toBe('a1');
      await container.memory!.idle();
      expect(container.memory!.lastError('proj')).toBeNull();
      expect(container.store.projectMemory.get('proj')).toBeNull();
    } finally {
      container.close();
    }
  });
});

describe('createContainer and the sandbox', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('builds one sandbox, hands it to the tool provider, never sets it up by itself, and closes it with the container', async () => {
    vi.stubEnv('OTHERBENCH_SANDBOX', 'fake');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    try {
      const sandbox = container.sandbox as FakeSandbox;
      expect(sandbox).toBeInstanceOf(FakeSandbox);
      expect(sandbox.setupCalls).toBe(0);
      // The provider got it: the sandboxed run_command is relayed for a profile whose shell runs there.
      const policy: ToolPolicy = { fs: 'off', shell: true, shellRuns: 'sandbox', mcpServerIds: [], approvalMode: 'ask_on_mutate', chatMessages: false };
      expect((await (container.toolProvider as OtherBenchToolProvider).relayTools(policy)).map((t) => t.name)).toEqual(['run_command', 'propose_command']);
      container.close();
      await vi.waitFor(() => expect(sandbox.closed).toBe(true));
    } finally {
      warn.mockRestore();
    }
  });

  it("settles once the sandbox has closed, so a shutdown can wait for its agents and mounts; a failed close still settles", async () => {
    vi.stubEnv('OTHERBENCH_SANDBOX', 'fake');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
      let finish!: (err?: Error) => void;
      vi.spyOn(container.sandbox as FakeSandbox, 'close').mockImplementation(() => new Promise<void>((resolve, reject) => (finish = (err) => (err ? reject(err) : resolve()))));
      container.close();
      let settled = false;
      const done = container.settled!().then(() => (settled = true));
      await new Promise((r) => setImmediate(r));
      expect(settled).toBe(false);
      finish(new Error('unmount failed'));
      await done;
      expect(settled).toBe(true);
      expect(error).toHaveBeenCalledWith('[otherbench-server] error closing the sandbox:', expect.any(Error));
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('is unsupported off Windows, so a sandboxed profile gets a refusal rather than a host shell', async () => {
    const container = await createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json') });
    try {
      expect((await container.sandbox!.status()).state).toBe('unsupported');
    } finally {
      container.close();
    }
  });
});

describe('computer use wiring', () => {
  const on = { fs: 'off' as const, shell: false, mcpServerIds: [], approvalMode: 'always_ask' as const, computer: true };
  const off = { fs: 'off' as const, shell: false, mcpServerIds: [], approvalMode: 'always_ask' as const };
  const names = async (container: Container, policy: typeof on | typeof off): Promise<string[]> => (await container.toolProvider.listTools(policy)).map((t) => t.name);
  const open = (computer?: FakeComputerDriver): Promise<Container> =>
    createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json'), ...(computer ? { computer } : {}) });

  beforeEach(() => {
    delete process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'];
  });
  afterEach(() => {
    delete process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'];
  });

  it('offers no computer tool without a driver, even to a profile that turns it on', async () => {
    const container = await open();
    try {
      expect(container.computer).toBeUndefined();
      expect(await names(container, on)).not.toContain('computer');
      // Nor to Claude Code, whose tools are listed apart.
      const relayed = (await (container.toolProvider as unknown as { relayOtherBenchTools: (policy: typeof on) => Promise<{ name: string }[]> }).relayOtherBenchTools(on));
      expect(relayed.map((t) => t.name)).not.toContain('computer');
    } finally {
      container.close();
    }
  });

  it('offers it with a driver, only to a profile that turns it on, and only while the driver can carry it out', async () => {
    const driver = new FakeComputerDriver();
    const container = await open(driver);
    try {
      expect(container.computer?.available()).toBe(true);
      expect(await names(container, on)).toContain('computer');
      expect(await names(container, off)).not.toContain('computer');
      expect(await names(container, { ...off, computer: false })).not.toContain('computer');
      driver.isAvailable = false;
      expect(container.computer?.available()).toBe(false);
      expect(await names(container, on)).not.toContain('computer');
      // Listing the tool starts nothing.
      expect(driver.started).toEqual([]);
    } finally {
      container.close();
    }
  });

  it('wires the fake driver for tests when OTHERBENCH_COMPUTER_FAKE_DRIVER=1, and for no other value', async () => {
    for (const value of ['0', 'true', 'yes', '']) {
      process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'] = value;
      const container = await open();
      try {
        expect(container.computer, JSON.stringify(value)).toBeUndefined();
        expect(await names(container, on), JSON.stringify(value)).not.toContain('computer');
      } finally {
        container.close();
      }
    }
    process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'] = '1';
    // It says so at startup (the next test); kept out of this run's output.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const container = await open();
    try {
      expect(await names(container, on)).toContain('computer');
      expect(await names(container, off)).not.toContain('computer');
      expect(container.computer?.available()).toBe(true);
    } finally {
      container.close();
      warn.mockRestore();
    }
  });

  it('says so at startup when the fake driver is wired, and only then', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const about = (): string[] => warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('OTHERBENCH_COMPUTER_FAKE_DRIVER'));
    try {
      (await open()).close();
      (await open(new FakeComputerDriver())).close();
      process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'] = '0';
      (await open()).close();
      expect(about()).toEqual([]);
      process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'] = '1';
      (await open()).close();
      expect(about()).toEqual([
        '[otherbench-server] OTHERBENCH_COMPUTER_FAKE_DRIVER is set: computer use is carried out by a fake driver that touches nothing on this machine. This is for tests only.',
      ]);
      // A real driver handed in wins, and then there is nothing to warn about.
      warn.mockClear();
      (await open(new FakeComputerDriver())).close();
      expect(about()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  /** A profile, and for each chat id a chat with one reply `<chat>-reply`. */
  function seed(container: Container, ...chatIds: string[]): void {
    container.store.connections.create({ id: 'conn', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
    container.store.profiles.create({
      id: 'prof', name: 'P', description: null, colour: null, connectionId: 'conn', modelId: 'mock-standard', systemPrompt: null, params: {},
      toolPolicy: on, isDefault: false, archivedAt: null,
    });
    for (const id of chatIds) {
      container.store.chats.create({ id, title: `Chat ${id}`, profileId: 'prof', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
      container.store.messages.create({ id: `${id}-reply`, chatId: id, parentId: null, role: 'assistant', parts: [], status: 'streaming', error: null, producedBy: null });
    }
  }
  const ctxFor = (chatId: string) => ({ chatId, messageId: `${chatId}-reply`, profileId: 'prof', workspaceRoot: null, signal: new AbortController().signal });

  it('puts the control sessions between the tool and the driver: one chat at a time, announced on the app-wide stream', async () => {
    const driver = new FakeComputerDriver();
    const container = await open(driver);
    try {
      seed(container, 'c1', 'c2');
      expect(container.computer).toBeInstanceOf(ComputerSessions);
      const tool = (await container.toolProvider.listTools(on)).find((t) => t.name === 'computer')!;
      // The tool's own call starts the session through the sessions, which announce it.
      expect(await tool.execute({ action: 'screenshot' }, ctxFor('c1'))).toMatchObject([{ type: 'text', text: COMPUTER_SCREEN_ABOUT }, { type: 'text' }, { type: 'image', mimeType: 'image/png' }]);
      expect(container.computer!.activeChat()).toBe('c1');
      expect(container.events!.computerSessions()).toEqual([{ chatId: 'c1' }]);
      // A second chat's tool call is refused by them: the driver is never asked, so no second dialog.
      const second = (await tool.execute({ action: 'screenshot' }, ctxFor('c2'))) as { error: boolean; message: string };
      expect(second).toMatchObject({ error: true });
      expect(second.message).toContain('Another chat is controlling this computer. Stop it first.');
      expect(driver.started).toEqual([{ chatId: 'c1', chatTitle: 'Chat c1' }]);
    } finally {
      container.close();
    }
  });

  it("Stop cancels the chat's reply through the runner, and the tool forgets that chat's last screenshot", async () => {
    const driver = new FakeComputerDriver();
    const container = await open(driver);
    try {
      seed(container, 'c1');
      const tool = (await container.toolProvider.listTools(on)).find((t) => t.name === 'computer')!;
      await tool.execute({ action: 'screenshot' }, ctxFor('c1'));
      const cancel = vi.spyOn(container.turnRunner, 'cancel');
      container.events!.emit({ type: 'turn-started', chatId: 'c1', messageIds: ['c1-reply'] });

      await container.computer!.stop('c1');

      expect(cancel).toHaveBeenCalledWith('c1-reply');
      expect(driver.ended).toEqual(['c1']);
      expect(container.events!.computerSessions()).toEqual([]);
      // The tool heard the server's own stop: a point in the old screenshot is refused before anything is started.
      const click = (await tool.execute({ action: 'left_click', coordinate: [10, 20] }, ctxFor('c1'))) as { error: boolean; message: string };
      expect(click.message).toContain(COMPUTER_NO_SCREENSHOT_REASON);
      expect(driver.started).toHaveLength(1);
      expect(driver.targets).toEqual([]);
    } finally {
      container.close();
    }
  });

  it('ends a session left without a reply, and ends the one in control when the server closes', async () => {
    const driver = new FakeComputerDriver();
    const container = await open(driver);
    let closed = false;
    try {
      seed(container, 'c1');
      const stopped: string[] = [];
      container.computer!.onStopped((chatId, why) => stopped.push(`${chatId}:${why}`));
      // Started and never used, and the chat's reply is over: nobody is watching it.
      await container.computer!.ensureSession('c1', 'One');
      container.events!.emit({ type: 'turn-finished', chatId: 'c1', messageId: 'm1', status: 'cancelled' });
      expect(driver.ended).toEqual(['c1']);
      expect(container.computer!.activeChat()).toBeNull();
      // One in use is the chat's until the server closes.
      await container.computer!.ensureSession('c1', 'One');
      await container.computer!.screenshot('c1');
      container.events!.emit({ type: 'turn-finished', chatId: 'c1', messageId: 'm2', status: 'complete' });
      expect(container.computer!.activeChat()).toBe('c1');
      closed = true;
      container.close();
      expect(driver.ended).toEqual(['c1', 'c1']);
      expect(driver.hasSession('c1')).toBe(false);
      expect(stopped).toEqual(['c1:button', 'c1:quit']);
    } finally {
      if (!closed) container.close();
    }
  });

  describe('with the desktop driver (the server was started by the shell)', () => {
    // The shell here is the in-memory stand-in (computer/fake-shell.ts): no shell or desktop app is started.
    const openOn = (driver: DesktopComputerDriver): Promise<Container> => createContainer({ dbPath: ':memory:', secretsPath: join(dir, 'secrets.json'), computer: driver });
    const relayed = async (container: Container): Promise<string[]> =>
      (await (container.toolProvider as unknown as { relayOtherBenchTools: (policy: typeof on) => Promise<{ name: string }[]> }).relayOtherBenchTools(on)).map((t) => t.name);

    it('offers no computer tool at all while the shell says computer use is off, which is how it ships', async () => {
      const { shell, driver } = connect();
      shell.hello = HELLO_OFF;
      const container = await openOn(driver);
      try {
        seed(container, 'c1');
        expect(container.computer).toBeInstanceOf(ComputerSessions);
        // Before the shell has answered at all, and after it has said no.
        for (const hello of [async () => {}, () => driver.hello()]) {
          await hello();
          expect(container.computer!.available()).toBe(false);
          expect(await names(container, on)).not.toContain('computer');
          expect(await relayed(container)).not.toContain('computer');
          // Whoever asks anyway is refused here, and the shell is asked nothing.
          expect(await container.computer!.ensureSession('c1', 'One')).toEqual({ ok: false, reason: DESKTOP_NOT_AVAILABLE_REASON });
        }
        expect(shell.methods()).toEqual(['computer.hello']);
      } finally {
        container.close();
      }
    });

    it('offers it once the shell says computer use is on, carries a call out over the channel, and stops offering it when the shell goes away', async () => {
      const { shell, driver } = connect();
      const container = await openOn(driver);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        seed(container, 'c1');
        expect(await names(container, on)).not.toContain('computer');
        await driver.hello();
        expect(await names(container, on)).toContain('computer');
        expect(await relayed(container)).toContain('computer');
        expect(await names(container, off)).not.toContain('computer');

        const tool = (await container.toolProvider.listTools(on)).find((t) => t.name === 'computer')!;
        expect(await tool.execute({ action: 'screenshot' }, ctxFor('c1'))).toMatchObject([{ type: 'text', text: COMPUTER_SCREEN_ABOUT }, { type: 'text' }, { type: 'image', mimeType: 'image/png' }]);
        expect(shell.methods()).toEqual(['computer.hello', 'computer.start', 'computer.screenshot']);
        expect(shell.sent('computer.start')).toEqual([{ chatId: 'c1', title: 'Chat c1' }]);
        expect(container.computer!.activeChat()).toBe('c1');

        shell.close();
        await vi.waitFor(() => expect(container.computer!.available()).toBe(false));
        expect(await names(container, on)).not.toContain('computer');
        expect(await relayed(container)).not.toContain('computer');
      } finally {
        // The session was still on record when the shell went: the close says it could not confirm its end.
        container.close();
        await vi.waitFor(() => expect(logged).toHaveBeenCalled());
        logged.mockRestore();
      }
    });

    it('an end the shell does not confirm holds every start back, until the shell does confirm it', async () => {
      const { shell, driver } = connect({ driver: { endTimeoutMs: 30 } });
      const container = await openOn(driver);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        seed(container, 'c1', 'c2');
        await driver.hello();
        await container.computer!.ensureSession('c1', 'One');
        await container.computer!.screenshot('c1');
        shell.override = (method) => (method === 'computer.end' ? 'silent' : undefined);
        await container.computer!.stop('c1');
        expect(await container.computer!.ensureSession('c2', 'Two')).toEqual({ ok: false, reason: COMPUTER_END_UNCONFIRMED_REASON });
        expect(shell.sent('computer.start')).toEqual([{ chatId: 'c1', title: 'One' }]);

        // Another hello is not the way out: it is said once, so it cannot be used to wave an unconfirmed end through.
        await driver.hello();
        expect(await container.computer!.ensureSession('c2', 'Two')).toEqual({ ok: false, reason: COMPUTER_END_UNCONFIRMED_REASON });
        expect(shell.methods().filter((m) => m === 'computer.hello')).toHaveLength(1);

        shell.override = () => undefined;
        expect(await container.computer!.ensureSession('c2', 'Two')).toEqual({ ok: true });
        expect(shell.sent('computer.start').at(-1)).toEqual({ chatId: 'c2', title: 'Two' });
      } finally {
        // The shell answers ends again, so the close's own end is confirmed and says nothing.
        shell.override = () => undefined;
        container.close();
        logged.mockRestore();
      }
    });

    it("the shell's word in its hello that it holds no session reaches the sessions, once, and only when it says so (and only then is computer use on)", async () => {
      for (const [hello, times, on] of [
        [HELLO_ON, 1, true],
        [{ platform: 'win32', version: '0.1.0', available: true, shortcuts: [] }, 0, false],
        [{ platform: 'win32', version: '0.1.0', available: true, shortcuts: [], sessions: 2 }, 0, false],
      ] as const) {
        const { shell, driver } = connect();
        shell.hello = hello;
        const container = await openOn(driver);
        try {
          const reset = vi.spyOn(container.computer!, 'shellReset');
          await driver.hello();
          await driver.hello();
          expect(container.computer!.available()).toBe(on);
          expect(reset).toHaveBeenCalledTimes(times);
        } finally {
          container.close();
        }
      }
    });

    it("the shell's own stop ends the server's session and cancels the reply", async () => {
      const { shell, driver } = connect();
      const container = await openOn(driver);
      try {
        seed(container, 'c1');
        await driver.hello();
        const cancel = vi.spyOn(container.turnRunner, 'cancel');
        container.events!.emit({ type: 'turn-started', chatId: 'c1', messageIds: ['c1-reply'] });
        await container.computer!.ensureSession('c1', 'One');
        await container.computer!.screenshot('c1');
        shell.sessions.delete('c1');
        shell.event('computer.stopped', { chatId: 'c1', why: 'hotkey' });
        await vi.waitFor(() => expect(container.computer!.activeChat()).toBeNull());
        expect(cancel).toHaveBeenCalledWith('c1-reply');
        expect(container.events!.computerSessions()).toEqual([]);
      } finally {
        container.close();
      }
    });
  });

  /**
   * Two profiles on two connections, a chat on each. `c1` is in control with a
   * session it has used and a reply the app-wide stream knows is running.
   */
  async function inControl(driver: FakeComputerDriver): Promise<{ container: Container; cancel: ReturnType<typeof vi.spyOn> }> {
    const container = await open(driver);
    for (const n of ['1', '2']) {
      container.store.connections.create({ id: `conn${n}`, name: `Mock ${n}`, kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
      container.store.profiles.create({
        id: `prof${n}`, name: `P${n}`, description: null, colour: null, connectionId: `conn${n}`, modelId: 'mock-standard', systemPrompt: null, params: {},
        toolPolicy: on, isDefault: false, archivedAt: null,
      });
      container.store.chats.create({ id: `c${n}`, title: `Chat c${n}`, profileId: `prof${n}`, headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    }
    container.store.messages.create({ id: 'c1-reply', chatId: 'c1', parentId: null, role: 'assistant', parts: [], status: 'streaming', error: null, producedBy: null });
    container.events!.emit({ type: 'turn-started', chatId: 'c1', messageIds: ['c1-reply'] });
    await container.computer!.ensureSession('c1', 'Chat c1');
    await container.computer!.screenshot('c1');
    return { container, cancel: vi.spyOn(container.turnRunner, 'cancel') };
  }

  /** A DELETE from the desktop app's own window: while the computer is in control, the only place changes come from. */
  const fromDesktop = (container: Container, path: string) =>
    createApp(container, { corsOrigins: ['http://tauri.localhost'] }).request(path, { method: 'DELETE', headers: { Origin: 'http://tauri.localhost' } });

  /** The session ended on the driver, the reply was cancelled, and another chat can start with a dialog of its own. */
  async function expectStoppedAndFree(container: Container, driver: FakeComputerDriver, cancel: ReturnType<typeof vi.spyOn>): Promise<void> {
    expect(container.store.chats.get('c1')).toBeNull();
    await vi.waitFor(() => expect(driver.ended).toEqual(['c1']));
    expect(driver.hasSession('c1')).toBe(false);
    expect(container.computer!.activeChat()).toBeNull();
    expect(container.events!.computerSessions()).toEqual([]);
    expect(cancel).toHaveBeenCalledWith('c1-reply');
    expect(await container.computer!.ensureSession('c2', 'Chat c2')).toEqual({ ok: true });
    expect(driver.started.map((s) => s.chatId)).toEqual(['c1', 'c2']);
  }

  it("deleting the profile of the chat in control ends its session and cancels its reply", async () => {
    const driver = new FakeComputerDriver();
    const { container, cancel } = await inControl(driver);
    try {
      expect((await fromDesktop(container, '/api/profiles/prof1')).status).toBe(204);
      await expectStoppedAndFree(container, driver, cancel);
    } finally {
      container.close();
    }
  });

  it("deleting the connection of the chat in control ends its session and cancels its reply", async () => {
    const driver = new FakeComputerDriver();
    const { container, cancel } = await inControl(driver);
    try {
      expect((await fromDesktop(container, '/api/connections/conn1')).status).toBe(204);
      await expectStoppedAndFree(container, driver, cancel);
    } finally {
      container.close();
    }
  });

  it('deleting another profile or connection leaves the chat in control alone', async () => {
    const driver = new FakeComputerDriver();
    const { container, cancel } = await inControl(driver);
    try {
      expect((await fromDesktop(container, '/api/profiles/prof2')).status).toBe(204);
      expect((await fromDesktop(container, '/api/connections/conn2')).status).toBe(204);
      expect(container.computer!.activeChat()).toBe('c1');
      expect(driver.ended).toEqual([]);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      container.close();
    }
  });

  it("a delete of the chat in control that arrives from a paired machine ends its session and cancels its reply", async () => {
    const driver = new FakeComputerDriver();
    const { container, cancel } = await inControl(driver);
    try {
      // What the syncer does with a peer's changes: apply them, then say so on the app-wide stream.
      const result = container.store.sync!.apply([{ tbl: 'chat', id: 'c1', op: 'delete', hlc: encodeHlc(Date.now() + 60_000, 0, 'another-machine') }]);
      expect(result.applied).toBe(1);
      container.events!.emit({ type: 'sync-applied', nodeId: 'another-machine', changed: result.applied });
      await expectStoppedAndFree(container, driver, cancel);
    } finally {
      container.close();
    }
  });

  it("a chat deleted through the store by anything ends its session", async () => {
    const driver = new FakeComputerDriver();
    const { container, cancel } = await inControl(driver);
    try {
      container.store.chats.delete('c1');
      await expectStoppedAndFree(container, driver, cancel);
    } finally {
      container.close();
    }
  });

  it("a chat that went with nobody saying so is caught by the next start: its session is ended first", async () => {
    const driver = new FakeComputerDriver();
    const { container, cancel } = await inControl(driver);
    try {
      // A cascade inside the database, past every route and every event.
      container.store.profiles.delete('prof1');
      expect(container.computer!.activeChat()).toBe('c1');
      expect(await container.computer!.ensureSession('c2', 'Chat c2')).toEqual({ ok: true });
      expect(driver.ended).toEqual(['c1']);
      expect(cancel).toHaveBeenCalledWith('c1-reply');
      expect(driver.started.map((s) => s.chatId)).toEqual(['c1', 'c2']);
    } finally {
      container.close();
    }
  });

  it("gives the turn runner a saver that keeps a tool's image in this database and its blob store", async () => {
    const container = await open();
    try {
      container.store.connections.create({ id: 'conn', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
      container.store.profiles.create({
        id: 'prof', name: 'P', description: null, colour: null, connectionId: 'conn', modelId: 'mock-standard', systemPrompt: null, params: {},
        toolPolicy: off, isDefault: false, archivedAt: null,
      });
      container.store.chats.create({ id: 'chat', title: 'Chat', profileId: 'prof', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
      container.store.messages.create({ id: 'reply', chatId: 'chat', parentId: null, role: 'assistant', parts: [], status: 'streaming', error: null, producedBy: null });
      // The runner keeps its options to itself; this reads the one the container gave it.
      const save = (container.turnRunner as unknown as { saveToolImage?: SaveToolImage }).saveToolImage;
      expect(save).toBeTypeOf('function');
      const id = await save!('chat', 'reply', FAKE_PNG, 'image/png');
      const row = container.store.attachments.get(id)!;
      expect(row).toMatchObject({ chatId: 'chat', messageId: 'reply', mime: 'image/png', size: FAKE_PNG.length, filename: 'tool-image.png' });
      expect(await container.blobStore.get(row.sha256)).toEqual(FAKE_PNG);
    } finally {
      container.close();
    }
  });
});

describe('realFolderPath', () => {
  it('gives a folder its on-disk case where the file system ignores case, and a path it cannot read back unchanged', async () => {
    await writeFile(join(dir, 'probe.txt'), '');
    const upper = join(dir, 'PROBE.TXT');
    if (process.platform === 'win32') expect(realFolderPath(upper)).toBe(join(realFolderPath(dir), 'probe.txt'));
    const missing = join(dir, 'Not-There');
    expect(realFolderPath(missing)).toBe(missing);
  });
});
