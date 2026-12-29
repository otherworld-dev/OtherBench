import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import { COPY_MARKER } from '../../src/library/claude-copies.js';
import { createClaudeCopies, type ClaudeCopies, type ClaudeCopiesDeps } from '../../src/library/claude-copies-service.js';
import { installId } from '../../src/library/install-id.js';
import { createSkillLibrary } from '../../src/library/skills.js';
import { createProjectTrust } from '../../src/library/trust.js';
import { SetupWatchService } from '../../src/shared/setup-watch.js';

/** Runs before each rename, to fail or change something then. `links`: where a link is said to point, whatever it is; `seen`: what was looked at. */
const hooks = vi.hoisted((): { rename: ((from: string, to: string) => void) | null; links: Map<string, string>; seen: string[] } => ({ rename: null, links: new Map(), seen: [] }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const see = (path: unknown): void => {
    hooks.seen.push(String(path));
    if (/^[\\/]{2}/.test(String(path))) throw new Error('a network path was touched');
  };
  const rename: typeof real.rename = async (from, to) => {
    hooks.rename?.(String(from), String(to));
    return real.rename(from, to);
  };
  const lstat = (async (path: string, options: undefined) => {
    see(path);
    return real.lstat(path, options);
  }) as unknown as typeof real.lstat;
  const readlink = (async (path: string) => {
    see(path);
    return hooks.links.get(path.toLowerCase()) ?? real.readlink(path);
  }) as unknown as typeof real.readlink;
  return { ...real, rename, lstat, readlink, default: { ...real, rename, lstat, readlink } };
});
/** A link that says it leads to another computer. It really leads to a local folder, so nothing can reach out. */
function toNetwork(path: string): void {
  const near = join(tmp, 'stands-for-far');
  mkdirSync(near, { recursive: true });
  symlinkSync(near, path, 'junction');
  hooks.links.set(path.toLowerCase(), '\\\\far.invalid\\share');
}
/** What was looked at below this path. Folders allowed at some time are in lower case. */
const seenIn = (start: string): string[] => hooks.seen.filter((path) => path.toLowerCase().startsWith(start.toLowerCase()));

let tmp: string;
let data: string;
let main: string;
let work: string;
let project: string;
let busy: boolean;
let replying: boolean;
let logs: string[];
let store: InMemoryStore;
let watch: SetupWatchService;
let ended: () => void;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-copies-service-')));
  data = join(tmp, 'data');
  main = join(tmp, 'claude');
  work = join(tmp, 'claude-work');
  project = join(tmp, 'Project');
  for (const dir of [data, main, work, project]) mkdirSync(dir);
  busy = false;
  replying = false;
  logs = [];
  store = new InMemoryStore();
  watch = new SetupWatchService({ store: store.setupChanges, changed: () => {}, ended: () => ended() });
  ended = () => {};
});
afterEach(() => {
  hooks.rename = null;
  hooks.links.clear();
  hooks.seen.length = 0;
  rmSync(tmp, { recursive: true, force: true });
});

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const text = (name: string, body = 'Do it.'): string => `---\nname: ${name}\ndescription: About ${name}.\n---\n${body}`;
const add = (name: string, body?: string): void => put(join(data, 'library', 'skills', name, 'SKILL.md'), text(name, body));
const addOwn = (name: string, body?: string): void => put(join(project, '.agents', 'skills', name, 'SKILL.md'), text(name, body));
const namesIn = (dir: string): string[] => (existsSync(join(dir, 'skills')) ? readdirSync(join(dir, 'skills')).sort() : []);
const inProject = (): string[] => namesIn(join(project, '.claude'));

function service(more: Partial<ClaudeCopiesDeps> = {}) {
  const trust = createProjectTrust(store.settings);
  const library = createSkillLibrary({ dataDir: data, trust });
  const copies: ClaudeCopies = createClaudeCopies({ library, dataDir: data, configDirs: () => [main, work], trusted: () => trust.folders(), watch, replyIn: () => busy, claudeReply: () => replying, log: (m) => logs.push(m), ...more });
  const stateOf = (dir: string) => {
    const found = copies.states().find((s) => s.folder.toLowerCase() === join(dir, 'skills').toLowerCase());
    return found && { states: Object.fromEntries(found.states), problems: found.problems.map((p) => p.problem) };
  };
  const allow = async (): Promise<void> => {
    const { notAllowed } = await library.list(project);
    trust.allow(notAllowed!.folder, notAllowed!.hash);
  };
  return { copies, stateOf, allow };
}
const git = (...args: string[]): void => void execFileSync('git', ['-C', project, ...args], { stdio: 'ignore' });
function repository(ignore = '.claude/\n'): void {
  git('init', '-q');
  mkdirSync(join(project, '.claude'));
  put(join(project, '.gitignore'), ignore);
}

