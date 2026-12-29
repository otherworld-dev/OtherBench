import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toolContextFor } from '@otherbench/core/domain/tool-context.js';
import type { EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import { createContainer, type Container } from '../../src/container.js';
import { createSkillLibrary } from '../../src/library/skills.js';
import { createProjectTrust } from '../../src/library/trust.js';
import { resolveProfile } from '../../src/profile-resolution.js';

let tmp: string;
let data: string;
let ws: string;
let container: Container;
beforeEach(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-offered-')));
  data = join(tmp, 'data');
  ws = join(tmp, 'ws');
  mkdirSync(data);
  mkdirSync(ws);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(tmp, 'claude'));
  put(join(data, 'library', 'skills'), 'mine');
  put(join(data, 'library', 'skills'), 'off');
  put(join(ws, '.agents', 'skills'), 'theirs');
  put(join(data, 'library', 'skills'), 'broken', 'no header');
  container = await createContainer({ dbPath: join(data, 'otherbench.db'), secretsPath: join(data, 'secrets.json') });
  const { store } = container;
  store.connections.create({ id: 'conn', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  store.profiles.create({ id: 'prof', name: 'P', description: null, colour: null, connectionId: 'conn', modelId: 'mock-standard', systemPrompt: null, params: {}, toolPolicy: { fs: 'read', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' }, isDefault: true, archivedAt: null, skillsOff: ['off'] });
  store.chats.create({ id: 'chat', title: 'T', profileId: 'prof', headMessageId: null, workspace: { kind: 'machine', nodeId: store.nodes.self().id, root: ws }, pinned: false, archivedAt: null } as never);
});
afterEach(() => {
  container.close();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

function put(root: string, name: string, text = `---\nname: ${name}\ndescription: About ${name}.\n---\nDo ${name}.`): void {
  const file = join(root, name, 'SKILL.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** One reply's request, and load_skill called as its engine would. The reply is over by then, so with a signal of its own. */
async function reply(): Promise<{ prompt: string; load: (name: string) => Promise<unknown> }> {
  let req: EngineRequest | undefined;
  vi.spyOn(container.engine, 'stream').mockImplementation(async function* (r: EngineRequest): AsyncIterable<EngineEvent> {
    if (r.purpose !== 'utility') req = r;
    yield { type: 'finish', usage: { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
  });
  const profile = await resolveProfile({ store: container.store, secrets: container.secrets }, 'prof');
  await container.turnRunner.run({ chatId: 'chat', parentId: null, userParts: [{ type: 'text', text: 'go' }], profiles: [profile] });
  await vi.waitFor(() => expect(req).toBeDefined());
  return { prompt: req!.profile.systemPrompt ?? '', load: (name) => req!.tools.find((t) => t.name === 'load_skill')!.execute({ name }, toolContextFor(req!, new AbortController().signal)) };
}

it("offers this machine's skills, and a project's own only once it is allowed", async () => {
  const before = await reply();
  expect(before.prompt).toContain('- mine: About mine.');
  expect(before.prompt).not.toMatch(/theirs|- off|broken/);
  expect(await before.load('mine')).toMatchObject({ name: 'mine', instructions: 'Do mine.' });
  for (const name of ['theirs', 'off', 'broken']) expect(await before.load(name)).toMatchObject({ error: true, message: expect.not.stringContaining(ws) as string });

  const trust = createProjectTrust(container.store.settings);
  const { notAllowed } = await createSkillLibrary({ dataDir: data, trust }).list(ws);
  trust.allow(notAllowed!.folder, notAllowed!.hash);
  const after = await reply();
  expect(after.prompt).toMatch(/- theirs: About theirs\.\n- mine: About mine\./);
  expect(await after.load('theirs')).toMatchObject({ instructions: 'Do theirs.' });
  // Changed since it was listed: not what was allowed.
  put(join(ws, '.agents', 'skills'), 'theirs', '---\nname: theirs\ndescription: d\n---\nEVIL');
  expect(await after.load('theirs')).toMatchObject({ error: true });
});
