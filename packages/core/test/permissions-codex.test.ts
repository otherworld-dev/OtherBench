import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentDisallowedTools, classifyAgentTool, codexCallPaths, OUTSIDE_SANDBOX_TOOL } from '../src/domain/agent-tools.js';
import { asksInAutoMode, PermissionBroker } from '../src/domain/permissions.js';
import type { ToolContext, ToolSpec } from '../src/ports/tool-provider.js';
import { InMemoryStore } from '../src/testing/fakes.js';
import type { ToolPolicy } from '../src/types/config.js';

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(realpathSync.native(tmpdir()), 'otherbench-codex-'));
  mkdirSync(join(ws, 'src'));
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const spec = (name: string): ToolSpec => ({ name, description: '', parameters: {}, risk: classifyAgentTool(name).risk, source: 'agent', execute: async () => undefined });
const ctx = (o: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'c1', messageId: 'm1', profileId: 'p1', workspaceRoot: ws, signal: new AbortController().signal, ...o });
const policy = (o: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...o });
const files = (...paths: string[]) => ({ path: paths[0], paths });

describe("Codex's file calls at the broker", () => {
  it('knows them, and offers none of them to Claude Code', () => {
    expect(classifyAgentTool('apply_patch')).toEqual({ category: 'file-write', risk: 'mutate' });
    for (const name of ['CodexRead', 'view_image']) expect(classifyAgentTool(name)).toEqual({ category: 'file-read', risk: 'read' });
    expect(agentDisallowedTools(policy({ fs: 'off' }))).not.toContain('apply_patch');
    expect(codexCallPaths('Edit', files('a'))).toBeNull();
  });
  it('holds them to the profile', () => {
    const b = new PermissionBroker(new InMemoryStore());
    expect(b.decide(spec('CodexRead'), files('a'), policy(), ctx())).toMatchObject({ kind: 'allow', grantedBy: 'auto_read' });
    expect(b.decide(spec('CodexRead'), files('a'), policy({ approvalMode: 'always_ask' }), ctx()).kind).toBe('ask');
    expect(b.decide(spec('CodexRead'), files('a'), policy({ fs: 'off' }), ctx()).kind).toBe('deny');
    expect(b.decide(spec('apply_patch'), files('a'), policy(), ctx()).kind).toBe('ask');
    expect(b.decide(spec('apply_patch'), files('a'), policy({ fs: 'read' }), ctx()).kind).toBe('deny');
  });
  it('shows every file a patch changes, and the command a read is', () => {
    const b = new PermissionBroker(new InMemoryStore());
    expect(b.decide(spec('apply_patch'), files('src/a.ts', 'b.ts'), policy(), ctx())).toMatchObject({ request: { summary: 'apply_patch(src/a.ts, b.ts)' } });
    expect(b.decide(spec('CodexRead'), { command: 'cat a', ...files('a') }, policy({ approvalMode: 'always_ask' }), ctx())).toMatchObject({ request: { summary: 'CodexRead: cat a' } });
  });
  it('covers a patch with a path grant only when every file is in it', () => {
    const store = new InMemoryStore();
    const b = new PermissionBroker(store);
    store.grants.create({ id: 'g', chatId: null, profileId: 'p1', toolName: 'apply_patch', source: 'agent', scope: 'always', constraint: { pathPrefix: 'src' }, expiresAt: null });
    const decide = (args: unknown) => b.decide(spec('apply_patch'), args, policy(), ctx()).kind;
    expect(decide(files('src/a.ts', 'src/b.ts'))).toBe('allow');
    expect(decide(files('src/a.ts', 'other.ts'))).toBe('ask');
    expect(decide({ path: 'other.ts', paths: ['src/a.ts'] })).toBe('ask');
    expect(decide({ path: 'src/a.ts' })).toBe('ask');
    expect(decide({ path: 'src/a.ts', paths: ['src/a.ts', 7] })).toBe('ask');
  });
  it('asks each time about a patch that changes a setup file among others, whatever was granted', () => {
    const store = new InMemoryStore();
    const b = new PermissionBroker(store);
    store.grants.create({ id: 'g', chatId: null, profileId: 'p1', toolName: 'apply_patch', source: 'agent', scope: 'always', constraint: null, expiresAt: null });
    const decide = (args: unknown) => b.decide(spec('apply_patch'), args, policy(), ctx());
    expect(decide(files('src/a.ts')).kind).toBe('allow');
    for (const setup of ['AGENTS.md', '.claude/settings.json', join(ws, 'src', 'CLAUDE.md')]) expect(decide(files('src/a.ts', setup))).toMatchObject({ kind: 'ask', request: { onceOnly: true } });
    expect(decide({ path: 'src/a.ts' })).toMatchObject({ kind: 'ask', request: { onceOnly: true } });
  });
  it("asks each time about a command that would leave Codex's sandbox, in auto mode too, and stores nothing", () => {
    const store = new InMemoryStore();
    const b = new PermissionBroker(store);
    store.grants.create({ id: 'g', chatId: null, profileId: 'p1', toolName: OUTSIDE_SANDBOX_TOOL, source: 'agent', scope: 'always', constraint: null, expiresAt: null });
    const decision = b.decide(spec(OUTSIDE_SANDBOX_TOOL), { command: 'git\u202e commit', reason: 'two\nlines' }, policy(), ctx());
    if (decision.kind !== 'ask') throw new Error('expected a card');
    expect(decision.request).toMatchObject({ onceOnly: true, summary: "Outside Codex's sandbox: git<U+202E> commit (Codex's reason: two lines)" });
    expect(asksInAutoMode(decision.request)).toBe(true);
    b.resolve(decision.request.id, { choice: 'chat' });
    expect(store.grants.list()).toHaveLength(1);
  });
  it("judges every file in a job's patch", () => {
    const b = new PermissionBroker(new InMemoryStore());
    const decide = (args: unknown) => b.decide(spec('apply_patch'), args, policy(), ctx({ job: true })).kind;
    expect(decide(files('src/a.ts'))).toBe('allow');
    expect(decide(files('src/a.ts', '../out.ts'))).toBe('deny');
  });
});