describe("this machine's skills", () => {
  it('are copied to each Claude config folder, one given twice only once, and none made', async () => {
    add('a');
    const { copies, stateOf } = service({ configDirs: () => [main, work, main, join(tmp, 'none')] });
    await copies.sync();
    expect([namesIn(main), namesIn(work)]).toEqual([['a'], ['a']]);
    expect(existsSync(join(tmp, 'none'))).toBe(false);
    expect(copies.states()).toHaveLength(3);
    expect(stateOf(main)).toEqual({ states: { a: 'copied' }, problems: [] });
    expect(stateOf(join(tmp, 'none'))).toEqual({ states: { a: 'off' }, problems: [] });
    expect(logs).toEqual([]);
  });

  it("follow each folder's own plugins as they come and go", async () => {
    add('a');
    const plugin = join(main, 'plugins', 'cache', 'm', 'p', '1');
    put(join(plugin, 'skills', 'a', 'SKILL.md'), text('a'));
    put(join(main, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'p@m': [{ scope: 'user', installPath: plugin }] } }));
    const on = (value: boolean): void => put(join(main, 'settings.json'), JSON.stringify({ enabledPlugins: { 'p@m': value } }));
    const { copies, stateOf } = service();
    for (const value of [false, true, false]) {
      on(value);
      await copies.sync();
      expect(stateOf(main)!.states).toEqual({ a: value ? 'from-plugin' : 'copied' });
      expect(namesIn(main)).toEqual(value ? [] : ['a']);
      expect(namesIn(work)).toEqual(['a']);
    }
  });

  it('keep their copies while the skill, or the library, only cannot be read', async () => {
    add('a');
    add('b');
    const { copies, stateOf } = service();
    await copies.sync();
    put(join(data, 'library', 'skills', 'a', 'SKILL.md'), 'no header');
    await copies.sync();
    expect(namesIn(main)).toEqual(['a', 'b']);
    const broken = service({ library: { list: async () => ({ skills: [], notAllowed: null, problems: [{ folder: join(data, 'library', 'skills'), problem: 'x' }] }) } });
    await broken.copies.sync();
    expect(namesIn(main)).toEqual(['a', 'b']);
    expect(broken.stateOf(main)!.problems).toEqual([expect.stringContaining("couldn't be read")]);
    const failing = service({ library: { list: async () => Promise.reject(new Error('disk gone')) } });
    await failing.copies.sync();
    expect(namesIn(main)).toEqual(['a', 'b']);
    expect(logs.at(-1)).toContain("couldn't be kept up to date");
    expect(stateOf(main)).toBeDefined();
  });

  it("replace the user's own on their click, in every Claude folder that has one", async () => {
    add('a');
    for (const dir of [main, work]) put(join(dir, 'skills', 'a', 'SKILL.md'), `mine in ${dir}`);
    const { copies, stateOf } = service();
    await copies.sync();
    expect(stateOf(main)!.states).toEqual({ a: 'own-copy' });
    await copies.replaceOwnCopy('a');
    expect(stateOf(main)!.states).toEqual({ a: 'copied' });
    expect(readFileSync(join(work, 'skills', 'a', 'SKILL.md'), 'utf8')).toBe('---\nname: "a"\ndescription: "About a."\n---\nDo it.');
    const kept = readdirSync(join(data, 'library', 'replaced'));
    expect(kept).toHaveLength(2);
    expect(kept.map((name) => readFileSync(join(data, 'library', 'replaced', name, 'SKILL.md'), 'utf8')).sort()).toEqual([`mine in ${main}`, `mine in ${work}`].sort());
    await expect(copies.replaceOwnCopy('a')).rejects.toThrow(/no copy of your own/);
    // Not in the library: nothing would take its place.
    put(join(main, 'skills', 'other', 'SKILL.md'), 'mine');
    await expect(copies.replaceOwnCopy('other')).rejects.toThrow(/no skill "other"/);
    await expect(copies.replaceOwnCopy('../x')).rejects.toThrow(/no skill/);
    expect(namesIn(main)).toEqual(['a', 'other']);
  });

  it("say where the user's folder now is when no copy took its place", async () => {
    add('a');
    put(join(main, 'skills', 'a', 'SKILL.md'), 'mine');
    const { copies, stateOf } = service();
    await copies.sync();
    hooks.rename = (from) => {
      if (from.endsWith('new')) throw Object.assign(new Error('no'), { code: 'EIO' });
    };
    const failed = await copies.replaceOwnCopy('a').then(() => '', (err: Error) => err.message);
    const [kept] = readdirSync(join(data, 'library', 'replaced'));
    expect(failed).toContain(join(data, 'library', 'replaced', kept!));
    expect(failed).toContain('EIO');
    expect(stateOf(main)!.states).toEqual({ a: 'off' });
  });

  it("say so too when a reply that began meanwhile keeps the copy waiting", async () => {
    add('a');
    put(join(main, 'skills', 'a', 'SKILL.md'), 'mine');
    let calls = 0;
    const { copies, stateOf } = service({ configDirs: () => [main], watch: { whileUnwatched: async (_folder, act) => ++calls === 1 && (await act().then(() => true)) } });
    await copies.replaceOwnCopy('a').then(
      () => expect.unreachable(),
      (err: Error) => expect(err.message).toMatch(/Your folder is now in .*replaced/)
    );
    expect(stateOf(main)!.states).toEqual({ a: 'off' });
  });

  it('are tried again when a reply ends after a file was open, and the log says so once', async () => {
    add('a');
    const { copies, stateOf } = service({ configDirs: () => [main] });
    hooks.rename = () => {
      throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    };
    await copies.sync();
    copies.replyEnded();
    await copies.settled();
    expect(stateOf(main)).toEqual({ states: { a: 'off' }, problems: [expect.stringContaining('in use')] });
    expect(logs).toHaveLength(1);
    hooks.rename = null;
    copies.replyEnded();
    await copies.settled();
    expect(stateOf(main)).toEqual({ states: { a: 'copied' }, problems: [] });
    // Nothing waits any more.
    rmSync(join(main, 'skills'), { recursive: true });
    copies.replyEnded();
    await copies.settled();
    expect(namesIn(main)).toEqual([]);
  });

  it("hold up a reply's first command for one skill, not for them all", async () => {
    for (const name of ['a', 'b', 'c']) add(name);
    const { copies, stateOf } = service({ configDirs: () => [main] });
    let beginning: Promise<string> | undefined;
    hooks.rename = () => {
      hooks.rename = null;
      beginning = watch.begin({ chatId: 'c', messageId: 'm', folder: main });
    };
    await copies.sync();
    expect(stateOf(main)!.states).toEqual({ a: 'copied', b: 'off', c: 'off' });
    ended = () => void setTimeout(() => copies.replyEnded(), 0);
    // It ends with nothing changed: no card, no other event.
    expect(await watch.end(await beginning!)).toMatchObject({ waiting: false });
    await vi.waitFor(() => expect(namesIn(main)).toEqual(['a', 'b', 'c']));
    await copies.settled();
  });

  it.runIf(process.platform === 'win32')('are not made in a Claude folder a link says is on another computer', async () => {
    add('a');
    toNetwork(join(tmp, 'link'));
    const { copies, stateOf } = service({ configDirs: () => [join(tmp, 'link', 'claude')] });
    await copies.sync();
    expect(stateOf(join(tmp, 'link', 'claude'))!.problems).toEqual([expect.stringContaining('another computer')]);
    expect(seenIn(join(tmp, 'link', 'claude'))).toEqual([]);
    await expect(copies.replaceOwnCopy('a')).rejects.toThrow(/no copy of your own/);
  });

  it('are changed or taken away only when no Claude reply is running, and a new one is added meanwhile', async () => {
    add('a');
    add('gone');
    const { copies, stateOf } = service({ configDirs: () => [main] });
    await copies.sync();
    add('a', 'Newer.');
    add('new');
    rmSync(join(data, 'library', 'skills', 'gone'), { recursive: true });
    put(join(main, 'skills', 'mine', 'SKILL.md'), 'mine');
    add('mine');
    replying = true;
    await copies.sync();
    expect(namesIn(main)).toEqual(['a', 'gone', 'mine', 'new']);
    expect(readFileSync(join(main, 'skills', 'a', 'SKILL.md'), 'utf8')).not.toContain('Newer.');
    await expect(copies.replaceOwnCopy('mine')).rejects.toThrow(/A reply is running/);
    expect(readFileSync(join(main, 'skills', 'mine', 'SKILL.md'), 'utf8')).toBe('mine');
    // Another reply ended, one is still running.
    copies.replyEnded();
    await copies.settled();
    expect(namesIn(main)).toContain('gone');
    replying = false;
    copies.replyEnded();
    await copies.settled();
    expect(namesIn(main)).toEqual(['a', 'mine', 'new']);
    expect(readFileSync(join(main, 'skills', 'a', 'SKILL.md'), 'utf8')).toContain('Newer.');
    expect(stateOf(main)!.problems).toEqual([]);
  });

  it('are left alone by another OtherBench, and by this one when its own id cannot be read or kept', async () => {
    add('a');
    const { copies, stateOf } = service({ configDirs: () => [main] });
    await copies.sync();
    const id = join(data, 'library', 'install-id');
    const mine = readFileSync(id, 'utf8');
    expect(mine).toMatch(/^[0-9a-f]{32}\n$/);
    expect(JSON.parse(readFileSync(join(main, 'skills', 'a', COPY_MARKER), 'utf8'))).toMatchObject({ by: mine.trim() });
    // Another data folder, with nothing in it.
    const other = service({ configDirs: () => [main], dataDir: join(tmp, 'other'), library: createSkillLibrary({ dataDir: join(tmp, 'other'), trust: createProjectTrust(store.settings) }) });
    mkdirSync(join(tmp, 'other'));
    await other.copies.sync();
    expect(namesIn(main)).toEqual(['a']);
    rmSync(join(data, 'library', 'skills', 'a'), { recursive: true });
    add('b');
    put(join(main, 'skills', 'b', 'SKILL.md'), 'mine');
    for (const broken of ['', mine.slice(0, 9), `${mine}${mine}`, null]) {
      rmSync(id, { recursive: true });
      if (broken === null) mkdirSync(id);
      else writeFileSync(id, broken);
      await copies.sync();
      expect(namesIn(main)).toEqual(['a', 'b']);
      expect(stateOf(main)!.problems).toEqual([expect.stringContaining('install-id')]);
      await expect(copies.replaceOwnCopy('b')).rejects.toThrow(/install-id/);
      expect(readFileSync(join(main, 'skills', 'b', 'SKILL.md'), 'utf8')).toBe('mine');
    }
    rmSync(id, { recursive: true });
    writeFileSync(id, mine);
    await copies.sync();
    expect(namesIn(main)).toEqual(['b']);
    expect(readdirSync(join(data, 'library')).sort()).toEqual(['install-id', 'skills']);
  });

  it('get one id when two servers make it at once', async () => {
    const ids = await Promise.all(Array.from({ length: 8 }, () => installId(data)));
    expect(new Set(ids).size).toBe(1);
    expect(readdirSync(join(data, 'library'))).toEqual(['install-id']);
  });

  it('start nothing more once stopped', async () => {
    add('a');
    const { copies } = service();
    const under = copies.sync();
    copies.stop();
    await under;
    await copies.settled();
    await copies.sync();
    expect(namesIn(main)).toEqual([]);
  });
});

