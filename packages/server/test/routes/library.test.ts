import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppEvent } from '@otherbench/core/types/events.js';
import type { AllowedProject, CommandLibraryView, SkillImportPreview, SkillLibraryView, WaitingCommands, WaitingSkills } from '@otherbench/core/types/skill-library.js';
import { createApp } from '../../src/app.js';
import { createContainer, type Container } from '../../src/container.js';
import { forwardedApi } from '../../src/peer/forward.js';

const DESKTOP = 'http://tauri.localhost';
let tmp: string;
let data: string;
let claude: string;
let project: string;
let container: Container;
let app: Hono;
beforeEach(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-library-routes-')));
  data = join(tmp, 'data');
  claude = join(tmp, 'claude');
  project = join(tmp, 'Project');
  for (const dir of [data, claude, project]) mkdirSync(dir);
  await open();
});
afterEach(async () => {
  container.close();
  await container.settled?.();
  rmSync(tmp, { recursive: true, force: true });
});
async function open(): Promise<void> {
  container = await createContainer({ dbPath: join(data, 'otherbench.db'), secretsPath: join(data, 'secrets.json'), claudeConfigDir: claude });
  app = createApp(container, { corsOrigins: [DESKTOP], token: 'launch-token' });
  await container.claudeCopies!.settled();
}

