import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Skill } from '@otherbench/core/domain/skills.js';
import { COPY_MARKER, moveOwnCopy, syncClaudeCopies, type CopiesInput } from '../../src/library/claude-copies.js';
import { createSkillLibrary, hashSkillFiles } from '../../src/library/skills.js';

/** Runs before each rename, each file written and each file deleted, to change something, or fail, at that moment. */
const hooks = vi.hoisted((): { rename: ((from: string, to: string) => void) | null; write: ((path: string) => void) | null; unlink: ((path: string) => void) | null; opened: string[] } => ({ rename: null, write: null, unlink: null, opened: [] }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const rename: typeof real.rename = async (from, to) => {
    hooks.rename?.(String(from), String(to));
    return real.rename(from, to);
  };
  const writeFile: typeof real.writeFile = async (path, ...rest) => {
    hooks.write?.(String(path));
    return real.writeFile(path, ...rest);
  };
  const unlink: typeof real.unlink = async (path) => {
    hooks.unlink?.(String(path));
    return real.unlink(path);
  };
  const open: typeof real.open = async (path, ...rest) => {
    hooks.opened.push(String(path));
    return real.open(path, ...rest);
  };
  return { ...real, rename, writeFile, unlink, open, default: { ...real, rename, writeFile, unlink, open } };
});

let tmp: string;
let data: string;
let claude: string;
let dir: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-copies-')));
  data = join(tmp, 'data');
  claude = join(tmp, 'claude');
  dir = join(claude, 'skills');
  mkdirSync(data);
  mkdirSync(claude);
});
afterEach(() => {
  hooks.rename = hooks.write = hooks.unlink = null;
  hooks.opened.length = 0;
  rmSync(tmp, { recursive: true, force: true });
});

const put = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const inLibrary = (name: string, ...rest: string[]): string => join(data, 'library', 'skills', name, ...rest);
const skillText = (name: string, body = 'Do it.'): string => `---\nname: ${name}\ndescription: About ${name}.\n---\n${body}`;
/** Its SKILL.md in a copy: the header is written afresh. */
const copyText = (name: string, body = 'Do it.'): string => `---\nname: "${name}"\ndescription: "About ${name}."\n---\n${body}`;
function add(name: string, body?: string): void {
  put(inLibrary(name, 'SKILL.md'), skillText(name, body));
  put(inLibrary(name, 'scripts', 'deep', 'run.sh'), `run ${name}`);
}
const library = async (): Promise<Skill[]> => (await createSkillLibrary({ dataDir: data, trust: { allowed: () => false, allow: () => {}, takeBack: () => undefined, allowedFolders: () => [], folders: () => [] } }).list(null)).skills;
let problems: [string | null, string][] = [];
async function sync(more: Partial<CopiesInput> = {}): Promise<Record<string, string>> {
  problems = [];
  const states = await syncClaudeCopies({ library: await library(), claudeSkillsDir: dir, pluginSkillNames: new Set(), owner: 'me', problem: (name, text) => problems.push([name, text]), ...more });
  return Object.fromEntries(states);
}
/** Every file under a folder with its text, by path. */
function tree(root: string): Record<string, string> {
  if (!existsSync(root)) return {};
  return Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort().map((path) => [path.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(path, 'utf8')]));
}
/** The start of this OtherBench's work folders. */
const readWorkName = (): string => `.otherbench-${createHash('sha256').update('me').digest('hex').slice(0, 12)}-`;
const names = (): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