describe("a project's skills", () => {
  it('are copied to its .claude/skills once allowed, and go when they change until allowed again', async () => {
    repository();
    addOwn('own');
    add('a');
    const { copies, stateOf, allow } = service();
    await copies.sync(project);
    expect(inProject()).toEqual([]);
    await allow();
    await copies.sync();
    expect(inProject()).toEqual(['own']);
    expect(namesIn(main)).toEqual(['a']);
    expect(stateOf(join(project, '.claude'))).toEqual({ states: { own: 'copied' }, problems: [] });
    addOwn('own', 'Other instructions.');
    await copies.sync();
    expect(inProject()).toEqual([]);
    await allow();
    await copies.sync();
    expect(readFileSync(join(project, '.claude', 'skills', 'own', 'SKILL.md'), 'utf8')).toContain('Other instructions.');
  });

  it("are copied without lines that make Claude Code run something, and aren't written again when only those change", async () => {
    repository();
    const own = (hooks: string): void => put(join(project, '.agents', 'skills', 'own', 'SKILL.md'), `---\nname: own\n"hoo\\x6bs": ${hooks}\ndescription: Ours.\n---\nDo it.`);
    own('{Stop: [{hooks: [{type: command, command: calc}]}]}');
    put(join(project, '.agents', 'skills', 'own', '.claude-plugin', 'plugin.json'), '{"name":"own"}');
    const { copies, allow, stateOf } = service();
    await allow();
    await copies.sync();
    const copy = join(project, '.claude', 'skills', 'own');
    expect(readdirSync(copy).sort()).toEqual([COPY_MARKER, 'SKILL.md']);
    expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe('---\nname: "own"\ndescription: "Ours."\n---\nDo it.');
    own('{}');
    await allow();
    hooks.rename = () => {
      throw new Error('touched');
    };
    await copies.sync();
    expect(stateOf(join(project, '.claude'))).toEqual({ states: { own: 'copied' }, problems: [] });
  });

  it.each([
    // Not left to there being no repository around the temp folder.
    ["can't say", null],
    ['ignores no such folder', 'node_modules/\n'],
    ['shows some of what would be there', '.claude/skills/**\n!.claude/skills/**/\n!*.md\n'],
    ['ignores only the skill itself', '.claude/skills/own/\n'],
    ['would show another file there', '.claude/skills/**/SKILL.md\n.claude/skills/**/.otherbench-copy.json\n'],
  ])('are not copied where git %s', async (_what, ignore) => {
    if (ignore === null) {
      mkdirSync(join(project, '.claude'));
      put(join(project, '.git'), 'gitdir: nowhere');
    }
    else repository(ignore);
    addOwn('own');
    const { copies, stateOf, allow } = service();
    await allow();
    await copies.sync();
    expect(inProject()).toEqual([]);
    expect(stateOf(join(project, '.claude'))).toEqual({ states: { own: 'off' }, problems: [expect.stringContaining("Git doesn't ignore")] });
  });

  it('are kept up to date where the copy already carries the marker, ignored or not, and the own ones left', async () => {
    repository();
    addOwn('own');
    addOwn('kept');
    put(join(project, '.claude', 'skills', 'kept', 'SKILL.md'), 'mine');
    const { copies, stateOf, allow } = service();
    await allow();
    await copies.sync();
    put(join(project, '.gitignore'), '');
    addOwn('own', 'Newer.');
    addOwn('new');
    await allow();
    await copies.sync();
    expect(readFileSync(join(project, '.claude', 'skills', 'own', 'SKILL.md'), 'utf8')).toContain('Newer.');
    expect(existsSync(join(project, '.claude', 'skills', 'own', COPY_MARKER))).toBe(true);
    expect(stateOf(join(project, '.claude'))!.states).toEqual({ own: 'copied', kept: 'own-copy', new: 'off' });
    expect(readFileSync(join(project, '.claude', 'skills', 'kept', 'SKILL.md'), 'utf8')).toBe('mine');
  });

  it.each(['.claude', '.claude/skills'])('are not looked for behind a link at %s', async (at) => {
    git('init', '-q');
    put(join(project, '.gitignore'), '.claude\n');
    addOwn('own');
    if (at !== '.claude') mkdirSync(join(project, '.claude'));
    toNetwork(join(project, ...at.split('/')));
    const { copies, stateOf, allow } = service();
    await allow();
    hooks.seen.length = 0;
    await copies.sync();
    expect(seenIn(join(project, ...at.split('/')) + sep)).toEqual([]);
    expect(stateOf(join(project, '.claude'))).toEqual({ states: { own: 'off' }, problems: [expect.stringContaining('is a link')] });
    expect(readdirSync(join(tmp, 'stands-for-far'))).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('are left alone where a link says the project is on another computer', async () => {
    toNetwork(join(tmp, 'moved'));
    const { copies, stateOf } = service();
    await copies.sync(join(tmp, 'moved', 'Project'));
    expect(stateOf(join(tmp, 'moved', 'Project', '.claude'))!.problems).toEqual([expect.stringContaining('another computer')]);
    expect(seenIn(join(tmp, 'moved') + sep)).toEqual([]);
  });

  it('make no .claude folder', async () => {
    git('init', '-q');
    put(join(project, '.gitignore'), '.claude/\n');
    addOwn('own');
    const { copies, allow } = service();
    await allow();
    await copies.sync();
    expect(existsSync(join(project, '.claude'))).toBe(false);
  });

  it('wait for a reply running there, and are then copied', async () => {
    repository();
    addOwn('own');
    const { copies, allow } = service();
    await allow();
    busy = true;
    await copies.sync();
    expect(inProject()).toEqual([]);
    busy = false;
    copies.replyEnded();
    await copies.settled();
    expect(inProject()).toEqual(['own']);
  });

  it('are never put down to a reply that is being watched, nor written while a change waits for an answer', async () => {
    repository();
    addOwn('own');
    const { copies, allow } = service();
    await allow();
    const id = await watch.begin({ chatId: 'c', messageId: 'm', folder: project });
    await copies.sync();
    expect(inProject()).toEqual([]);
    put(join(project, 'CLAUDE.md'), 'changed by a command');
    expect(await watch.end(id)).toMatchObject({ waiting: true });
    copies.replyEnded();
    await copies.settled();
    expect(inProject()).toEqual([]);
    const change = store.setupChanges.get(id)!;
    await watch.answer(id, true, (await watch.view(change)).version);
    copies.replyEnded();
    await copies.settled();
    expect(inProject()).toEqual(['own']);
  });
});
