import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import type { ResolvedProfile, ToolPolicy } from '@otherbench/core/types/config.js';
import { TOOLS_SERVER_NAME } from '../src/start-config.js';
import { EngineChat } from './engine-chat.js';
import { policy, windows } from './hook-helpers.js';
import type { Script, ScriptedTurn } from './scripted-codex.js';

let chat: EngineChat;
beforeEach(() => {
  chat = new EngineChat();
});
afterEach(() => chat.clean());

/** One reply through the real TurnRunner, tool provider and tools server, with a scripted Codex. */
async function reply(over: Partial<ToolPolicy>, script: Script, o: { skills?: string[]; projectSkills?: string[]; workspaceRoot?: string } = {}): Promise<{ prompt: string }> {
  const { store, provider, work } = chat.hooks;
  const root = o.workspaceRoot ?? work;
  const connection = store.connections.create({ id: 'conn1', name: 'ChatGPT', kind: 'codex', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  store.chats.create({ id: 'c2', title: 't', profileId: 'p1', headMessageId: null, workspace: { kind: 'machine', nodeId: store.nodes.self().id, root }, pinned: false, archivedAt: null } as never);
  const profile: ResolvedProfile = { id: 'p1', name: 'Codex', description: null, colour: null, connectionId: 'conn1', modelId: 'gpt-x', systemPrompt: null, params: {}, toolPolicy: policy({ subagents: true, ...over }), isDefault: false, archivedAt: null, connection, apiKey: null, model: null };
  let failed: unknown;
  chat.codex.scripts = [
    async (turn) => {
      try {
        await script(turn);
      } catch (err) {
        failed = err;
      }
      turn.done();
    },
  ];
  const names = o.skills ?? [];
  const runner = new TurnRunner(store, chat.engine, {
    toolProvider: provider,
    pathExists: () => true,
    ...(names.length > 0 ? { projectFiles: async () => ({ prompt: '', notice: null, skills: { prompt: '# Skills', names, projectNames: o.projectSkills ?? [], notice: null } }) } : {}),
  });
  const { assistantMessageIds } = await runner.run({ chatId: 'c2', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [profile] });
  const said = await vi.waitFor(() => {
    const message = store.messages.get(assistantMessageIds[0]!)!;
    expect(message.status).toMatch(/complete|error/);
    return message;
  }, 10_000);
  expect(said.error).toBeNull();
  if (failed) throw failed;
  return { prompt: chat.codex.asked('thread/start')[0].developerInstructions as string };
}

/** A call of one of OtherBench's tools, told of as Codex does. */
const own = (turn: ScriptedTurn, name: string, args: Record<string, unknown>) => turn.ownTool(randomUUID(), name, args);
const text = (result: { content: { text: string }[] }): string => result.content.map((part) => part.text).join('\n');

describe.runIf(windows)('the tools a Codex reply has', () => {
  it.each<[string, Partial<ToolPolicy>, string[], string[]]>([
    ['its shell on', {}, ['write_file', 'edit_file', 'read_file', 'load_skill'], ['run_command', 'subagent', 'list_dir', 'search_files']],
    ['the shell off', { shell: false }, ['write_file', 'read_file', 'list_dir', 'search_files', 'load_skill'], ['run_command', 'subagent']],
    ['the shell in the sandbox', { shellRuns: 'sandbox' }, ['run_command', 'write_file', 'read_file', 'list_dir'], ['subagent']],
    ['files read-only', { fs: 'read' }, ['read_file', 'load_skill'], ['run_command', 'subagent', 'write_file', 'edit_file', 'list_dir']],
  ])('with %s, the prompt names exactly those on the tools server', async (_name, over, has, lacks) => {
    chat.hooks.skill('tidy');
    let listed: string[] = [];
    const { prompt } = await reply(over, async (turn) => void (listed = (await turn.server.listedTools()).map((tool) => tool.name)), { skills: ['tidy'] });
    const named = /OtherBench gives you these tools: ([^.]*)\./.exec(prompt)?.[1]?.split(', ');
    expect(named).toEqual(listed.map((name) => `mcp__${TOOLS_SERVER_NAME}__${name}`).sort());
    // Core's own list, by names Codex can't call.
    expect(prompt).not.toContain('The tools you can use right now');
    expect(listed).toEqual(expect.arrayContaining(has));
    for (const name of lacks) expect(listed).not.toContain(name);
  });

  it('with its shell on and no skills there is no read_file', async () => {
    let listed: string[] = [];
    await reply({}, async (turn) => void (listed = (await turn.server.listedTools()).map((tool) => tool.name)));
    expect(listed).toContain('write_file');
    expect(listed).not.toContain('read_file');
  });
});

describe.runIf(windows)("a skill's other files, with Codex's shell on", () => {
  it('can be read once it is loaded, and nothing else of the data folder', async () => {
    const { hooks } = chat;
    const folder = hooks.skill('tidy');
    const other = hooks.skill('other');
    writeFileSync(join(folder, '.env'), 'SECRET-1');
    writeFileSync(join(hooks.folder('data'), 'secrets.json'), 'SECRET-2');
    writeFileSync(join(hooks.work, '.env'), 'SECRET-3');
    writeFileSync(join(hooks.folder('project', '.claude', 'certificates'), 'key.pem'), 'SECRET-4');
    writeFileSync(join(hooks.work, 'a.txt'), 'alpha');
    await reply(
      {},
      async (turn) => {
        const { server } = turn;
        const read = async (path: string) => own(turn, 'read_file', { path });
        expect((await server.listedTools()).find((tool) => tool.name === 'read_file')?.description).toMatch(/your own commands can't open: the other files of a skill/);
        expect((await read(join(folder, 'more.md'))).isError).toBe(true);
        const loaded = JSON.parse(text(await own(turn, 'load_skill', { name: 'tidy' }))) as { instructions: string; note: string };
        expect(loaded.instructions).toBe('Do tidy.');
        expect(loaded.note).toContain('use your own shell');
        expect(loaded.note).toContain('read_file');
        expect(loaded.note).toContain("its scripts can't be run from there");
        expect(loaded.note).not.toContain('run_command');
        expect(text(await read(join(folder, 'more.md')))).toContain('More of tidy.');
        expect(text(await read('a.txt'))).toContain('alpha');
        for (const path of [join(folder, '.env'), join(other, 'more.md'), join(hooks.base, 'data', 'secrets.json'), join(folder, '..', '..', '..', 'secrets.json'), '.env', '.claude/certificates/key.pem']) {
          const refused = await read(path);
          expect(refused.isError, path).toBe(true);
          expect(text(refused)).not.toContain('SECRET-');
        }
        expect((await own(turn, 'write_file', { path: join(folder, 'more.md'), content: 'x' })).isError).toBe(true);
        // What the note says of its scripts.
        expect((await turn.check('c1', 'Bash', { command: `Get-Content "${join(folder, 'more.md')}"` })).deny).toContain("OtherBench's own folders");
      },
      { skills: ['tidy', 'other'] }
    );
    expect(readFileSync(join(folder, 'more.md'), 'utf8')).toBe('More of tidy.');
    expect(hooks.cards).toEqual([]);
    expect(hooks.store.audit.list('c2').filter((row) => row.toolName === 'read_file').length).toBeGreaterThan(5);
  });

  it("keeps the data folder closed in a chat whose own folder it is in, bar a skill's", async () => {
    const { hooks } = chat;
    const folder = hooks.skill('tidy');
    writeFileSync(join(hooks.folder('data'), 'secrets.json'), 'SECRET-2');
    await reply(
      { fs: 'read' },
      async (turn) => {
        await own(turn, 'load_skill', { name: 'tidy' });
        const refused = await own(turn, 'read_file', { path: 'data/secrets.json' });
        expect(refused.isError).toBe(true);
        expect(text(refused)).toContain("OtherBench's own folders");
        expect(text(await own(turn, 'read_file', { path: join(folder, 'more.md') }))).toContain('More of tidy.');
      },
      { skills: ['tidy'], workspaceRoot: hooks.base }
    );
  });

  it("says a project's own skill can be used from its folder", async () => {
    chat.hooks.skill('ours', 'project');
    await reply(
      {},
      async (turn) => {
        const { note } = JSON.parse(text(await own(turn, 'load_skill', { name: 'ours' }))) as { note: string };
        expect(note).toContain('use your own shell');
        expect(note).not.toContain("can't be run");
        expect((await turn.check('c1', 'Bash', { command: 'Get-Content .agents/skills/ours/more.md' })).allow).toBe(true);
      },
      { skills: ['ours'], projectSkills: ['ours'] }
    );
  });
});
