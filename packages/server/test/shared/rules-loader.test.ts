import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INCOGNITO_LOCK } from '@otherbench/core/domain/chat-lock.js';
import { TurnRunner, type TurnRunnerOptions } from '@otherbench/core/domain/turn.js';
import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import { toolContextFor } from '@otherbench/core/domain/tool-context.js';
import type { Skill } from '@otherbench/core/domain/skills.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { FakeChatEngine, FakeToolProvider, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ResolvedProfile, ToolPolicy, ToolSource } from '@otherbench/core/types/config.js';
import { loadProjectFiles } from '../../src/shared/rules-loader.js';

let tmp: string;
let ws: string;
let config: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'otherbench-rules-'));
  ws = join(tmp, 'ws');
  config = join(tmp, 'config');
  mkdirSync(ws);
  mkdirSync(config);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function put(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
const load = (userRules = false) => loadProjectFiles({ workspaceRoot: ws, configDir: config, userRules, leaveOutAgentsMd: false, readsFiles: true, contextWindow: null });

const CUT = 'The project rules were cut at 100,000 characters.';

describe('loadProjectFiles', () => {
  it('gives null for a folder with no rules, or one that is gone', () => {
    expect(load()).toBeNull();
    rmSync(ws, { recursive: true });
    expect(load()).toBeNull();
  });

  it('reads the rules and their imports, with no notice when nothing is left out', () => {
    put(ws, 'AGENTS.md', '\uFEFFUse tabs. @docs/a.md and @missing.md');
    put(ws, 'docs/a.md', 'IMPORTED');
    const r = load()!;
    expect(r.prompt).toContain('# Project rules');
    expect(r.prompt).toContain('Use tabs.');
    expect(r.prompt).toContain('IMPORTED');
    expect(r.notice).toBeNull();
  });

  it('skips a secret, by its own name or through a link, and says so', () => {
    put(ws, 'AGENTS.md', 'RULE @.env @.ENV.local @docs/k.md @ENV~1');
    put(ws, '.env', 'TOKEN=one');
    put(ws, '.env.local', 'TOKEN=two');
    put(ws, 'ENV~1', 'TOKEN=three');
    put(ws, '.claude/certificates/k.md', 'TOKEN=four');
    symlinkSync(join(ws, '.claude', 'certificates'), join(ws, 'docs'), 'junction');
    const r = load()!;
    expect(r.prompt).toContain('RULE');
    expect(r.prompt).not.toContain('TOKEN');
    expect(r.notice).toContain('.env');
    expect(r.notice).toContain('docs/k.md');
  });

  it('skips a link out of the folder and a second name for a file', () => {
    put(tmp, 'outside/o.md', 'OUTSIDE');
    symlinkSync(join(tmp, 'outside'), join(ws, 'linked'), 'junction');
    linkSync(join(tmp, 'outside', 'o.md'), join(ws, 'hard.md'));
    put(ws, 'AGENTS.md', 'RULE @linked/o.md @hard.md');
    const r = load()!;
    expect(r.prompt).not.toContain('OUTSIDE');
    expect(r.notice).toBe('Left out of the project rules: linked/o.md, hard.md.');
  });

  it('skips a binary file, falling back to the next one', () => {
    put(ws, 'AGENTS.md', Buffer.from([0x4d, 0x5a, 0x00, 0xff, 0xfe]));
    put(ws, 'CLAUDE.md', 'FALLBACK');
    expect(load()!.prompt).toContain('FALLBACK');
    expect(load()!.notice).toBe('Left out of the project rules: AGENTS.md.');
    rmSync(join(ws, 'CLAUDE.md'));
    expect(load()).toEqual({ prompt: '', notice: 'Left out of the project rules: AGENTS.md.' });
  });

  it('reads no more than 1 MB of a huge file, and says the rules were cut', () => {
    put(ws, 'AGENTS.md', '\u20ac'.repeat(1_000_000));
    const r = load()!;
    expect(r.notice).toBe(CUT);
    expect(r.prompt.length).toBeLessThan(101_000);
  });

  it('says so when only part of a file was read, however little that part trims to', () => {
    put(ws, 'AGENTS.md', `RULE${' '.repeat(1024 * 1024)}LOST`);
    const r = load()!;
    expect(r.prompt).toContain('RULE');
    expect(r.prompt).not.toContain('LOST');
    expect(r.notice).toBe(CUT);
    // Exactly 1 MB is read whole.
    put(ws, 'AGENTS.md', `RULE${' '.repeat(1024 * 1024 - 4)}`);
    expect(load()!.notice).toBeNull();
    // An AGENTS.md left to the engine isn't in the prompt, so it wasn't cut.
    put(ws, 'AGENTS.md', `RULE${' '.repeat(1024 * 1024)}`);
    expect(loadProjectFiles({ workspaceRoot: ws, configDir: config, userRules: false, leaveOutAgentsMd: true, readsFiles: true, contextWindow: null })).toBeNull();
  });

  it('reads at most 8 MB a load, and names what it left out for that', () => {
    const mb = (text: string) => text.padEnd(1024 * 1024);
    put(ws, 'AGENTS.md', Array.from({ length: 12 }, (_, i) => `@f${i}.md`).join(' '));
    for (let i = 0; i < 12; i++) put(ws, `f${i}.md`, mb(`TEXT-${i}.`));
    const r = load()!;
    expect(r.prompt).toContain('TEXT-6.');
    expect(r.prompt).not.toContain('TEXT-8.');
    expect(r.notice).toBe('Left out of the project rules: f7.md, f8.md, f9.md, f10.md, f11.md.');
  });

  it('counts files it read and then refused towards the 8 MB', () => {
    put(ws, 'AGENTS.md', `${Array.from({ length: 9 }, (_, i) => `@b${i}.md`).join(' ')} @last.md`);
    for (let i = 0; i < 9; i++) put(ws, `b${i}.md`, Buffer.alloc(1024 * 1024));
    put(ws, 'last.md', 'LAST');
    const r = load()!;
    expect(r.prompt).not.toContain('LAST');
    expect(r.notice).toContain('and 5 more.');
  });

  it('names an import that is there but too deep, and not one that is missing', () => {
    for (let i = 0; i <= 6; i++) put(ws, i === 0 ? 'AGENTS.md' : `l${i}.md`, `level${i} @l${i + 1}.md${i === 5 ? ' @gone.md' : ''}`);
    const r = load()!;
    expect(r.prompt).toContain('level5');
    expect(r.prompt).not.toContain('level6');
    expect(r.notice).toBe('Left out of the project rules: l6.md.');
  });

  it('is not stopped by a folder with a rules file name', () => {
    mkdirSync(join(ws, 'AGENTS.md'));
    put(ws, 'CLAUDE.md', 'FALLBACK');
    expect(load()!.prompt).toContain('FALLBACK');
  });

  it("reads the user's global file only when asked, and none of its imports", () => {
    put(config, 'CLAUDE.md', 'GLOBAL-RULE @more.md');
    put(config, 'more.md', 'MORE');
    put(ws, 'more.md', 'MORE');
    expect(load(false)).toBeNull();
    const r = load(true)!;
    expect(r.prompt).toContain('GLOBAL-RULE');
    expect(r.prompt).not.toContain('MORE');
    expect(r.notice).toBe('Left out of the project rules: ~/.claude: more.md.');
  });

  it('names only the first few files it left out', () => {
    put(ws, 'AGENTS.md', Array.from({ length: 8 }, (_, i) => `@../o${i}.md`).join(' '));
    expect(load()!.notice).toBe('Left out of the project rules: ../o0.md, ../o1.md, ../o2.md, ../o3.md, ../o4.md and 3 more.');
  });
});

const skill = (name: string, description = `About ${name}.`): Skill => ({ name, description, license: null, level: 'machine', folder: `/lib/${name}`, hash: 'h' });

// The list gives way first, then the notes, then the rules (those two: notes-home.test.ts).
it.each([[8192, 6144], [32_768, 24_576]])('keeps rules, notes and skills together to a quarter of a %i-token window, the skills giving way first', (window, share) => {
  const notes = join(ws, '.agents', 'memory');
  const skills = Array.from({ length: 60 }, (_, i) => skill(`s${i}`, 'd'.repeat(200)));
  const loadWith = (contextWindow: number | null, given: Skill[] = skills) => loadProjectFiles({ workspaceRoot: ws, configDir: config, userRules: false, leaveOutAgentsMd: false, readsFiles: true, contextWindow, skills: given })!;
  put(ws, 'AGENTS.md', 'r'.repeat(share / 3));
  put(notes, 'MEMORY.md', 'n'.repeat(share / 3));
  const r = loadWith(window);
  expect(r.prompt).toContain('r'.repeat(share / 3));
  expect(r.prompt).toContain('n'.repeat(share / 3));
  expect(r.notice).toBeNull();
  const whole = `${r.prompt}\n\n${r.skills!.prompt}`;
  expect(whole.length).toBeLessThanOrEqual(share);
  expect(whole.length).toBeGreaterThan(share - 500);
  expect(r.skills!.notice).toMatch(/^\d+ of 60 skills were left out of the list: rules, notes and skills share a quarter of this model's context window\.$/);
  // The rules and notes are just as they would be without any.
  put(ws, 'AGENTS.md', 'r'.repeat(share));
  const full = loadWith(window);
  expect(full.prompt).toBe(loadWith(window, []).prompt);
  expect(full.skills).toEqual({ prompt: '', names: skills.map((s) => s.name), projectNames: [], notice: "The skills were left out: a quarter of this model's context window has no room for them beside the rules and notes." });
  // A wrong name is answered with the names there are, those the list has no line for first.
  const inList = (name: string): boolean => r.skills!.prompt.includes(`- ${name}: `);
  expect(inList(r.skills!.names[0]!)).toBe(false);
  expect(inList(r.skills!.names.at(-1)!)).toBe(true);
  expect([...r.skills!.names].sort()).toEqual(skills.map((s) => s.name).sort());
  expect(loadWith(null).skills!.prompt.length).toBeLessThanOrEqual(12_000);
});

describe('a turn', () => {
  const finish: EngineEvent = { type: 'finish', usage: { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
  function profile(kind: string, agentUserSettings?: boolean, fs: ToolPolicy['fs'] = 'read', model: unknown = null): ResolvedProfile {
    return {
      id: 'p', name: 'P', description: null, colour: null, connectionId: 'c', modelId: 'm', systemPrompt: 'PROFILE-PROMPT', params: {},
      toolPolicy: { fs, shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...(agentUserSettings !== undefined ? { agentUserSettings } : {}) },
      isDefault: false, archivedAt: null,
      connection: { id: 'c', name: 'C', kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null },
      apiKey: null, model,
    } as ResolvedProfile;
  }

  async function turn(o: { kind?: string; user?: boolean; fs?: ToolPolicy['fs']; model?: unknown; chat?: Record<string, unknown>; options?: TurnRunnerOptions; turns?: number } = {}) {
    const store = new InMemoryStore();
    store.chats.create({ id: 'chat', title: 'T', profileId: 'p', headMessageId: null, workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: ws }, pinned: false, archivedAt: null, ...o.chat } as never);
    const engine = new FakeChatEngine([finish]);
    const projectFiles = vi.fn<NonNullable<TurnRunnerOptions['projectFiles']>>(async (i) =>
      loadProjectFiles({ workspaceRoot: i.workspaceRoot, configDir: config, userRules: i.profile.toolPolicy.agentUserSettings === true, leaveOutAgentsMd: false, readsFiles: true, contextWindow: null })
    );
    const runner = new TurnRunner(store, engine, { projectFiles, ...o.options });
    let parentId: string | null = null;
    const notices: string[][] = [];
    for (let n = 0; n < (o.turns ?? 1); n++) {
      const { assistantMessageIds } = await runner.run({ chatId: 'chat', parentId, userParts: [{ type: 'text', text: 'go' }], profiles: [profile(o.kind ?? 'mock', o.user, o.fs, o.model)] });
      parentId = assistantMessageIds[0]!;
      await vi.waitFor(() => expect(store.messages.get(parentId!)!.status).not.toBe('streaming'));
      notices.push(store.messages.get(parentId)!.parts.flatMap((p) => (p.type === 'notice' ? [p.text] : [])));
    }
    return { prompt: engine.requests[0]?.profile.systemPrompt ?? '', requests: engine.requests, notices, projectFiles, reply: store.messages.get(parentId!)! };
  }

  beforeEach(() => {
    put(ws, 'AGENTS.md', 'PROJECT-RULE');
    put(config, 'CLAUDE.md', 'GLOBAL-RULE');
  });

  it('on a model API carries the rules after the profile prompt', async () => {
    const { prompt, notices } = await turn();
    expect(prompt).toMatch(/^PROFILE-PROMPT\n\n# Project rules\n/);
    expect(prompt).toContain('A subfolder may have its own AGENTS.md or CLAUDE.md: read it before working there.');
    expect(prompt).toContain('PROJECT-RULE');
    expect(prompt).not.toContain('GLOBAL-RULE');
    expect(notices).toEqual([[]]);
  });

  it("carries the global file only with the profile's user settings on", async () => {
    expect((await turn({ user: true })).prompt).toContain('GLOBAL-RULE');
    expect((await turn({ user: false })).prompt).not.toContain('GLOBAL-RULE');
  });

  it('carries none on Claude Code, in a job, guided or incognito chat, or with no folder', async () => {
    const guided = { chat: { chatId: 'chat', addonId: 'a', addonName: 'A', instructions: 'I', unattended: false, data: [], tools: [], endedReason: null, createdAt: 1 }, tools: [] };
    const none = [
      await turn({ kind: 'claude_code', user: true }),
      await turn({ user: true, options: { jobFolderFor: () => ws } }),
      await turn({ user: true, options: { jobFolderFor: () => ws, jobAppContextFor: () => true } }),
      await turn({ user: true, chat: { workspace: null }, options: { guidedFor: () => guided } }),
      await turn({ user: true, chat: { workspace: null, locked: INCOGNITO_LOCK } }),
    ];
    // Asked for a chat with no folder too, for the skills on this machine: no rules or notes come with them.
    const noFolder = await turn({ user: true, chat: { workspace: null } });
    for (const t of [...none, noFolder]) {
      expect(t.requests).toHaveLength(1);
      expect(t.prompt).not.toMatch(/PROJECT-RULE|GLOBAL-RULE|# Project rules/);
    }
    for (const t of none) expect(t.projectFiles).not.toHaveBeenCalled();
  });

  it('says once in the chat that the rules were cut', async () => {
    put(ws, 'AGENTS.md', 'x'.repeat(100_001));
    const { notices, requests } = await turn({ turns: 2 });
    expect(notices).toEqual([[CUT], []]);
    expect(requests[1]!.profile.systemPrompt).toContain('# Project rules');
  });

  it('goes on without the rules when loading them fails', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { reply, prompt, notices } = await turn({ options: { projectFiles: async () => Promise.reject(new Error('disk gone')) } });
    quiet.mockRestore();
    expect(reply.status).toBe('complete');
    expect(prompt).toBe('PROFILE-PROMPT');
    expect(notices).toEqual([["The project rules couldn't be read, so this reply was written without them."]]);
  });

  describe('with project notes', () => {
    const spec = (name: string, source: ToolSource, risk: ToolSpec['risk']): ToolSpec => ({ name, description: '', parameters: { type: 'object', properties: {} }, risk, source, execute: async () => null });
    const options = (more: TurnRunnerOptions = {}): TurnRunnerOptions => ({
      toolProvider: new FakeToolProvider({ tools: [spec('read_file', 'fs', 'read'), spec('save_note', 'note', 'mutate')] }),
      ...more,
    });
    const names = (t: Awaited<ReturnType<typeof turn>>): string[] => t.requests[0]!.tools.map((tool) => tool.name);
    const machine = (root: string) => ({ kind: 'machine', nodeId: new InMemoryStore().nodes.self().id, root });
    let outside: string;
    beforeEach(() => {
      outside = join(realpathSync(tmp), 'my-notes');
      put(outside, 'MEMORY.md', '- [N](n.md) — NOTE-LINE');
      put(config, 'settings.json', JSON.stringify({ autoMemoryDirectory: outside }));
    });

    it('offers save_note and adds a folder outside the workspace as read-only', async () => {
      const t = await turn({ fs: 'readwrite', options: options() });
      expect(t.prompt).toContain('NOTE-LINE');
      expect(names(t)).toEqual(['read_file', 'save_note']);
      expect(t.requests[0]!.folders).toEqual([{ root: outside, access: 'read', notes: true }]);
      expect(toolContextFor(t.requests[0]!)).toMatchObject({ notesRoot: outside, folders: [{ root: outside, access: 'read', notes: true }] });
    });

    it('leaves a folder inside the workspace to the normal rules', async () => {
      put(ws, '.agents/memory/MEMORY.md', 'INSIDE');
      const t = await turn({ fs: 'readwrite', options: options() });
      expect(t.prompt).toContain('INSIDE');
      expect(names(t)).toContain('save_note');
      expect(t.requests[0]!.folders).toBeUndefined();
      expect(t.requests[0]!.notesRoot).toBe(join(realpathSync(ws), '.agents', 'memory'));
    });

    it('keeps the access the user gave a folder that holds the notes', async () => {
      const given = async (access: string) => turn({ fs: 'readwrite', chat: { folders: [{ workspace: machine(outside), access }] }, options: options() });
      const writable = await given('readwrite');
      expect(writable.requests[0]!.folders).toEqual([{ root: outside, access: 'readwrite' }]);
      expect(names(writable)).toContain('save_note');
      const readOnly = await given('read');
      expect(readOnly.prompt).toContain('NOTE-LINE');
      expect(names(readOnly)).not.toContain('save_note');
      expect(readOnly.requests[0]!.notesRoot).toBeUndefined();
    });

    it('offers no save_note without write access, tool use or a notes folder', async () => {
      expect(names(await turn({ fs: 'read', options: options() }))).toEqual(['read_file']);
      expect(names(await turn({ fs: 'off', options: options() }))).toEqual([]);
      expect(names(await turn({ fs: 'readwrite', model: { supportsTools: false }, options: options() }))).not.toContain('save_note');
      rmSync(join(config, 'settings.json'));
      const none = await turn({ fs: 'readwrite', options: options() });
      expect(names(none)).toEqual(['read_file']);
      expect(none.requests[0]!.notesRoot).toBeUndefined();
    });

    it('gives nothing to Claude Code, a job, a guided or incognito chat, or a chat with no folder', async () => {
      const guided = { chat: { chatId: 'chat', addonId: 'a', addonName: 'A', instructions: 'I', unattended: false, data: [], tools: [], endedReason: null, createdAt: 1 }, tools: [] };
      const none = [
        await turn({ fs: 'readwrite', kind: 'claude_code', options: options() }),
        await turn({ fs: 'readwrite', options: options({ jobFolderFor: () => ws }) }),
        await turn({ fs: 'readwrite', chat: { workspace: null }, options: options({ guidedFor: () => guided }) }),
        await turn({ fs: 'readwrite', chat: { workspace: null, locked: INCOGNITO_LOCK }, options: options() }),
        await turn({ fs: 'readwrite', chat: { workspace: null }, options: options() }),
      ];
      for (const t of none) {
        expect(t.requests).toHaveLength(1);
        expect(names(t)).not.toContain('save_note');
        expect(t.prompt).not.toContain('NOTE-LINE');
        expect(t.requests[0]!.notesRoot).toBeUndefined();
        expect(t.requests[0]!.folders).toBeUndefined();
      }
    });
  });

  describe('with skills', () => {
    const spec = (name: string, source: ToolSource, risk: ToolSpec['risk'] = 'read'): ToolSpec => ({ name, description: '', parameters: { type: 'object', properties: {} }, risk, source, execute: async () => null });
    const skills = [skill('a'), skill('b')];
    const options = (more: TurnRunnerOptions = {}, given: Skill[] = skills, contextWindow: number | null = null): TurnRunnerOptions => ({
      toolProvider: new FakeToolProvider({ tools: [spec('read_file', 'fs'), spec('load_skill', 'skill')] }),
      projectFiles: async (i) => loadProjectFiles({ workspaceRoot: i.workspaceRoot, configDir: config, userRules: false, leaveOutAgentsMd: false, readsFiles: true, contextWindow, skills: given }),
      ...more,
    });
    const names = (t: Awaited<ReturnType<typeof turn>>): string[] => t.requests[0]!.tools.map((tool) => tool.name);

    it('puts the list after the rules and offers load_skill, in a chat with no folder too', async () => {
      const t = await turn({ options: options() });
      expect(t.prompt).toMatch(/PROJECT-RULE\n\n# Skills\n[^]*\n- a: About a\.\n- b: About b\./);
      expect(names(t)).toEqual(['read_file', 'load_skill']);
      expect(toolContextFor(t.requests[0]!).skills).toMatchObject({ names: ['a', 'b'] });
      const bare = await turn({ chat: { workspace: null }, options: options() });
      expect(bare.prompt).toMatch(/^PROFILE-PROMPT\n\n# Skills\n/);
      expect(names(bare)).toContain('load_skill');
    });

    it('gives none to Claude Code, a job, a guided or incognito chat, a model without tools, or when there are none', async () => {
      const guided = { chat: { chatId: 'chat', addonId: 'a', addonName: 'A', instructions: 'I', unattended: false, data: [], tools: [], endedReason: null, createdAt: 1 }, tools: [] };
      const none = [
        await turn({ kind: 'claude_code', options: options() }),
        await turn({ options: options({ jobFolderFor: () => ws }) }),
        await turn({ options: options({ jobFolderFor: () => ws, jobAppContextFor: () => true }) }),
        await turn({ chat: { workspace: null }, options: options({ guidedFor: () => guided }) }),
        await turn({ chat: { workspace: null, locked: INCOGNITO_LOCK }, options: options() }),
        await turn({ model: { supportsTools: false }, options: options() }),
        await turn({ options: options({}, []) }),
        // Nothing to load them with.
        await turn({ options: options({ toolProvider: new FakeToolProvider({ tools: [spec('read_file', 'fs')] }) }) }),
      ];
      for (const [n, t] of none.entries()) {
        expect(t.requests, `${n}`).toHaveLength(1);
        expect(t.prompt, `${n}`).not.toContain('# Skills');
        expect(names(t), `${n}`).not.toContain('load_skill');
        expect(t.requests[0]!.skills, `${n}`).toBeUndefined();
        expect(t.notices, `${n}`).toEqual([[]]);
      }
    });

    it('says once in the chat how many were left out', async () => {
      const many = Array.from({ length: 40 }, (_, i) => skill(`s${i}`, 'd'.repeat(1000)));
      const t = await turn({ turns: 2, options: options({}, many) });
      expect(t.notices).toEqual([['29 of 40 skills were left out of the list, which holds 12,000 characters.'], []]);
    });

    it("says once in the chat that the skills couldn't be read", async () => {
      const problem = "The skills couldn't be read in time, so this reply was written without them.";
      const failing = (tools: ToolSpec[]): TurnRunnerOptions => ({
        toolProvider: new FakeToolProvider({ tools }),
        projectFiles: async (i) => loadProjectFiles({ workspaceRoot: i.workspaceRoot, configDir: config, userRules: false, leaveOutAgentsMd: false, readsFiles: true, contextWindow: null, skills: [], skillsProblem: problem }),
      });
      const t = await turn({ turns: 2, options: failing([spec('load_skill', 'skill')]) });
      expect(t.notices).toEqual([[problem], []]);
      expect(names(t)).toEqual([]);
      // Nothing to miss where there would be no skills anyway.
      expect((await turn({ options: failing([spec('read_file', 'fs')]) })).notices).toEqual([[]]);
    });
  });
});