const put = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const text = (name: string, body = 'Do it.'): string => `---\nname: ${name}\ndescription: About ${name}.\n---\n${body}`;
const command = (body: string): string => `---\ndescription: A command\n---\n${body}`;
const send = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown, headers: Record<string, string> = { Origin: DESKTOP }, to: Hono<any> = app): Promise<{ status: number; json: T }> => {
  const res = await to.request(`/api/library${path}`, { method, headers: { Authorization: 'Bearer launch-token', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, json: (res.status === 204 ? null : await res.json().catch(() => null)) as T };
};
const list = async (): Promise<SkillLibraryView> => (await send<SkillLibraryView>('GET', '/skills')).json;
async function importFrom(folder: string, replace?: string): Promise<number> {
  const { json } = await send<SkillImportPreview>('POST', '/skills/import/preview', { folder });
  return (await send('POST', '/skills/import', { folder: json.folder, skills: json.skills.map(({ name, hash }) => ({ name, hash, ...(replace ? { replace } : {}) })) })).status;
}
async function chatIn(folder: string | null, locked?: string): Promise<string> {
  const make = async (path: string, body: unknown): Promise<string> => {
    const res = await app.request(`/api/${path}`, { method: 'POST', headers: { Authorization: 'Bearer launch-token', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status, path).toBeLessThan(300);
    return ((await res.json()) as { id: string }).id;
  };
  const connectionId = await make('connections', { name: 'Mock', kind: 'mock' });
  const profileId = await make('profiles', { name: 'P', connectionId, modelId: 'mock-standard' });
  const id = await make('chats', { title: 'T', profileId, workspaceRoot: folder });
  if (locked === undefined) return id;
  return container.store.chats.create({ ...container.store.chats.get(id)!, id: randomUUID(), locked }).id;
}

/** Every call that changes something, or reads a folder of the caller's choice. */
const CHANGES: [string, unknown][] = [
  ['/skills/check', {}],
  ['/skills/import/preview', { folder: 'from' }],
  ['/skills/import', { folder: 'from', skills: [{ name: 'a', hash: 'x' }] }],
  ['/skills/a/remove', {}],
  ['/skills/a/use-library-copy', {}],
  ['/project-skills/allow', { chatId: 'c', hash: 'x' }],
  ['/project-commands/allow', { chatId: 'c', hash: 'x' }],
  ['/allowed/take-back', { folder: 'x' }],
  ['PUT /commands/a', { description: 'New', argumentHint: '', instructions: 'New.', version: null }],
  ['DELETE /commands/a?version=x', undefined],
];

describe('who may call', () => {
  it.each(CHANGES)('%s only comes from the desktop app’s own window', async (call, body) => {
    const [method, path] = call.startsWith('/') ? ['POST', call] : (call.split(' ') as [string, string]);
    put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a'));
    put(join(data, 'library', 'commands', 'a.md'), command('Old.'));
    const from = (headers: Record<string, string>, to?: Hono<any>) => send(method, path, body, headers, to);
    const refused = { status: 403, json: { kind: 'desktop_app_only' } };
    // A program here, such as a command a model runs; and a browser tab, or an add-on's page, which has the server's own address.
    expect(await from({})).toMatchObject(refused);
    expect((await from({ Origin: 'http://localhost' })).status).toBe(403);
    expect((await from({ Origin: 'null' })).status).toBe(403);
    // Not signed in at all.
    expect((await from({ Origin: DESKTOP, Authorization: 'Bearer wrong' })).status).toBe(401);
    // A phone through the remote access listener, whatever it says it is.
    const phone = createApp(container, { viaDoor: true, corsOrigins: [DESKTOP], token: 'launch-token' });
    expect(await from({ Origin: DESKTOP }, phone)).toMatchObject(refused);
    // A paired machine: the route isn't there.
    const peer = await forwardedApi(container).request(`/library${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, { peerNodeId: 'peer' });
    expect([403, 404]).toContain(peer.status);
    expect(readFileSync(join(data, 'library', 'commands', 'a.md'), 'utf8')).toBe(command('Old.'));
    expect(existsSync(join(data, 'library', 'skills', 'a', 'SKILL.md'))).toBe(true);
  });

  it.each(['/skills', '/skills/a', '/project-skills?chatId=c', '/project-commands?chatId=c', '/commands', '/allowed'])('GET %s only at this machine', async (path) => {
    const phone = createApp(container, { viaDoor: true, corsOrigins: [DESKTOP], token: 'launch-token' });
    expect((await send('GET', path, undefined, {}, phone)).status).toBe(403);
    const peer = await forwardedApi(container).request(`/library${path}`, {}, { peerNodeId: 'peer' });
    expect(peer.status).toBe(404);
  });
});

it('tells a plain browser that it may only look, and offers it no project skills to allow', async () => {
  put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a'));
  put(join(project, '.agents', 'skills', 'b', 'SKILL.md'), text('b'));
  const chat = await chatIn(project);
  expect((await send('GET', '/skills', undefined, {})).json).toMatchObject({ canChange: false, skills: [{ name: 'a' }] });
  expect((await send('GET', `/project-skills?chatId=${chat}`, undefined, {})).json).toEqual({ waiting: null });
  expect((await send('GET', `/project-skills?chatId=${chat}`)).json).toMatchObject({ waiting: { skills: [{ name: 'b' }] } });
});

describe('an import that was cut off between its two moves', () => {
  async function cutOff(): Promise<string> {
    put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a'));
    await send('POST', '/skills/check');
    const hash = (await list()).skills[0]!.hash;
    expect(existsSync(join(claude, 'skills', 'a', 'SKILL.md'))).toBe(true);
    container.close();
    await container.settled?.();
    const old = join(data, 'library', 'replaced', 'a-2026-12-29');
    mkdirSync(dirname(old), { recursive: true });
    renameSync(join(data, 'library', 'skills', 'a'), old);
    const work = join(data, 'library', 'importing', 'a-Ab12Cd');
    put(join(work, 'new', 'SKILL.md'), text('a', 'New.'));
    put(join(work, 'note.json'), JSON.stringify({ name: 'a', to: 'a-2026-12-29', had: hash, hash: 'x' }));
    return old;
  }

  it('is put right at the next start', async () => {
    const old = await cutOff();
    await open();
    expect(existsSync(old)).toBe(false);
    expect(await list()).toMatchObject({ problems: [], skills: [{ name: 'a', claude: [{ state: 'copied' }] }] });
  });

  it('is said on the page when it cannot be, and Claude Code keeps its copy until then', async () => {
    const old = await cutOff();
    put(join(old, 'SKILL.md'), text('a', 'Changed.'));
    await open();
    await send('POST', '/skills/check');
    expect(await list()).toMatchObject({ skills: [], problems: [{ folder: old, problem: expect.stringContaining('cut off') as string }] });
    expect(existsSync(join(claude, 'skills', 'a', 'SKILL.md'))).toBe(true);
    // The user moves it back.
    renameSync(old, join(data, 'library', 'skills', 'a'));
    await send('POST', '/skills/check');
    expect(await list()).toMatchObject({ problems: [], skills: [{ name: 'a', claude: [{ state: 'copied' }] }] });
  });
});

describe('the library', () => {
  it('lists, imports, shows, and removes a skill, and keeps Claude Code’s copies in step', async () => {
    const from = join(tmp, 'from');
    put(join(from, 'SKILL.md'), text('a'));
    put(join(from, '.env'), 'PRIVATE');
    expect(await list()).toEqual({ skills: [], canChange: true, problems: [], replacedFolder: join(data, 'library', 'replaced') });
    expect(await importFrom(from)).toBe(200);
    expect((await list()).skills).toEqual([
      expect.objectContaining({ name: 'a', description: 'About a.', licence: null, imported: { from, edited: false }, newer: null, claude: [{ folder: join(claude, 'skills'), state: 'copied', why: null }] }),
    ]);
    expect(existsSync(join(claude, 'skills', 'a', 'SKILL.md'))).toBe(true);
    expect((await send('GET', '/skills/a')).json).toMatchObject({ name: 'a', text: text('a'), textCut: false, paths: ['SKILL.md'] });
    expect((await send('GET', '/skills/nope')).status).toBe(404);
    put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a', 'My way.'));
    expect((await list()).skills[0]!.imported).toEqual({ from, edited: true });
    const { json } = await send('POST', '/skills/a/remove');
    expect(readFileSync(join(json['to'] as string, 'SKILL.md'), 'utf8')).toContain('My way.');
    expect((await list()).skills).toEqual([]);
    expect(existsSync(join(claude, 'skills', 'a'))).toBe(false);
  });

  it('puts the library’s copy in place of the user’s own', async () => {
    put(join(claude, 'skills', 'a', 'SKILL.md'), 'mine');
    put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a'));
    const checked = await send<SkillLibraryView>('POST', '/skills/check');
    expect(checked.json.skills[0]!.claude).toMatchObject([{ state: 'own-copy' }]);
    const { json } = await send<SkillLibraryView>('POST', '/skills/a/use-library-copy');
    expect(json.skills[0]!.claude).toMatchObject([{ state: 'copied' }]);
    // There is no other to replace.
    expect((await send('POST', '/skills/a/use-library-copy')).status).toBe(409);
  });

  it('says why Claude Code has nothing', async () => {
    rmSync(join(claude, 'skills'), { recursive: true, force: true });
    mkdirSync(join(tmp, 'elsewhere'));
    symlinkSync(join(tmp, 'elsewhere'), join(claude, 'skills'), 'junction');
    put(join(data, 'library', 'skills', 'a', 'SKILL.md'), text('a'));
    const { json } = await send<SkillLibraryView>('POST', '/skills/check');
    expect(json.skills[0]!.claude).toEqual([{ folder: join(claude, 'skills'), state: 'off', why: expect.stringContaining('is a link') }]);
  });

  it.each([{}, { folder: '' }, { folder: 'x', skills: [] }, { folder: 'x', skills: [{ name: '../a', hash: 'x' }] }, { folder: 'x', skills: [{ name: 'a' }] }, { folder: 'x', skills: [{ name: 'a', hash: 'x', replace: true }] }])('refuses the import %j', async (body) => {
    expect((await send('POST', '/skills/import', body)).status).toBe(400);
  });
});

describe("a project's own skills", () => {
  const waiting = async (chatId: string): Promise<WaitingSkills | null> => (await send<{ waiting: WaitingSkills | null }>('GET', `/project-skills?chatId=${chatId}`)).json.waiting;

  it('are shown whole, and allowed as they were shown', async () => {
    put(join(project, '.agents', 'skills', 'a', 'SKILL.md'), text('a', 'Run <b>this</b>.'));
    put(join(project, '.agents', 'skills', 'a', 'run.sh'), 'echo');
    const chat = await chatIn(project);
    const shown = (await waiting(chat))!;
    expect(shown).toMatchObject({ folder: join(project, '.agents', 'skills'), skills: [{ name: 'a', text: text('a', 'Run <b>this</b>.'), paths: ['SKILL.md', 'run.sh'] }] });
    put(join(project, '.agents', 'skills', 'a', 'run.sh'), 'echo something else');
    expect((await send('POST', '/project-skills/allow', { chatId: chat, hash: shown.hash })).status).toBe(409);
    expect((await container.skills!.library.list(project)).skills).toEqual([]);
    const allowed = (await waiting(chat))!.hash;
    expect((await send('POST', '/project-skills/allow', { chatId: chat, hash: allowed })).status).toBe(204);
    expect((await container.skills!.library.list(project)).skills).toMatchObject([{ name: 'a', level: 'project' }]);
    expect(await waiting(chat)).toBeNull();
    // Another pane, or window, that still shows the same: it is allowed, so there is nothing to refuse, and all are told.
    const events: AppEvent[] = [];
    container.events!.subscribe((e) => void events.push(e));
    expect((await send('POST', '/project-skills/allow', { chatId: chat, hash: allowed })).status).toBe(204);
    expect(events).toContainEqual({ type: 'project-skills-changed' });
    expect((await send('POST', '/project-skills/allow', { chatId: chat, hash: shown.hash })).status).toBe(409);
    // And again when they change.
    put(join(project, '.agents', 'skills', 'a', 'run.sh'), 'echo more');
    expect(await waiting(chat)).not.toBeNull();
    // What was allowed isn't what is there now.
    expect((await send('POST', '/project-skills/allow', { chatId: chat, hash: allowed })).status).toBe(409);
  });

  it('are copied for Claude Code once allowed, where git ignores them', async () => {
    execFileSync('git', ['init', '-q', project]);
    put(join(project, '.gitignore'), '.claude/skills/\n');
    put(join(project, '.claude', 'settings.json'), '{}');
    put(join(project, '.agents', 'skills', 'a', 'SKILL.md'), text('a'));
    const chat = await chatIn(project);
    await send('POST', '/project-skills/allow', { chatId: chat, hash: (await waiting(chat))!.hash });
    expect(existsSync(join(project, '.claude', 'skills', 'a', 'SKILL.md'))).toBe(true);
  });

  it('are not offered in a chat that gets no skills, and none wait where there are none', async () => {
    expect(await waiting(await chatIn(project))).toBeNull();
    put(join(project, '.agents', 'skills', 'a', 'SKILL.md'), text('a'));
    expect(await waiting(await chatIn(null))).toBeNull();
    for (const locked of ['incognito', 'job']) expect(await waiting(await chatIn(project, locked)), locked).toBeNull();
    expect((await send('GET', '/project-skills?chatId=nope')).status).toBe(404);
  });
});

describe("a project's own commands", () => {
  const file = (name: string): string => join(project, '.agents', 'commands', name);
  const command = (body: string): string => `---\ndescription: About it.\nargument-hint: "[version]"\n---\n${body}`;
  const waiting = async (chatId: string): Promise<WaitingCommands | null> => (await send<{ waiting: WaitingCommands | null }>('GET', `/project-commands?chatId=${chatId}`)).json.waiting;

  it('are shown whole, with hidden characters spelled out, and allowed as they were shown, apart from the skills', async () => {
    put(file('release.md'), command('Release\u202E now.'));
    put(file('run.sh'), 'echo');
    put(join(project, '.agents', 'skills', 'a', 'SKILL.md'), text('a'));
    const chat = await chatIn(project);
    const shown = (await waiting(chat))!;
    expect(shown).toEqual({ folder: join(project, '.agents', 'commands'), hash: shown.hash, commands: [{ name: 'release', description: 'About it.', argumentHint: '[version]', text: expect.stringMatching(/^Release<U\+202E> now\.$/) as string }], others: ['run.sh'], broken: [] });
    // Not to a plain browser, which couldn't allow them.
    expect((await send('GET', `/project-commands?chatId=${chat}`, undefined, {})).json).toEqual({ waiting: null });
    put(file('release.md'), command('Something else.'));
    expect((await send('POST', '/project-commands/allow', { chatId: chat, hash: shown.hash })).status).toBe(409);
    const { hash } = (await waiting(chat))!;
    const events: AppEvent[] = [];
    container.events!.subscribe((e) => void events.push(e));
    expect((await send('POST', '/project-commands/allow', { chatId: chat, hash })).status).toBe(204);
    expect(events).toContainEqual({ type: 'project-skills-changed' });
    expect(await waiting(chat)).toBeNull();
    expect((await container.commands!.list(project)).commands).toMatchObject([{ name: 'release', level: 'project' }]);
    expect((await container.skills!.library.list(project)).skills).toEqual([]);
    // Another window that still shows the same.
    expect((await send('POST', '/project-commands/allow', { chatId: chat, hash })).status).toBe(204);
  });

  it("are shown with why when they can't be used, and there is nothing to allow", async () => {
    put(file('start.md'), 'Start.');
    expect(await waiting(await chatIn(project))).toMatchObject({ commands: [], others: [], broken: [{ name: 'start.md', problem: 'It has no header between two "---" lines.' }] });
  });

  it('are not offered in a chat that gets none', async () => {
    put(file('release.md'), command('Release.'));
    expect(await waiting(await chatIn(null))).toBeNull();
    for (const locked of ['incognito', 'job']) expect(await waiting(await chatIn(project, locked)), locked).toBeNull();
  });
});

describe('this machine’s commands', () => {
  const view = async (headers?: Record<string, string>): Promise<CommandLibraryView> => (await send<CommandLibraryView>('GET', '/commands', undefined, headers)).json;
  const body = (instructions: string, version: string | null) => ({ description: 'Release', argumentHint: '[version]', instructions, version });

  it('adds, changes and deletes one, and tells every window', async () => {
    const events: AppEvent[] = [];
    container.events!.subscribe((e) => void events.push(e));
    expect(await view()).toMatchObject({ commands: [], problems: [], canChange: true, folder: join(data, 'library', 'commands'), replacedFolder: join(data, 'library', 'replaced') });
    expect((await send('PUT', '/commands/release', body('One.', null))).status).toBe(200);
    const [one] = (await view()).commands;
    expect(one).toMatchObject({ name: 'release', description: 'Release', argumentHint: '[version]', instructions: 'One.', claudeToo: false });
    expect((await send('PUT', '/commands/release', body('Two.', one!.version))).status).toBe(200);
    expect(await send('PUT', '/commands/release', body('Three.', one!.version))).toMatchObject({ status: 409, json: { error: expect.stringMatching(/changed on disk/) } });
    const two = (await view()).commands[0]!;
    expect(two.instructions).toBe('Two.');
    expect((await send('DELETE', '/commands/release?version=old')).status).toBe(409);
    const gone = await send('DELETE', `/commands/release?version=${two.version}`);
    expect(gone.status).toBe(200);
    expect(readFileSync(gone.json['to'] as string, 'utf8')).toContain('Two.');
    expect((await view()).commands).toEqual([]);
    expect(events.filter((e) => e.type === 'project-skills-changed')).toHaveLength(3);
  });

  it('refuses a reserved or bad name in words, and says when Claude Code uses it too', async () => {
    expect(await send('PUT', '/commands/clear', body('x', null))).toMatchObject({ status: 400, json: { error: expect.stringMatching(/already means something else/) } });
    expect(await send('PUT', `/commands/${encodeURIComponent('../x')}`, body('x', null))).toMatchObject({ status: 400, json: { error: expect.stringMatching(/not allowed/) } });
    expect((await send('PUT', '/commands/a', { ...body('x', null), version: undefined })).status).toBe(400);
    expect((await send('PUT', '/commands/init', body('x', null))).status).toBe(200);
    expect((await view()).commands).toMatchObject([{ name: 'init', claudeToo: true }]);
  });

  it('lets a plain browser at this machine look only', async () => {
    put(join(data, 'library', 'commands', 'a.md'), command('Old.'));
    expect(await view({})).toMatchObject({ canChange: false, commands: [{ name: 'a' }] });
  });
});

describe('taking an allow back', () => {
  const allowed = async (): Promise<AllowedProject[]> => (await send<{ projects: AllowedProject[] }>('GET', '/allowed')).json.projects;

  it('stops a project’s skills and commands, takes Claude Code’s copies away and asks again', async () => {
    execFileSync('git', ['init', '-q'], { cwd: project });
    put(join(project, '.gitignore'), '.claude/skills/\n');
    put(join(project, '.claude', 'settings.json'), '{}');
    put(join(project, '.agents', 'skills', 'b', 'SKILL.md'), text('b'));
    put(join(project, '.agents', 'commands', 'c.md'), command('C.'));
    const chat = await chatIn(project);
    const waits = async (kind: string): Promise<{ hash: string } | null> => (await send<{ waiting: { hash: string } | null }>('GET', `/project-${kind}?chatId=${chat}`)).json.waiting;
    for (const kind of ['skills', 'commands']) expect((await send('POST', `/project-${kind}/allow`, { chatId: chat, hash: (await waits(kind))!.hash })).status).toBe(204);
    const copy = join(project, '.claude', 'skills', 'b', 'SKILL.md');
    expect(existsSync(copy)).toBe(true);
    expect(await allowed()).toEqual([
      { folder: join(project, '.agents', 'skills'), project, kind: 'skills', state: 'there' },
      { folder: join(project, '.agents', 'commands'), project, kind: 'commands', state: 'there' },
    ]);
    const events: AppEvent[] = [];
    container.events!.subscribe((e) => void events.push(e));

    expect((await send('POST', '/allowed/take-back', { folder: join(project, '.agents', 'skills') })).json).toMatchObject({ projects: [{ kind: 'commands' }] });
    expect(existsSync(copy)).toBe(false);
    expect((await container.skills!.library.list(project)).skills).toEqual([]);
    expect(await waits('skills')).not.toBeNull();
    expect(await waits('commands')).toBeNull();
    expect((await send('POST', '/allowed/take-back', { folder: join(project, '.agents', 'commands') })).json).toEqual({ projects: [] });
    expect((await container.commands!.list(project)).commands).toEqual([]);
    expect(await waits('commands')).not.toBeNull();
    expect(events.filter((e) => e.type === 'project-skills-changed')).toHaveLength(2);
    // Done already, in another window.
    expect((await send('POST', '/allowed/take-back', { folder: join(project, '.agents', 'commands') })).status).toBe(200);
  });

  it('lists a project that is gone, or on another computer, and takes it off', async () => {
    const gone = join(tmp, 'Gone', '.agents', 'skills');
    container.skills!.trust.allow(gone, 'h');
    // Only its text is judged: nothing there is looked at.
    const far = '\\\\otherbench-no-such-host.invalid\\share\\App\\.agents\\commands';
    if (process.platform === 'win32') container.skills!.trust.allow(far, 'h');
    const started = Date.now();
    expect((await allowed()).map(({ project: root, kind, state }) => [root, kind, state])).toEqual([[join(tmp, 'Gone'), 'skills', 'gone'], ...(process.platform === 'win32' ? [['\\\\otherbench-no-such-host.invalid\\share\\App', 'commands', 'elsewhere']] : [])]);
    expect(Date.now() - started).toBeLessThan(1000);
    for (const { folder } of await allowed()) await send('POST', '/allowed/take-back', { folder });
    expect(await allowed()).toEqual([]);
  });
});
