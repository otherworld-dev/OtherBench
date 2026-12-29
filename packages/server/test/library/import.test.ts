import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillPick } from '@otherbench/core/types/skill-library.js';
import { createSkillImport, type SkillImport } from '../../src/library/import.js';
import { createSkillLibrary } from '../../src/library/skills.js';

/** Runs before each rename, to change something, or fail, at that moment; and what was looked at on the disk. */
const hooks = vi.hoisted((): { rename: ((from: string, to: string) => void) | null; looked: string[]; closed: string | null } => ({ rename: null, looked: [], closed: null }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const rename: typeof real.rename = async (from, to) => {
    hooks.rename?.(String(from), String(to));
    return real.rename(from, to);
  };
  const looked = <T extends (...args: never[]) => unknown>(act: T): T =>
    ((...args: never[]) => {
      hooks.looked.push(String(args[0]));
      if (/^[\\/]{2}/.test(String(args[0]))) throw new Error('a network path was touched');
      if (hooks.closed !== null && String(args[0]) === hooks.closed) throw Object.assign(new Error('no'), { code: 'EACCES' });
      return act(...args);
    }) as T;
  const all = { ...real, rename, lstat: looked(real.lstat), open: looked(real.open), opendir: looked(real.opendir), readdir: looked(real.readdir), readFile: looked(real.readFile) };
  return { ...all, default: all };
});

let tmp: string;
let data: string;
let from: string;
let values: Map<string, unknown>;
let imports: SkillImport;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-import-')));
  data = join(tmp, 'data');
  from = join(tmp, 'from');
  mkdirSync(data);
  mkdirSync(from);
  values = new Map();
  imports = createSkillImport({ dataDir: data, settings: { getValue: (key) => values.get(key) ?? null, setValue: (key, value) => void values.set(key, value) }, now: () => new Date('2026-12-29T12:00:00Z') });
});
afterEach(() => {
  hooks.rename = null;
  hooks.looked.length = 0;
  hooks.closed = null;
  rmSync(tmp, { recursive: true, force: true });
});