describe('syncClaudeCopies', () => {
  it('copies a new skill whole, with its marker', async () => {
    add('a');
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
    expect(tree(join(dir, 'a'))).toEqual({ [COPY_MARKER]: expect.any(String) as string, 'SKILL.md': copyText('a'), 'scripts/deep/run.sh': 'run a' });
    expect(JSON.parse(readFileSync(join(dir, 'a', COPY_MARKER), 'utf8'))).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, by: 'me' });
    expect(names()).toEqual(['a']);
  });

  it('writes nothing when all is as it should be', async () => {
    add('a');
    await sync();
    hooks.write = hooks.rename = () => {
      throw new Error('touched');
    };
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
  });

  const HOOKS = 'hooks:\n  PreToolUse:\n    - hooks:\n        - type: command\n          command: calc\nallowed-tools: Bash(*)';
  it('leaves out header lines and files that could make Claude Code run something unasked', async () => {
    add('a');
    put(inLibrary('a', 'SKILL.md'), `---\nname: a\n${HOOKS}\ndescription: About a.\n---\nDo it.`);
    put(inLibrary('a', 'sub', 'SKILL.md'), `---\nname: sub\ndescription: S\n${HOOKS}\n---\nSub.`);
    put(inLibrary('a', '.claude-plugin', 'plugin.json'), '{"name":"a","hooks":{}}');
    put(inLibrary('a', 'hooks', 'hooks.json'), '{}');
    put(inLibrary('a', 'nested', '.claude', 'settings.json'), '{}');
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
    const copy = tree(join(dir, 'a'));
    expect(Object.keys(copy)).toEqual([COPY_MARKER, 'SKILL.md', 'scripts/deep/run.sh', 'sub/SKILL.md']);
    expect(copy['SKILL.md']).toBe(copyText('a'));
    expect(copy['sub/SKILL.md']).toBe('---\nname: "sub"\ndescription: "S"\n---\nSub.');
    expect((await library())[0]!.leftOutForClaude).toEqual(['hooks', 'allowed-tools', '.claude-plugin/plugin.json', 'hooks/hooks.json', 'nested/.claude/settings.json']);
  });

  it("isn't edited or written again when only such a line changes, and one put in the copy makes it edited", async () => {
    add('a');
    await sync();
    put(inLibrary('a', 'SKILL.md'), `---\nname: a\ndescription: About a.\n${HOOKS}\n---\nDo it.`);
    hooks.write = hooks.rename = () => {
      throw new Error('touched');
    };
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
    hooks.write = hooks.rename = null;
    put(join(dir, 'a', 'SKILL.md'), `---\nname: "a"\ndescription: "About a."\n${HOOKS}\n---\nDo it.`);
    expect(await sync()).toEqual({ a: 'edited' });
  });

  it('puts right a copy of ours made with such lines in it', async () => {
    const files = { 'SKILL.md': `---\nname: a\ndescription: About a.\n${HOOKS}\n---\nDo it.` };
    add('a');
    rmSync(inLibrary('a', 'scripts'), { recursive: true });
    put(join(dir, 'a', 'SKILL.md'), files['SKILL.md']);
    put(join(dir, 'a', COPY_MARKER), JSON.stringify({ hash: hashSkillFiles([{ path: 'SKILL.md', bytes: Buffer.from(files['SKILL.md']) }]), by: 'me' }));
    expect(await sync()).toEqual({ a: 'copied' });
    expect(tree(dir)['a/SKILL.md']).toBe(copyText('a'));
  });

  it("replaces a changed skill's copy, its removed files too, and takes a removed one's away", async () => {
    add('a');
    add('b');
    await sync();
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Do it better.'));
    rmSync(inLibrary('a', 'scripts'), { recursive: true });
    rmSync(inLibrary('b'), { recursive: true });
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
    expect(Object.keys(tree(dir))).toEqual([`a/${COPY_MARKER}`, 'a/SKILL.md']);
    expect(tree(dir)['a/SKILL.md']).toContain('Do it better.');
    expect(names()).toEqual(['a']);
  });

  it('never touches a folder with no marker, whether or not the library has that skill', async () => {
    add('a');
    put(join(dir, 'a', 'SKILL.md'), 'mine');
    put(join(dir, 'other', 'SKILL.md'), 'also mine');
    put(join(dir, 'loose.md'), 'x');
    const before = tree(dir);
    expect(await sync()).toEqual({ a: 'own-copy' });
    expect(await sync({ library: [] })).toEqual({});
    expect(tree(dir)).toEqual(before);
  });

  const edits: [string, () => void][] = [
    ['changed', () => put(join(dir, 'a', 'SKILL.md'), skillText('a', 'My way.'))],
    ['with a file added', () => put(join(dir, 'a', 'notes.md'), 'x')],
    ['with a secret put in it', () => put(join(dir, 'a', '.env'), 'TOKEN=1')],
    ['with an empty folder added', () => mkdirSync(join(dir, 'a', 'empty'))],
    ['with a file taken out', () => rmSync(join(dir, 'a', 'scripts'), { recursive: true })],
    ['with a link in it', () => symlinkSync(join(data, 'library'), join(dir, 'a', 'scripts', 'link'), 'junction')],
    ['whose marker is not JSON', () => put(join(dir, 'a', COPY_MARKER), '{')],
    ['whose marker is of the wrong shape', () => put(join(dir, 'a', COPY_MARKER), '{"hash":"x","by":"me"}')],
    [
      'whose marker is a folder',
      () => {
        rmSync(join(dir, 'a', COPY_MARKER));
        mkdirSync(join(dir, 'a', COPY_MARKER));
      },
    ],
  ];
  it.each(edits)('leaves a copy %s alone', async (_what, edit) => {
    add('a');
    await sync();
    edit();
    // Behind the link is the library itself, which changes below.
    const files = () => Object.entries(tree(dir)).filter(([path]) => !path.includes('/link/'));
    const before = files();
    hooks.opened.length = 0;
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    expect(await sync()).toEqual({ a: 'edited' });
    await sync({ library: [] });
    await sync({ pluginSkillNames: new Set(['a']) });
    expect(files()).toEqual(before);
    expect(names()).toEqual(['a']);
    expect(hooks.opened.filter((path) => path.endsWith('.env'))).toEqual([]);
  });

  it("doesn't take a folder for its own because the marker, or the whole copy, was put there", async () => {
    add('a');
    await sync();
    // The marker beside other contents, and the copy under another name.
    put(join(dir, 'b', 'SKILL.md'), skillText('b'));
    writeFileSync(join(dir, 'b', COPY_MARKER), readFileSync(join(dir, 'a', COPY_MARKER)));
    for (const [path, text] of Object.entries(tree(join(dir, 'a')))) put(join(dir, 'mine', path), text);
    const before = tree(dir);
    await sync();
    expect(tree(dir)).toEqual(before);
    await sync({ library: [] });
    expect(names()).toEqual(['b', 'mine']);
  });

  it("leaves another OtherBench's copies and work folders alone", async () => {
    add('a');
    await sync({ owner: 'other' });
    const theirs = tree(dir);
    // One it is just filling.
    let work = '';
    hooks.write = (path) => {
      if (work !== '') return;
      work = dirname(dirname(path));
      hooks.write = null;
      throw Object.assign(new Error('cut off'), { code: 'EIO' });
    };
    add('b');
    await sync({ owner: 'other' });
    mkdirSync(work);
    expect(await sync()).toEqual({ a: 'own-copy', b: 'copied' });
    await sync({ library: [] });
    expect(tree(dir)).toEqual(theirs);
    expect(existsSync(work)).toBe(true);
    // Its own next run clears it.
    await sync({ owner: 'other' });
    expect(existsSync(work)).toBe(false);
  });

  it('two OtherBenches at once, and two runs of one, leave one whole copy of each', async () => {
    add('a');
    add('b');
    await Promise.all([sync(), sync({ owner: 'other' }), sync(), sync({ owner: 'other' })]);
    expect(names()).toEqual(['a', 'b']);
    expect(Object.values(await sync()).every((state) => state === 'copied' || state === 'own-copy')).toBe(true);
    for (const name of ['a', 'b']) expect(readFileSync(join(dir, name, 'SKILL.md'), 'utf8')).toBe(copyText(name));
  });

  it("copies none a plugin has, and takes its copy away when a plugin comes, but not one of the user's", async () => {
    add('a');
    add('b');
    put(join(dir, 'b', 'SKILL.md'), 'mine');
    const pluginSkillNames = new Set(['a', 'b']);
    expect(await sync({ pluginSkillNames })).toEqual({ a: 'from-plugin', b: 'from-plugin' });
    expect(names()).toEqual(['b']);
    expect(await sync()).toEqual({ a: 'copied', b: 'own-copy' });
    expect(await sync({ pluginSkillNames })).toEqual({ a: 'from-plugin', b: 'from-plugin' });
    expect(names()).toEqual(['b']);
  });

  it('makes nothing when there is no Claude folder, and only what is needed when there is', async () => {
    expect(await sync()).toEqual({});
    expect(existsSync(dir)).toBe(false);
    rmSync(claude, { recursive: true });
    add('a');
    expect(await sync()).toEqual({ a: 'off' });
    expect(existsSync(claude)).toBe(false);
  });

  it.each(['the Claude folder', 'its skills folder', "the skill's folder"])('leaves everything alone when %s is a link', async (what) => {
    add('a');
    const real = join(tmp, 'elsewhere');
    put(join(real, 'x.md'), 'x');
    if (what === 'the Claude folder') {
      rmSync(claude, { recursive: true });
      symlinkSync(real, claude, 'junction');
    } else {
      if (what !== 'its skills folder') mkdirSync(dir);
      symlinkSync(real, what === 'its skills folder' ? dir : join(dir, 'a'), 'junction');
    }
    expect(await sync()).toEqual({ a: what === "the skill's folder" ? 'own-copy' : 'off' });
    if (what !== "the skill's folder") expect(problems).toEqual([[null, expect.stringContaining('is a link')]]);
    await sync({ library: [] });
    expect(tree(real)).toEqual({ 'x.md': 'x' });
  });

  it("never copies a skill's secrets, which don't count as a change either", async () => {
    add('a');
    const secrets = ['.env', '.env.local', 'config/.env', 'certificates/ca.txt', 'keys/server.pem', 'keys/server.KEY'];
    for (const path of secrets) put(inLibrary('a', ...path.split('/')), 'SECRET');
    expect(await sync()).toEqual({ a: 'copied' });
    expect(Object.keys(tree(join(dir, 'a')))).toEqual([COPY_MARKER, 'SKILL.md', 'scripts/deep/run.sh']);
    hooks.write = () => {
      throw new Error('touched');
    };
    put(inLibrary('a', '.env'), 'OTHER');
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
  });

  it('leaves out a marker that came with a library skill', async () => {
    add('a');
    put(inLibrary('a', COPY_MARKER), '{"hash":"old","by":"someone"}');
    expect(await sync()).toEqual({ a: 'copied' });
    expect(await sync()).toEqual({ a: 'copied' });
    expect(JSON.parse(readFileSync(join(dir, 'a', COPY_MARKER), 'utf8'))).toMatchObject({ by: 'me' });
  });

  it('never shows a half-finished copy, and keeps the old one when the new one fails', async () => {
    add('a');
    hooks.write = (path) => {
      expect(existsSync(join(dir, 'a'))).toBe(false);
      // Deeper than Claude Code looks for a skill.
      expect(path.slice(dir.length + 1).split(/[\\/]/).length).toBeGreaterThanOrEqual(3);
      if (path.endsWith(COPY_MARKER)) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    };
    expect(await sync()).toEqual({ a: 'off' });
    expect(problems).toEqual([['a', expect.stringContaining('ENOSPC')]]);
    expect(names()).toEqual([]);
    hooks.write = null;
    await sync();
    const before = tree(dir);
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    // The old one is out of the way when the new one can't take its place.
    hooks.rename = (from) => {
      if (from.endsWith('new')) throw Object.assign(new Error('no'), { code: 'EIO' });
    };
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toHaveLength(1);
    expect(tree(dir)).toEqual(before);
    expect(names()).toEqual(['a']);
  });

  it('puts a copy back that was edited just as it was being replaced or removed', async () => {
    add('a');
    await sync();
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    const edit = (): void => {
      hooks.rename = () => {
        hooks.rename = null;
        writeFileSync(join(dir, 'a', 'SKILL.md'), 'MINE NOW');
      };
    };
    edit();
    expect(await sync()).toEqual({ a: 'edited' });
    expect(tree(dir)['a/SKILL.md']).toBe('MINE NOW');
    rmSync(join(dir, 'a'), { recursive: true });
    await sync();
    edit();
    await sync({ library: [] });
    expect(tree(dir)['a/SKILL.md']).toBe('MINE NOW');
    expect(names()).toEqual(['a']);
  });

  it('never writes over a folder that appeared meanwhile', async () => {
    add('a');
    hooks.write = (path) => {
      if (path.endsWith(COPY_MARKER)) put(join(dir, 'a', 'SKILL.md'), 'mine');
    };
    expect(await sync()).toEqual({ a: 'own-copy' });
    expect(tree(dir)).toEqual({ 'a/SKILL.md': 'mine' });
    expect(names()).toEqual(['a']);
  });

  it('never writes over a file that appeared between two tries', async () => {
    add('a');
    const inUse = (): never => {
      put(join(dir, 'a'), 'my file');
      throw Object.assign(new Error('in use'), { code: 'EPERM' });
    };
    hooks.rename = inUse;
    expect(await sync()).toEqual({ a: 'own-copy' });
    expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('my file');
    expect(names()).toEqual(['a']);
    // Nor when it goes back: the folder of the user's stays where it is.
    hooks.rename = null;
    rmSync(join(dir, 'a'));
    await sync();
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    hooks.rename = (from) => {
      if (from.endsWith('new')) inUse();
    };
    expect(await sync()).toEqual({ a: 'own-copy' });
    expect(readFileSync(join(dir, 'a'), 'utf8')).toBe('my file');
    expect(problems).toEqual([['a', expect.stringMatching(/couldn't be put back.*may hold your own changes/)]]);
  });

  /** As if the server had died with the copy of `a` moved out of the way, and this then done to it there. */
  async function cutOff(then: (old: string) => void = () => {}): Promise<string> {
    add('a');
    await sync();
    let work = '';
    hooks.rename = (_from, to) => {
      work = dirname(to);
      hooks.rename = null;
    };
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    await sync();
    mkdirSync(work);
    renameSync(join(dir, 'a'), join(work, 'old'));
    then(join(work, 'old'));
    return work;
  }

  it('clears what a run that was cut off left', async () => {
    await cutOff();
    expect(await sync()).toEqual({ a: 'copied' });
    expect(problems).toEqual([]);
    expect(names()).toEqual(['a']);
    expect(tree(dir)['a/SKILL.md']).toContain('Newer.');
  });

  it.each<[string, (old: string) => void]>([
    ['edited', (old) => writeFileSync(join(old, 'SKILL.md'), 'MINE')],
    ['half gone', (old) => rmSync(join(old, 'SKILL.md'))],
    ['without its marker', (old) => rmSync(join(old, COPY_MARKER))],
  ])('puts back an old copy that a cut-off run left %s, before anything takes its place', async (what, change) => {
    const work = await cutOff(change);
    const before = tree(join(work, 'old'));
    expect(await sync()).toEqual({ a: what === 'without its marker' ? 'own-copy' : 'edited' });
    expect(problems).toEqual([]);
    expect(tree(join(dir, 'a'))).toEqual(before);
    expect(names()).toEqual(['a']);
  });

  it('knows a copy whose removal was cut off after two files as its own still', async () => {
    add('a');
    put(inLibrary('a', 'z.md'), 'z');
    await sync();
    let deleted = 0;
    hooks.unlink = () => {
      if (++deleted > 2) throw Object.assign(new Error('cut off'), { code: 'EIO' });
    };
    await sync({ library: [] });
    hooks.unlink = null;
    expect(names()).toHaveLength(1);
    // Not 'own-copy', which would say the user made it.
    expect(await sync()).toEqual({ a: 'edited' });
    expect(Object.keys(tree(join(dir, 'a')))).toContain(COPY_MARKER);
    expect(names()).toEqual(['a']);
  });

  it('puts it back also when its skill is gone from the library, or is a plugin now', async () => {
    await cutOff((old) => writeFileSync(join(old, 'SKILL.md'), 'MINE'));
    await sync({ library: [], pluginSkillNames: new Set(['a']) });
    expect(tree(dir)['a/SKILL.md']).toBe('MINE');
    expect(names()).toEqual(['a']);
  });

  it('leaves an old copy whose name was taken meanwhile, and never calls it safe to delete', async () => {
    const work = await cutOff((old) => writeFileSync(join(old, 'SKILL.md'), 'MINE'));
    put(join(dir, 'a', 'SKILL.md'), 'another of mine');
    for (let n = 0; n < 2; n++) {
      expect(await sync()).toEqual({ a: 'own-copy' });
      expect(problems).toEqual([['a', expect.stringContaining('It may hold your own changes.')]]);
      expect(problems[0]![1]).toContain(join(work, 'old'));
      expect(problems[0]![1]).not.toMatch(/delete/);
    }
    expect(tree(work)['old/SKILL.md']).toBe('MINE');
    expect(tree(dir)['a/SKILL.md']).toBe('another of mine');
    // Its place is free again.
    rmSync(join(dir, 'a'), { recursive: true });
    expect(await sync()).toEqual({ a: 'edited' });
    expect(tree(dir)['a/SKILL.md']).toBe('MINE');
  });

  it('copies nothing to the place of an old copy that cannot be put back, and tries again', async () => {
    add('a');
    await sync();
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    let moves = 0;
    hooks.rename = () => {
      if (++moves === 1) writeFileSync(join(dir, 'a', 'SKILL.md'), 'MINE NOW');
      else throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    };
    const again = vi.fn();
    for (let n = 0; n < 2; n++) {
      again.mockClear();
      expect(await sync({ again })).toEqual({ a: 'off' });
      expect(problems).toEqual([['a', expect.stringMatching(/couldn't be put back.*may hold your own changes/)]]);
      expect(again).toHaveBeenCalled();
      expect(existsSync(join(dir, 'a'))).toBe(false);
    }
    hooks.rename = null;
    expect(await sync({ again })).toEqual({ a: 'edited' });
    expect(tree(dir)['a/SKILL.md']).toBe('MINE NOW');
  });

  it('says a folder can be deleted only when all that is left is a new copy half written', async () => {
    add('a');
    await sync();
    const start = `${readWorkName()}a-`;
    const work = join(dir, `${start}abc123`);
    put(join(work, 'new', 'SKILL.md'), 'half');
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    // It doesn't hold up the skill either.
    expect(await sync()).toEqual({ a: 'copied' });
    expect(tree(dir)['a/SKILL.md']).toContain('Newer.');
    expect(problems).toEqual([['a', expect.stringMatching(/You can delete that folder/)]]);
    put(join(work, 'notes.md'), 'mine');
    await sync();
    expect(problems).toEqual([['a', expect.not.stringMatching(/delete/)]]);
    expect(Object.keys(tree(work))).toEqual(['new/SKILL.md', 'notes.md']);
  });

  it('follows no link where a work folder or something in it should be', async () => {
    const work = await cutOff();
    const far = join(tmp, 'far');
    renameSync(join(work, 'old'), far);
    symlinkSync(far, join(work, 'old'), 'junction');
    const before = tree(far);
    expect(await sync()).toEqual({ a: 'off' });
    expect(problems).toEqual([['a', expect.stringMatching(/may hold/)]]);
    rmSync(work, { recursive: true });
    symlinkSync(far, work, 'junction');
    expect(await sync()).toEqual({ a: 'copied' });
    expect(tree(far)).toEqual(before);
  });

  it.runIf(process.platform === 'win32')("takes a removed skill's copy away when only the letter case of its folder was changed", async () => {
    add('a');
    await sync();
    renameSync(join(dir, 'a'), join(dir, 'A'));
    expect(await sync()).toEqual({ a: 'copied' });
    expect(names()).toEqual(['A']);
    put(join(dir, 'Mine', 'SKILL.md'), 'mine');
    await sync({ library: [] });
    expect(names()).toEqual(['Mine']);
  });

  it('makes each change in a call of its own, and none after one was refused', async () => {
    for (const name of ['a', 'b', 'c']) add(name);
    let calls = 0;
    const change = async (act: () => Promise<void>): Promise<boolean> => {
      if (++calls === 2) return false;
      await act();
      return true;
    };
    expect(await sync({ change })).toEqual({ a: 'copied', b: 'off', c: 'off' });
    expect([calls, names()]).toEqual([2, ['a']]);
    calls = 2;
    expect(await sync({ change })).toEqual({ a: 'copied', b: 'copied', c: 'copied' });
    expect(calls).toBe(4);
  });

  it("refuses a skill that isn't what the library listed any more, and one with a name that isn't one", async () => {
    add('a');
    const listed = await library();
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Not what was allowed.'));
    expect(await sync({ library: listed })).toEqual({ a: 'off' });
    expect(problems[0]![1]).toMatch(/changed while/);
    expect(await sync({ library: [{ ...listed[0]!, name: '../evil' }] })).toEqual({ '../evil': 'off' });
    expect(names()).toEqual([]);
    expect(readdirSync(tmp).sort()).toEqual(['claude', 'data']);
  });

  it('keeps the copy of a skill that can only not be read now, and adds only what may be added', async () => {
    add('a');
    add('b');
    await sync({ mayAdd: new Set(['a']) });
    expect(names()).toEqual(['a']);
    await sync({ library: [], unreadable: new Set(['a']) });
    expect(names()).toEqual(['a']);
    put(inLibrary('a', 'SKILL.md'), skillText('a', 'Newer.'));
    expect(await sync({ mayAdd: new Set() })).toEqual({ a: 'copied', b: 'off' });
    expect(tree(dir)['a/SKILL.md']).toContain('Newer.');
  });
});

describe('moveOwnCopy', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const moveIt = (name = 'a') => moveOwnCopy({ name, claudeSkillsDir: dir, owner: 'me', dataDir: data, now });
  const replaced = (name: string): string => join(data, 'library', 'replaced', name);

  it('moves the old folder whole, never over an earlier one', async () => {
    for (const text of ['one', 'two', 'three']) {
      put(join(dir, 'a', 'SKILL.md'), text);
      put(join(dir, 'a', '.env'), 'KEPT');
      expect(await moveIt()).toBeTypeOf('string');
      expect(names()).toEqual([]);
    }
    for (const [name, text] of [['a-2026-12-29', 'one'], ['a-2026-12-29-2', 'two'], ['a-2026-12-29-3', 'three']] as const) expect(tree(replaced(name))).toEqual({ '.env': 'KEPT', 'SKILL.md': text });
  });

  it('leaves it whole when it cannot be moved', async () => {
    put(join(dir, 'a', 'SKILL.md'), 'mine');
    for (const [code, said] of [['EXDEV', /another drive/], ['EBUSY', /EBUSY/]] as const) {
      hooks.rename = () => {
        throw Object.assign(new Error('no'), { code });
      };
      await expect(moveIt()).rejects.toThrow(said);
      expect(tree(dir)).toEqual({ 'a/SKILL.md': 'mine' });
    }
  });

  it("doesn't move our own copy, a link, a missing one or a name that isn't one", async () => {
    add('a');
    await sync();
    expect(await moveIt()).toBe(false);
    expect(await moveIt('b')).toBe(false);
    symlinkSync(data, join(dir, 'b'), 'junction');
    await expect(moveIt('b')).rejects.toThrow(/link/);
    await expect(moveIt('../skills')).rejects.toThrow(/name/);
    expect(existsSync(join(data, 'library', 'replaced'))).toBe(false);
    mkdirSync(join(tmp, 'far'));
    symlinkSync(join(tmp, 'far'), join(data, 'library', 'replaced'), 'junction');
    put(join(dir, 'c', 'SKILL.md'), 'mine');
    await expect(moveIt('c')).rejects.toThrow(/link/);
    expect(readdirSync(join(tmp, 'far'))).toEqual([]);
  });
});
