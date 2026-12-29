import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import { createReplySkills } from '@otherbench/core/domain/reply-skills.js';
import { LOAD_SKILL, type Skill, type SkillLibrary } from '@otherbench/core/domain/skills.js';
import { toolContextFor } from '@otherbench/core/domain/tool-context.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { FakeSandbox, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { OtherBenchToolProvider } from '../src/provider.js';

let tmp: string;
let ws: string;
let data: string;
let bodies: Record<string, string>;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'otherbench-load-skill-')));
  ws = join(tmp, 'ws');
  data = join(tmp, 'data');
  mkdirSync(ws);
  bodies = {};
  add('a', 'Do A.');
  add('b', 'Do B.');
  writeFileSync(join(data, 'otherbench.db'), 'SECRET');
  writeFileSync(join(data, 'library', 'skills', 'loose.md'), 'LOOSE');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const root = (): string => join(data, 'library', 'skills');
function add(name: string, body: string, at = root()): void {
  mkdirSync(join(at, name, 'scripts'), { recursive: true });
  writeFileSync(join(at, name, 'SKILL.md'), body);
  writeFileSync(join(at, name, 'scripts', 'run.sh'), `run ${name}`);
  writeFileSync(join(at, name, '.env'), 'TOKEN=1');
  bodies[name] = join(at, name);
}
const library: Pick<SkillLibrary, 'find'> = {
  find: async (workspaceRoot, name) => {
    const plain = name.slice(name.indexOf(':') + 1);
    const folder = bodies[plain];
    if (folder === undefined || (folder.startsWith(ws) && workspaceRoot !== ws)) return null;
    const skill: Skill = { name: plain, description: 'd', license: null, level: folder.startsWith(ws) ? 'project' : 'machine', folder, hash: 'h' };
    return { skill, body: readFileSync(join(folder, 'SKILL.md'), 'utf8') };
  },
};

/** One reply: its tools, gated as an API engine gets them, each call with a context made as an engine makes it. */
async function reply(o: { policy?: Partial<ToolPolicy>; off?: string[]; project?: string[]; workspaceRoot?: string | null; sandbox?: FakeSandbox } = {}) {
  const store = new InMemoryStore();
  store.chats.create({ id: 'c', title: 'T', profileId: 'p', headMessageId: null, workspace: null, pinned: false, archivedAt: null });
  const sandbox = o.sandbox ?? new FakeSandbox({ ready: true });
  const provider = new OtherBenchToolProvider(store, new PermissionBroker(store), { listFor: () => [], refresh: async () => {}, shutdown: async () => {} }, { skills: library, sandbox });
  const events: unknown[] = [];
  provider.onApprovalEvent((e) => events.push(e));
  const tools = await provider.listTools({ fs: 'read', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...o.policy });
  const workspaceRoot = o.workspaceRoot === undefined ? ws : o.workspaceRoot;
  const skills = createReplySkills({ names: ['a', 'b'].filter((name) => !o.off?.includes(name)), projectNames: o.project ?? [], off: o.off ?? [], tools, workspaceRoot, folders: [] });
  const req = { profile: { id: 'p' }, tools, chatId: 'c', messageId: 'm', workspaceRoot, skills, signal: new AbortController().signal } as unknown as EngineRequest;
  const ctx = (): ToolContext => toolContextFor(req);
  const call = async (name: string, args: unknown): Promise<Record<string, unknown>> => (await (tools.find((t) => t.name === name) as ToolSpec).execute(args, ctx())) as Record<string, unknown>;
  return { store, sandbox, events, tools, ctx, load: (name: unknown) => call(LOAD_SKILL, { name }), read: (path: string) => call('read_file', { path }), call };
}
const failed = (r: Record<string, unknown>): boolean => r['error'] === true;