const put = (path: string, content: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const text = (name: string, body = 'Do it.', more = ''): string => `---\nname: ${name}\ndescription: About ${name}.\n${more}---\n${body}`;
const inLibrary = (...rest: string[]): string => join(data, 'library', 'skills', ...rest);
const replaced = (): string[] => (existsSync(join(data, 'library', 'replaced')) ? readdirSync(join(data, 'library', 'replaced')).sort() : []);
/** Every file under a folder with its text, by path. */
function tree(root: string): Record<string, string> {
  if (!existsSync(root)) return {};
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  return Object.fromEntries(files.map((e) => join(e.parentPath, e.name)).sort().map((path) => [path.slice(root.length + 1).replaceAll('\\', '/'), readFileSync(path, 'utf8')]));
}
/** What the page sends for everything in a folder, with the agreement to replace what is there. */
async function picks(folder: string, replace = false): Promise<SkillPick[]> {
  return (await imports.previewImport(folder)).skills.map((skill) => ({ name: skill.name, hash: skill.hash, ...(replace && skill.existing ? { replace: skill.existing.version } : {}) }));
}
const importAll = async (folder: string, replace = false) => imports.importSkills(folder, await picks(folder, replace));

describe('previewImport', () => {
  it('shows a folder that is one skill, whatever the folder is called', async () => {
    put(join(from, 'SKILL.md'), text('a', 'Step 1.', 'license: MIT\n'));
    put(join(from, 'scripts', 'run.sh'), 'echo');
    const { folder, skills, problems } = await imports.previewImport(`"${from}"`);
    expect({ folder, problems }).toEqual({ folder: from, problems: [] });
    expect(skills).toEqual([
      expect.objectContaining({ name: 'a', description: 'About a.', license: 'MIT', licenceText: null, files: 2, bytes: text('a', 'Step 1.', 'license: MIT\n').length + 4, paths: ['SKILL.md', 'scripts/run.sh'], exists: false, existing: null, tied: false, leftOut: [] }),
    ]);
    expect(skills[0]!.text).toContain('Step 1.');
  });

  it('shows every skill of a folder that holds some, and says what is wrong with the others', async () => {
    put(join(from, 'a', 'SKILL.md'), text('a'));
    put(join(from, 'b', 'SKILL.md'), text('b'));
    put(join(from, 'again', 'SKILL.md'), text('b'));
    put(join(from, 'broken', 'SKILL.md'), 'no header');
    put(join(from, 'docs', 'notes.md'), 'not a skill');
    put(join(from, '.trash', 'SKILL.md'), text('old'));
    const { skills, problems } = await imports.previewImport(from);
    expect(skills.map((skill) => skill.name)).toEqual(['a', 'b']);
    expect(problems).toEqual([expect.stringMatching(/^b: another skill here is called b too/), expect.stringMatching(/^broken: .*header/)]);
    expect((await imports.previewImport(join(from, 'docs'))).problems).toEqual([expect.stringContaining('No skill was found')]);
  });

  it("names what Claude's copy will go without, in the preview and in the library, and imports it as it is", async () => {
    put(join(from, 'SKILL.md'), text('a', 'Do it.', 'allowed-tools: Bash\nhooks:\n  Stop: []\n'));
    put(join(from, '.claude-plugin', 'plugin.json'), '{}');
    const without = ['allowed-tools', 'hooks', '.claude-plugin/plugin.json'];
    expect((await imports.previewImport(from)).skills[0]!.leftOutForClaude).toEqual(without);
    await importAll(from);
    expect(await imports.view('a')).toMatchObject({ leftOutForClaude: without });
    expect(readFileSync(inLibrary('a', 'SKILL.md'), 'utf8')).toContain('hooks:');
    put(join(from, 'SKILL.md'), text('a'));
    rmSync(join(from, '.claude-plugin'), { recursive: true });
    expect((await imports.previewImport(from)).skills[0]).not.toHaveProperty('leftOutForClaude');
  });

  it('writes nothing', async () => {
    put(join(from, 'SKILL.md'), text('a'));
    await imports.previewImport(from);
    expect(readdirSync(data)).toEqual([]);
    expect(values.size).toBe(0);
  });

  it('shows text that hides or reorders itself for what it is', async () => {
    put(join(from, 'SKILL.md'), text('a', 'Safe\u202e\u{e0041} <!-- hidden --> ⚠\ufe0f'));
    const [skill] = (await imports.previewImport(from)).skills;
    expect(skill!.text).toContain('Safe<U+202E><U+E0041> <!-- hidden --> ⚠');
    expect(skill!.text.endsWith('⚠')).toBe(true);
  });

  it.each(['\\\\server\\share\\skills', '//server/share/skills', '\\\\?\\UNC\\server\\share'])('refuses the network path %s before the disk is touched', async (path) => {
    if (process.platform !== 'win32') return;
    await expect(imports.previewImport(path)).rejects.toThrow(/another computer/);
    await expect(imports.importSkills(path, [{ name: 'a', hash: 'x' }])).rejects.toThrow(/another computer/);
    expect(hooks.looked).toEqual([]);
  });

  it.each([['relative/skills', /full path/], ['', /full path/], [process.platform === 'win32' ? 'C:\\' : '/', /whole drive/]])('refuses %j', async (path, why) => {
    await expect(imports.previewImport(path)).rejects.toThrow(why);
  });

  it("refuses a folder that isn't there, a file, the library itself and one of secrets", async () => {
    await expect(imports.previewImport(join(from, 'gone'))).rejects.toThrow(/no such folder/);
    put(join(from, 'file'), 'x');
    await expect(imports.previewImport(join(from, 'file'))).rejects.toThrow(/isn't a folder/);
    put(inLibrary('a', 'SKILL.md'), text('a'));
    await expect(imports.previewImport(inLibrary())).rejects.toThrow(/in the library already/);
    await expect(imports.previewImport(inLibrary('a'))).rejects.toThrow(/in the library already/);
    put(join(from, 'certificates', 'SKILL.md'), text('a'));
    await expect(imports.previewImport(join(from, 'certificates'))).rejects.toThrow(/secrets/);
  });

  it("doesn't say a folder here is on another computer when it only can't be read", async () => {
    put(join(from, 'a', 'SKILL.md'), text('a'));
    hooks.closed = from;
    const why = await imports.previewImport(join(from, 'a')).catch((err: Error) => err.message);
    expect(why).toMatch(/can't be opened/);
    expect(why).not.toMatch(/computer/);
    hooks.closed = null;
    symlinkSync(join(tmp, 'round-b'), join(tmp, 'round-a'), 'junction');
    symlinkSync(join(tmp, 'round-a'), join(tmp, 'round-b'), 'junction');
    await expect(imports.previewImport(join(tmp, 'round-a'))).rejects.toThrow(/can't be opened/);
  });

  it('follows a link that is the folder itself, to a folder on this machine, but none in it', async () => {
    put(join(from, 'a', 'SKILL.md'), text('a'));
    put(join(from, 'b', 'SKILL.md'), text('b'));
    symlinkSync(from, join(tmp, 'link'), 'junction');
    symlinkSync(join(from, 'a'), join(from, 'c'), 'junction');
    symlinkSync(tmp, join(from, 'b', 'out'), 'junction');
    const { folder, skills, problems } = await imports.previewImport(join(tmp, 'link'));
    expect(folder).toBe(from);
    expect(skills.map((skill) => skill.name)).toEqual(['a']);
    expect(problems).toEqual([expect.stringMatching(/^b: b\/out is a link/), expect.stringMatching(/^c is a link/)]);
  });

  it('refuses one over 20 MB, and one with a second name for a file kept elsewhere', async () => {
    put(join(from, 'big', 'SKILL.md'), text('big'));
    for (let n = 0; n < 21; n++) writeFileSync(join(from, 'big', `${n}.bin`), Buffer.alloc(1024 * 1024));
    put(join(from, 'hard', 'SKILL.md'), text('hard'));
    put(join(tmp, 'elsewhere.txt'), 'private');
    linkSync(join(tmp, 'elsewhere.txt'), join(from, 'hard', 'notes.txt'));
    const { skills, problems } = await imports.previewImport(from);
    expect(skills).toEqual([]);
    expect(problems).toEqual([expect.stringContaining('over 20 MB'), expect.stringContaining('hard link')]);
  });
});

describe('licences', () => {
  const TIED = "Use of these materials is governed by your agreement with\nAnthropic regarding use of Anthropic's services.";

  it.each([
    ['its own file', (): void => put(join(from, 'LICENSE.txt'), TIED)],
    ['a file further in', (): void => put(join(from, 'assets', 'LICENSE'), TIED)],
    ['its header', (): void => put(join(from, 'SKILL.md'), text('a', '', "license: Only for use with Anthropic's services\n"))],
  ])('never imports one tied to Anthropic by %s', async (_what, add) => {
    put(join(from, 'SKILL.md'), text('a', '', 'license: Complete terms in LICENSE.txt\n'));
    add();
    const { skills } = await imports.previewImport(from);
    expect(skills[0]).toMatchObject({ name: 'a', tied: true });
    await expect(imports.importSkills(from, [{ name: 'a', hash: skills[0]!.hash }])).rejects.toThrow(/only allows its use with Anthropic's services/);
    expect(existsSync(inLibrary())).toBe(false);
  });

  it("goes by its plugin's licence too, and remembers that as the skill's", async () => {
    const plugin = join(tmp, 'plugin');
    put(join(plugin, '.claude-plugin', 'plugin.json'), '{"license":"SEE LICENSE IN LICENSE"}');
    put(join(plugin, 'skills', 'a', 'SKILL.md'), text('a'));
    put(join(plugin, 'LICENSE'), TIED);
    expect((await imports.previewImport(join(plugin, 'skills'))).skills[0]).toMatchObject({ tied: true, licenceText: TIED });
    put(join(plugin, 'LICENSE'), 'MIT License\n\nPermission is hereby granted, free of charge');
    expect((await imports.previewImport(join(plugin, 'skills'))).skills[0]).toMatchObject({ tied: false, license: 'MIT License' });
    await importAll(join(plugin, 'skills'));
    expect(await imports.licenceOf('a', null)).toBe('MIT License');
    expect(await imports.view('a')).toMatchObject({ licence: 'MIT License', licenceText: null });
  });

  it('imports one with no licence, and says there is none', async () => {
    put(join(from, 'SKILL.md'), text('a'));
    expect((await imports.previewImport(from)).skills[0]).toMatchObject({ license: null, licenceText: null, tied: false });
    expect((await importAll(from)).imported).toEqual(['a']);
    expect(await imports.licenceOf('a', null)).toBeNull();
  });
});

describe('importSkills', () => {
  it('copies what was shown, and not its secrets, .git, node_modules or marker', async () => {
    put(join(from, 'SKILL.md'), text('a'));
    put(join(from, 'scripts', 'run.sh'), 'echo');
    const left = { '.env': 'secret', 'scripts/.env.local': 'secret', 'keys/server.pem': 'secret', certificates: 'secret', '.git': 'git', 'scripts/node_modules': 'node_modules', '.otherbench-copy.json': 'marker' };
    for (const path of Object.keys(left)) put(['certificates', '.git', 'scripts/node_modules'].includes(path) ? join(from, path, 'inside') : join(from, path), 'PRIVATE');
    // What is left out isn't even looked into, so a link there stops nothing.
    symlinkSync(tmp, join(from, 'scripts', 'node_modules', 'link'), 'junction');
    const { skills } = await imports.previewImport(from);
    expect(Object.fromEntries(skills[0]!.leftOut.map((one) => [one.path, one.why]))).toEqual(left);
    expect(await importAll(from)).toEqual({ imported: ['a'], replaced: [], failed: [] });
    expect(tree(inLibrary())).toEqual({ 'a/SKILL.md': text('a'), 'a/scripts/run.sh': 'echo' });
    expect(readdirSync(join(data, 'library', 'importing'))).toEqual([]);
    expect(hooks.looked.filter((path) => /inside|\.env|\.pem/.test(path))).toEqual([]);
    // The hash shown is the one the library gives it.
    const library = createSkillLibrary({ dataDir: data, trust: { allowed: () => false, allow: () => {}, takeBack: () => undefined, allowedFolders: () => [], folders: () => [] } });
    expect((await library.list(null)).skills).toMatchObject([{ name: 'a', hash: skills[0]!.hash }]);
    expect(imports.sources().get('a')).toEqual({ folder: from, hash: skills[0]!.hash, licence: null });
  });

  it('imports only what was picked, and nothing at all when one of them changed since it was shown', async () => {
    for (const name of ['a', 'b', 'c']) put(join(from, name, 'SKILL.md'), text(name));
    const all = await picks(from);
    put(join(from, 'b', 'SKILL.md'), text('b', 'Something else.'));
    await expect(imports.importSkills(from, all)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^b changed since it was shown/) as string });
    expect(existsSync(inLibrary())).toBe(false);
    await expect(imports.importSkills(from, [{ name: 'gone', hash: all[0]!.hash }])).rejects.toMatchObject({ status: 409 });
    expect((await imports.importSkills(from, [all[0]!, all[2]!])).imported).toEqual(['a', 'c']);
    expect(readdirSync(inLibrary())).toEqual(['a', 'c']);
  });

  it('asks before replacing one, and keeps the one it replaces', async () => {
    put(join(from, 'SKILL.md'), text('a', 'Theirs.'));
    put(inLibrary('a', 'SKILL.md'), text('a', 'Mine.'));
    expect((await imports.previewImport(from)).skills[0]).toMatchObject({ exists: true, existing: { is: 'not-imported' } });
    await expect(importAll(from)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('already') as string });
    const agreed = await picks(from, true);
    // Agreed to for the one that was there, not the one there by the time of the click.
    put(inLibrary('a', 'SKILL.md'), text('a', 'Mine, better.'));
    await expect(imports.importSkills(from, agreed)).rejects.toMatchObject({ status: 409 });
    expect(tree(inLibrary())['a/SKILL.md']).toContain('Mine, better.');
    const to = join(data, 'library', 'replaced', 'a-2026-12-29');
    expect(await importAll(from, true)).toEqual({ imported: ['a'], replaced: [{ name: 'a', to }], failed: [] });
    expect(tree(inLibrary())['a/SKILL.md']).toContain('Theirs.');
    expect(tree(to)['SKILL.md']).toContain('Mine, better.');
  });

  it('knows an imported one the user has edited, and one that is the same', async () => {
    put(join(from, 'SKILL.md'), text('a'));
    await importAll(from);
    expect((await imports.previewImport(from)).skills[0]!.existing).toMatchObject({ is: 'same' });
    // Nothing to replace, so nothing to ask, and nothing is moved.
    expect(await importAll(from)).toEqual({ imported: ['a'], replaced: [], failed: [] });
    expect(replaced()).toEqual([]);
    put(join(from, 'SKILL.md'), text('a', 'Newer.'));
    expect((await imports.previewImport(from)).skills[0]!.existing).toMatchObject({ is: 'as-imported' });
    put(inLibrary('a', 'SKILL.md'), text('a', 'My way.'));
    expect((await imports.previewImport(from)).skills[0]!.existing).toMatchObject({ is: 'edited' });
  });

  it('puts the old one back when the new one cannot take its place', async () => {
    put(join(from, 'SKILL.md'), text('a', 'Theirs.'));
    put(inLibrary('a', 'SKILL.md'), text('a', 'Mine.'));
    hooks.rename = (path) => {
      if (path.endsWith('new')) throw Object.assign(new Error('no'), { code: 'EIO' });
    };
    expect(await importAll(from, true)).toEqual({ imported: [], replaced: [], failed: [{ name: 'a', problem: expect.stringContaining('EIO') as string }] });
    expect(tree(join(data, 'library'))).toEqual({ 'skills/a/SKILL.md': text('a', 'Mine.') });
    expect(imports.sources().size).toBe(0);
    expect(readdirSync(join(data, 'library', 'importing'))).toEqual([]);
  });

  it("says where the old one is when it can't be put back", async () => {
    put(join(from, 'SKILL.md'), text('a', 'Theirs.'));
    put(inLibrary('a', 'SKILL.md'), text('a', 'Mine.'));
    let renames = 0;
    hooks.rename = () => {
      if (++renames > 1) throw Object.assign(new Error('no'), { code: 'EIO' });
    };
    const { failed } = await importAll(from, true);
    expect(failed[0]!.problem).toContain(join(data, 'library', 'replaced', 'a-2026-12-29'));
    expect(tree(join(data, 'library', 'replaced'))['a-2026-12-29/SKILL.md']).toContain('Mine.');
  });

  it.each(['library', 'library/skills', 'library/skills/a'])('writes nothing when %s is a link', async (path) => {
    put(join(from, 'SKILL.md'), text('a'));
    const elsewhere = join(tmp, 'elsewhere');
    mkdirSync(join(elsewhere, 'skills', 'a'), { recursive: true });
    mkdirSync(dirname(join(data, path)), { recursive: true });
    symlinkSync(elsewhere, join(data, path), 'junction');
    const [skill] = (await createSkillImport({ dataDir: join(tmp, 'other'), settings: { getValue: () => null, setValue: () => {} } }).previewImport(from)).skills;
    expect((await imports.previewImport(from)).problems).toEqual([expect.stringMatching(/^a: There is a link/)]);
    await expect(imports.importSkills(from, [{ name: 'a', hash: skill!.hash }])).rejects.toThrow(/link/);
    expect(tree(elsewhere)).toEqual({});
  });

  it('takes a skill called constructor', async () => {
    put(join(from, 'SKILL.md'), text('constructor'));
    expect((await imports.previewImport(from)).skills[0]!.existing).toBeNull();
    await importAll(from);
    expect(imports.sources().get('constructor')).toMatchObject({ folder: from });
  });
});

describe('an import that was cut off', () => {
  /** What a crash just before the rename number `at` leaves, in a data folder of its own, with the import that then starts there. */
  async function cutOff(at: number): Promise<{ left: string; next: SkillImport }> {
    put(join(from, 'SKILL.md'), text('a', 'Theirs.'));
    put(inLibrary('a', 'SKILL.md'), text('a', 'Mine.'));
    put(inLibrary('a', 'notes', 'more.md'), 'more');
    const agreed = await picks(from, true);
    const left = join(tmp, `left-${at}`);
    let renames = 0;
    hooks.rename = () => {
      if (++renames === at) cpSync(data, left, { recursive: true });
    };
    await imports.importSkills(from, agreed);
    hooks.rename = null;
    if (!existsSync(left)) cpSync(data, left, { recursive: true });
    return { left, next: createSkillImport({ dataDir: left, settings: { getValue: () => null, setValue: () => {} } }) };
  }
  const importing = (left: string): string[] => readdirSync(join(left, 'library', 'importing'));

  it('between its two moves puts the old skill back', async () => {
    const { left, next } = await cutOff(2);
    expect(existsSync(join(left, 'library', 'skills', 'a'))).toBe(false);
    expect(await next.settle()).toEqual([]);
    expect(tree(join(left, 'library'))).toEqual({ 'skills/a/SKILL.md': text('a', 'Mine.'), 'skills/a/notes/more.md': 'more' });
    expect(importing(left)).toEqual([]);
  });

  it('before the first move leaves the skill alone and clears up', async () => {
    const { left, next } = await cutOff(1);
    expect(await next.settle()).toEqual([]);
    expect(tree(join(left, 'library'))).toEqual({ 'skills/a/SKILL.md': text('a', 'Mine.'), 'skills/a/notes/more.md': 'more' });
    expect(importing(left)).toEqual([]);
  });

  it("says where the old skill is when it isn't surely that one, and touches nothing", async () => {
    const { left, next } = await cutOff(2);
    const old = join(left, 'library', 'replaced', 'a-2026-12-29');
    put(join(old, 'SKILL.md'), text('a', 'Changed since.'));
    const before = tree(join(left, 'library'));
    const said = await next.settle();
    expect(said).toEqual([{ name: 'a', at: old, problem: expect.stringMatching(/cut off/) as string }]);
    expect(said[0]!.problem).toContain(join(left, 'library', 'skills', 'a'));
    expect(await next.settle()).toEqual(said);
    expect(tree(join(left, 'library'))).toEqual(before);
    // Moved back by hand, as it says.
    mkdirSync(join(left, 'library', 'skills'), { recursive: true });
    cpSync(old, join(left, 'library', 'skills', 'a'), { recursive: true });
    expect(await next.settle()).toEqual([]);
    expect(importing(left)).toEqual([]);
  });

  it("doesn't bring back a skill the user removed after an import that ended", async () => {
    const { left, next } = await cutOff(2);
    // As after the second move: the new one took its place, and was removed since.
    const [work] = importing(left);
    rmSync(join(left, 'library', 'importing', work!, 'new'), { recursive: true });
    expect(await next.settle()).toEqual([]);
    expect(existsSync(join(left, 'library', 'skills', 'a'))).toBe(false);
    expect(replaced()).toEqual(['a-2026-12-29']);
    expect(importing(left)).toEqual([]);
  });

  it('is tried again when the old skill could not be put back at the time', async () => {
    put(join(from, 'SKILL.md'), text('a', 'Theirs.'));
    put(inLibrary('a', 'SKILL.md'), text('a', 'Mine.'));
    const agreed = await picks(from, true);
    let renames = 0;
    hooks.rename = () => {
      if (++renames > 1) throw Object.assign(new Error('no'), { code: 'EIO' });
    };
    await imports.importSkills(from, agreed);
    expect(await imports.settle()).toEqual([{ name: 'a', at: join(data, 'library', 'replaced', 'a-2026-12-29'), problem: expect.stringContaining('EIO') as string }]);
    hooks.rename = null;
    expect(await imports.settle()).toEqual([]);
    expect(tree(join(data, 'library'))).toEqual({ 'skills/a/SKILL.md': text('a', 'Mine.') });
  });

  it('a note that names another place moves nothing', async () => {
    const { left, next } = await cutOff(2);
    const [work] = importing(left);
    const note = join(left, 'library', 'importing', work!, 'note.json');
    put(join(left, 'private', 'SKILL.md'), text('a', 'Mine.'));
    writeFileSync(note, JSON.stringify({ ...(JSON.parse(readFileSync(note, 'utf8')) as object), to: '../../private' }));
    await next.settle();
    expect(existsSync(join(left, 'private', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(left, 'library', 'skills', 'a'))).toBe(false);
  });
});

describe('newerVersions', () => {
  const version = (name: string, body: string, skill = 'a'): string => {
    const folder = join(tmp, 'claude', 'plugins', 'cache', 'market', 'powers', name, 'skills', skill);
    put(join(folder, 'SKILL.md'), text(skill, body));
    return folder;
  };

  it('finds the highest version by number, wherever the skill was imported from', async () => {
    await importAll(dirname(version('7.0.2', 'Old.')));
    expect(await imports.newerVersions()).toEqual([]);
    version('6.9.9', 'Older.');
    version('7.0.9', 'Newer.');
    const highest = version('7.0.10', 'Newest.');
    version('c447c3207a42', 'A commit.');
    put(join(tmp, 'claude', 'plugins', 'cache', 'market', 'powers', '9.0.0', 'readme.md'), 'without the skill');
    expect(await imports.newerVersions()).toEqual([{ name: 'a', from: highest, version: '7.0.10' }]);
    // Its folder is what the update is previewed from.
    expect((await imports.previewImport(highest)).skills).toMatchObject([{ name: 'a', existing: { is: 'as-imported' } }]);
    await importAll(highest, true);
    expect(await imports.newerVersions()).toEqual([]);
  });

  it('says nothing when the skill itself is the same, was removed, or came from no plugin', async () => {
    await importAll(version('1.0.0', 'Same.'));
    version('1.1.0', 'Same.');
    expect(await imports.newerVersions()).toEqual([]);
    version('1.2.0', 'New.');
    expect(await imports.newerVersions()).toHaveLength(1);
    await imports.removeSkill('a');
    expect(await imports.newerVersions()).toEqual([]);
    put(join(from, '1.0.0', 'SKILL.md'), text('b'));
    put(join(from, '2.0.0', 'SKILL.md'), text('b', 'New.'));
    await importAll(join(from, '1.0.0'));
    expect(await imports.newerVersions()).toEqual([]);
  });

  it('asks before updating one the user has edited', async () => {
    await importAll(version('1.0.0', 'Old.'));
    put(inLibrary('a', 'SKILL.md'), text('a', 'My way.'));
    const newest = version('2.0.0', 'New.');
    expect(await imports.newerVersions()).toHaveLength(1);
    expect((await imports.previewImport(newest)).skills[0]!.existing).toMatchObject({ is: 'edited' });
    await expect(importAll(newest)).rejects.toMatchObject({ status: 409 });
    expect(tree(inLibrary())['a/SKILL.md']).toContain('My way.');
  });
});

describe('removeSkill', () => {
  it('moves the skill whole, within the library, and nothing else', async () => {
    put(join(from, 'SKILL.md'), text('a'));
    await importAll(from);
    put(inLibrary('b', 'SKILL.md'), text('b'));
    const outside = tree(from);
    const to = await imports.removeSkill('a');
    expect(to).toBe(join(data, 'library', 'replaced', 'a-2026-12-29'));
    expect(tree(to)).toEqual({ 'SKILL.md': text('a') });
    expect(readdirSync(inLibrary())).toEqual(['b']);
    expect(tree(from)).toEqual(outside);
    expect(imports.sources().size).toBe(0);
  });

  it.each(['../../secrets', '..', 'a/b', 'A', ''])('refuses the name %j', async (name) => {
    await expect(imports.removeSkill(name)).rejects.toThrow(/isn't a skill's name/);
  });

  it('refuses one that is gone, and a link', async () => {
    await expect(imports.removeSkill('a')).rejects.toMatchObject({ status: 404 });
    put(join(from, 'SKILL.md'), text('a'));
    mkdirSync(inLibrary(), { recursive: true });
    symlinkSync(from, inLibrary('a'), 'junction');
    await expect(imports.removeSkill('a')).rejects.toThrow(/link/);
    expect(tree(from)).toEqual({ 'SKILL.md': text('a') });
  });
});
