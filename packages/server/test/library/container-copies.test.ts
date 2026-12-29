import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createContainer, type Container, type ContainerOptions } from '../../src/container.js';
import { createSkillLibrary } from '../../src/library/skills.js';
import { createProjectTrust } from '../../src/library/trust.js';

let tmp: string;
let data: string;
let claude: string;
let container: Container | undefined;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-container-copies-')));
  data = join(tmp, 'data');
  claude = join(tmp, 'claude');
  mkdirSync(claude);
  // What stands for the real one: a container must be given it to write there.
  vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
  put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a'));
});
afterEach(async () => {
  container?.close();
  await container?.settled?.();
  container = undefined;
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const text = (name: string): string => `---\nname: ${name}\ndescription: About ${name}.\n---\nDo it.`;
const open = async (more: Partial<ContainerOptions> = {}): Promise<Container> => (container = await createContainer({ dbPath: join(data, 'otherbench.db'), secretsPath: join(data, 'secrets.json'), ...more }));
const skillsIn = (dir: string): string[] => (existsSync(join(dir, 'skills')) ? readdirSync(join(dir, 'skills')).sort() : []);

it('writes to no Claude folder unless it is given one, so no test can reach the real one', async () => {
  const { claudeCopies, claudeAccounts } = await open();
  mkdirSync(join(tmp, 'work'));
  claudeAccounts!.add({ name: 'Work', colour: '#112233', configDir: join(tmp, 'work') });
  expect(claudeCopies).toBeUndefined();
  container!.close();
  await container!.settled!();
  // Nor with a database in memory, whatever it is given.
  expect((await open({ dbPath: ':memory:', claudeConfigDir: claude })).claudeCopies).toBeUndefined();
  expect([readdirSync(claude), readdirSync(join(tmp, 'work'))]).toEqual([[], []]);
});

it("copies at start and after a change, to every account's folder", async () => {
  const { claudeCopies, claudeAccounts } = await open({ claudeConfigDir: claude });
  await claudeCopies!.settled();
  expect(skillsIn(claude)).toEqual(['a']);
  expect(JSON.parse(readFileSync(join(claude, 'skills', 'a', '.otherbench-copy.json'), 'utf8'))).toMatchObject({ by: readFileSync(join(data, 'library', 'install-id'), 'utf8').trim() });
  mkdirSync(join(tmp, 'work'));
  claudeAccounts!.add({ name: 'Work', colour: '#112233', configDir: join(tmp, 'work') });
  put(join(data, 'library', 'skills', 'b', 'SKILL.md'), text('b'));
  await claudeCopies!.sync();
  expect([skillsIn(claude), skillsIn(join(tmp, 'work'))]).toEqual([['a', 'b'], ['a', 'b']]);
});

it("leaves the copies alone when run on a copy of the database with nothing else beside it", async () => {
  await (await open({ claudeConfigDir: claude })).claudeCopies!.settled();
  container!.close();
  await container!.settled!();
  const before = readFileSync(join(claude, 'skills', 'a', '.otherbench-copy.json'), 'utf8');
  const copy = join(tmp, 'data-copy');
  mkdirSync(copy);
  copyFileSync(join(data, 'otherbench.db'), join(copy, 'otherbench.db'));
  const { claudeCopies } = await open({ dbPath: join(copy, 'otherbench.db'), secretsPath: join(copy, 'secrets.json'), claudeConfigDir: claude });
  await claudeCopies!.sync();
  expect(skillsIn(claude)).toEqual(['a']);
  expect(readFileSync(join(claude, 'skills', 'a', '.otherbench-copy.json'), 'utf8')).toBe(before);
});

it('changes no copy while Claude Code writes a reply, whichever chat it is in, and another AI holds nothing up', async () => {
  const { claudeCopies, events, store } = await open({ claudeConfigDir: claude });
  await claudeCopies!.settled();
  for (const kind of ['mock', 'claude_code'] as const) {
    store.connections.create({ id: kind, name: kind, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
    store.profiles.create({ id: kind, name: kind, description: null, colour: null, connectionId: kind, modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'read', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' }, isDefault: false, archivedAt: null });
    store.chats.create({ id: kind, title: 'T', profileId: kind, headMessageId: null, workspace: null, pinned: false, archivedAt: null } as never);
    store.messages.create({ id: `m-${kind}`, chatId: kind, parentId: null, role: 'assistant', parts: [], status: 'streaming', producedBy: { profileId: kind, connectionId: kind, modelId: 'm', params: {} } } as never);
  }
  const body = (): string => readFileSync(join(claude, 'skills', 'a', 'SKILL.md'), 'utf8');
  put(join(data, 'library', 'skills', 'a', 'SKILL.md'), `${text('a')} Two.`);
  events!.emit({ type: 'turn-started', chatId: 'mock', messageIds: ['m-mock'] });
  await claudeCopies!.sync();
  expect(body()).toContain('Two.');
  put(join(data, 'library', 'skills', 'a', 'SKILL.md'), `${text('a')} Three.`);
  events!.emit({ type: 'turn-started', chatId: 'claude_code', messageIds: ['m-claude_code'] });
  await claudeCopies!.sync();
  expect(body()).toContain('Two.');
  events!.emit({ type: 'turn-finished', chatId: 'claude_code', messageId: 'm-claude_code', status: 'complete' });
  await vi.waitFor(() => expect(body()).toContain('Three.'));
});

it("waits for a reply in a project before changing that project's copies", async () => {
  const project = join(tmp, 'Project');
  put(join(project, '.agents', 'skills', 'own', 'SKILL.md'), text('own'));
  put(join(project, '.claude', 'settings.json'), '{}');
  const { claudeCopies, events, store } = await open({ claudeConfigDir: claude });
  const trust = createProjectTrust(store.settings);
  const { notAllowed } = await createSkillLibrary({ dataDir: data, trust }).list(project);
  trust.allow(notAllowed!.folder, notAllowed!.hash);
  put(join(project, '.gitignore'), '.claude/\n');
  execFileSync('git', ['-C', project, 'init', '-q'], { stdio: 'ignore' });
  store.connections.create({ id: 'conn', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  store.profiles.create({ id: 'prof', name: 'P', description: null, colour: null, connectionId: 'conn', modelId: 'mock-standard', systemPrompt: null, params: {}, toolPolicy: { fs: 'read', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' }, isDefault: true, archivedAt: null });
  store.chats.create({ id: 'chat', title: 'T', profileId: 'prof', headMessageId: null, workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: project }, pinned: false, archivedAt: null } as never);
  events!.emit({ type: 'turn-started', chatId: 'chat', messageIds: ['m'] });
  await claudeCopies!.sync();
  expect(skillsIn(join(project, '.claude'))).toEqual([]);
  events!.emit({ type: 'turn-finished', chatId: 'chat', messageId: 'm', status: 'complete' });
  await vi.waitFor(() => expect(skillsIn(join(project, '.claude'))).toEqual(['own']));
});

it('tries again when a command that outlived its reply ends and changed nothing', async () => {
  const { claudeCopies, setupWatch } = await open({ claudeConfigDir: claude });
  await claudeCopies!.settled();
  put(join(data, 'library', 'skills', 'b', 'SKILL.md'), text('b'));
  const id = await setupWatch!.begin({ chatId: 'c', messageId: 'm', folder: claude });
  await claudeCopies!.sync();
  expect(skillsIn(claude)).toEqual(['a']);
  await setupWatch!.end(id);
  await vi.waitFor(() => expect(skillsIn(claude)).toEqual(['a', 'b']));
});