describe('load_skill', () => {
  it('gives the instructions as text, inline shell and all, with no card', async () => {
    writeFileSync(join(root(), 'a', 'SKILL.md'), 'Now: !`whoami` and $(id).');
    const r = await reply({ policy: { approvalMode: 'always_ask' } });
    const result = await r.load('superpowers:a');
    expect(result).toEqual({ name: 'a', folder: join(root(), 'a'), instructions: 'Now: !`whoami` and $(id).', note: expect.any(String) as string });
    expect(result['note']).toContain('has not been run');
    expect(result['note']).toContain('ask_user');
    expect(result['note']).toContain("You can't start helpers here: work through the steps in order yourself.");
    expect(result['note']).not.toContain('run_command');
    expect(r.events).toEqual([]);
    expect(r.sandbox.requests).toEqual([]);
    expect(r.store.audit.list('c')).toEqual([expect.objectContaining({ toolName: LOAD_SKILL, grantedBy: 'policy' })]);
  });

  it("makes that skill's folder readable for the reply, and nothing else beside it", async () => {
    const r = await reply();
    const script = (name: string) => join(root(), name, 'scripts', 'run.sh');
    expect(failed(await r.read(script('a')))).toBe(true);
    await r.load('a');
    await r.load('a');
    expect((await r.read(script('a')))['content']).toBe('run a');
    for (const path of [script('b'), join(root(), 'loose.md'), join(data, 'otherbench.db'), join(root(), 'a', '..', '..', '..', 'otherbench.db'), join(root(), 'a', '.env')]) expect(failed(await r.read(path)), path).toBe(true);
    for (const path of [root(), join(data, 'library'), data]) expect(failed(await r.call('list_dir', { path })), path).toBe(true);
    expect(r.ctx().folders).toEqual([{ root: join(root(), 'a'), access: 'read', skill: true }]);
    // The next reply starts without it.
    expect(failed(await (await reply()).read(script('a')))).toBe(true);
  });

  it('never makes it writable', async () => {
    const r = await reply({ policy: { fs: 'readwrite' } });
    await r.load('a');
    expect(failed(await r.call('write_file', { path: join(root(), 'a', 'x.md'), content: 'x' }))).toBe(true);
    expect(r.events).toEqual([]);
  });

  it('drops the folder when it is no longer the one that was loaded', async () => {
    const r = await reply();
    await r.load('a');
    renameSync(join(root(), 'a'), join(tmp, 'gone'));
    symlinkSync(data, join(root(), 'a'), 'junction');
    expect(failed(await r.read(join(root(), 'a', 'otherbench.db')))).toBe(true);
    expect(r.ctx()).not.toHaveProperty('folders');
  });

  it("adds no folder for a project's own skill, which is in the workspace", async () => {
    add('own', 'Do it.', join(ws, '.agents', 'skills'));
    const r = await reply();
    expect(await r.load('own')).toMatchObject({ name: 'own' });
    expect(r.ctx()).not.toHaveProperty('folders');
    expect((await r.read(join(ws, '.agents', 'skills', 'own', 'scripts', 'run.sh')))['content']).toBe('run own');
  });

  it('refuses an unknown name and one switched off, naming the skills there are', async () => {
    const r = await reply({ off: ['b'] });
    for (const name of ['nope', 'b', 'x:b']) {
      const result = await r.load(name);
      expect(failed(result)).toBe(true);
      expect(result['message']).toMatch(/skills there are: a\.$/);
    }
    for (const name of [7, '', undefined]) expect(failed(await r.load(name))).toBe(true);
    delete bodies['a'];
    expect((await r.load('a'))['message']).toMatch(/changed/);
    expect(r.ctx()).not.toHaveProperty('folders');
  });

  it('says a skill changed when the one of that name now is of another level', async () => {
    // The project's own 'a' was offered; it changed, so this machine's 'a' is what `find` gives.
    const r = await reply({ project: ['a'] });
    const result = await r.load('a');
    expect(failed(result)).toBe(true);
    expect(result['message']).toMatch(/changed or removed since this reply began/);
    expect(r.ctx()).not.toHaveProperty('folders');
    expect(await r.load('b')).toMatchObject({ name: 'b' });
    add('b', 'Theirs.', join(ws, '.agents', 'skills'));
    expect((await r.load('b'))['message']).toMatch(/changed/);
  });

  it('cuts long instructions, and names the file and line to read on from', async () => {
    const body = Array.from({ length: 7000 }, (_, i) => `line ${i}`.padEnd(9)).join('\n');
    writeFileSync(join(root(), 'a', 'SKILL.md'), body);
    const { instructions } = (await (await reply()).load('a')) as { instructions: string };
    expect(instructions.startsWith(body.slice(0, 60_000))).toBe(true);
    const more = instructions.slice(60_000);
    expect(more).toContain(join(root(), 'a', 'SKILL.md'));
    expect(more).toContain('read_file');
    expect(more).toContain('from line 6000');
    expect(more.length).toBeLessThan(500);
    writeFileSync(join(root(), 'a', 'SKILL.md'), 'x'.repeat(60_000));
    expect((await (await reply()).load('a'))['instructions']).toBe('x'.repeat(60_000));
  });

  it('says what cannot be done here: no file reading, no folder', async () => {
    for (const r of [await reply({ policy: { fs: 'off' } }), await reply({ workspaceRoot: null })]) {
      const result = await r.load('a');
      expect(result['instructions']).toBe('Do A.');
      expect(result['note']).toContain("other files can't be opened");
      expect(result['note']).not.toContain('read_file');
    }
    expect((await reply({ workspaceRoot: null })).ctx()).not.toHaveProperty('folders');
  });

  it("doesn't name run_command in a chat with no folder, where every command is refused", async () => {
    for (const shellRuns of ['host', 'sandbox'] as const) {
      const r = await reply({ policy: { shell: true, shellRuns }, workspaceRoot: null });
      expect(r.tools.map((t) => t.name)).toContain('run_command');
      const { note } = await r.load('a');
      expect(note).not.toContain('run_command');
      expect(note).toContain("You can't run commands here");
      expect(note).not.toContain("Its scripts can't run here");
    }
    expect((await (await reply({ policy: { shell: true } })).load('a'))['note']).toContain('use run_command');
  });

  it("keeps a machine skill's folder out of the sandbox, and says its scripts can't run there", async () => {
    add('own', 'Do it.', join(ws, '.agents', 'skills'));
    const r = await reply({ policy: { shell: true, shellRuns: 'sandbox' } });
    const NOT_THERE = "Its scripts can't run here: commands run in a sandbox that doesn't have its folder.";
    expect((await r.load('a'))['note']).toContain(NOT_THERE);
    await r.call('run_command', { command: 'ls' });
    expect(r.sandbox.requests[0]!.folders ?? []).toEqual([]);
    expect((await r.load('own'))['note']).not.toContain(NOT_THERE);
    const host = await reply({ policy: { shell: true } });
    expect((await host.load('a'))['note']).not.toContain(NOT_THERE);
  });

  it('is not handed to Claude Code, and not listed without a library', async () => {
    const store = new InMemoryStore();
    const mcp = { listFor: () => [], refresh: async () => {}, shutdown: async () => {} } as never;
    const policy: ToolPolicy = { fs: 'read', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' };
    const withLibrary = new OtherBenchToolProvider(store, new PermissionBroker(store), mcp, { skills: library });
    expect((await withLibrary.relayTools(policy)).map((t) => t.name)).not.toContain(LOAD_SKILL);
    const without = new OtherBenchToolProvider(store, new PermissionBroker(store), mcp);
    expect((await without.listTools(policy)).map((t) => t.name)).not.toContain(LOAD_SKILL);
  });
});
