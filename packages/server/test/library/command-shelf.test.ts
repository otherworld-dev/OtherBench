import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_COMMAND_FILE_BYTES } from '@otherbench/core/domain/commands.js';
import { createCommandShelf, type LibraryCommands } from '../../src/library/command-shelf.js';

let tmp: string;
let data: string;
let folder: string;
let shelf: LibraryCommands;
const changed = vi.fn();
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-command-shelf-')));
  data = join(tmp, 'data');
  folder = join(data, 'library', 'commands');
  mkdirSync(join(tmp, 'claude'), { recursive: true });
  mkdirSync(data);
  changed.mockClear();
  shelf = createCommandShelf({ dataDir: data, claudeDirs: () => [join(tmp, 'claude'), join(tmp, 'gone')], changed, now: () => new Date('2026-12-29T10:00:00Z') });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const put = (path: string, content: string | Buffer): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const draft = (name = 'release', instructions = 'Release it.') => ({ name, description: 'Make a release', argumentHint: '[version]', instructions });
const versionOf = async (name = 'release'): Promise<string> => (await shelf.view()).commands.find((one) => one.name === name)!.version;
const replaced = (): string[] => (existsSync(join(data, 'library', 'replaced')) ? readdirSync(join(data, 'library', 'replaced')).sort() : []);

describe('saving', () => {
  it('writes one file, and nothing beside it', async () => {
    await shelf.save(draft(), null);
    expect(readdirSync(folder)).toEqual(['release.md']);
    expect(readFileSync(join(folder, 'release.md'), 'utf8')).toBe('---\ndescription: "Make a release"\nargument-hint: "[version]"\n---\nRelease it.\n');
    expect(await shelf.view()).toMatchObject({ folder, problems: [], commands: [{ ...draft(), version: expect.any(String), claudeToo: false }] });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('changes one, keeping what else its header says', async () => {
    put(join(folder, 'release.md'), '---\ndescription: Old\nallowed-tools: Bash\n---\nOld.');
    await shelf.save(draft(), await versionOf());
    expect(readFileSync(join(folder, 'release.md'), 'utf8')).toContain('allowed-tools: Bash\n---\nRelease it.');
    expect([readdirSync(folder), replaced()]).toEqual([['release.md'], []]);
  });

  it('refuses one changed, made or deleted on disk since, and leaves it as it is', async () => {
    await shelf.save(draft(), null);
    const seen = await versionOf();
    put(join(folder, 'release.md'), '---\ndescription: Mine\n---\nMine.');
    await expect(shelf.save(draft(), seen)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/changed on disk/) });
    await expect(shelf.save(draft(), null)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already/) });
    expect(readFileSync(join(folder, 'release.md'), 'utf8')).toContain('Mine.');
    rmSync(join(folder, 'release.md'));
    await expect(shelf.save(draft(), seen)).rejects.toMatchObject({ status: 409 });
    expect(readdirSync(folder)).toEqual([]);
  });

  it('refuses a bad draft in words, and writes nothing', async () => {
    for (const bad of [draft('clear'), draft('../x'), draft('Release'), draft('con'), draft('a', ' '), draft('a', 'x'.repeat(MAX_COMMAND_FILE_BYTES))]) {
      await expect(shelf.save(bad, null)).rejects.toMatchObject({ status: 400 });
    }
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(data, 'library', 'x.md'))).toBe(false);
  });

  it('counts what the header keeps in the 100 KB', async () => {
    put(join(folder, 'release.md'), `---\ndescription: Old\nother: ${'y'.repeat(60_000)}\n---\nOld.`);
    await expect(shelf.save(draft('release', 'x'.repeat(60_000)), await versionOf())).rejects.toMatchObject({ message: expect.stringMatching(/100 KB/) });
  });

  it('takes names without regard to case, and never replaces what is no usable command', async () => {
    put(join(folder, 'Release.md'), 'my notes');
    await expect(shelf.save(draft(), null)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Release.md') });
    put(join(folder, 'broken.md'), Buffer.from([0xff, 0xfe, 0x00]));
    await expect(shelf.save(draft('broken'), null)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('broken.md') });
    mkdirSync(join(folder, 'dir.md'));
    await expect(shelf.save(draft('dir'), null)).rejects.toMatchObject({ status: 409 });
    expect(readFileSync(join(folder, 'Release.md'), 'utf8')).toBe('my notes');
  });

  it('never goes through a link', async () => {
    const outside = join(tmp, 'outside');
    put(join(outside, 'x.md'), '---\ndescription: Out\n---\nOut.');
    mkdirSync(join(data, 'library'));
    symlinkSync(outside, folder, 'junction');
    await expect(shelf.save(draft(), null)).rejects.toThrow(/link/);
    await expect(shelf.remove('x', 'any')).rejects.toThrow();
    rmSync(folder);
    mkdirSync(folder);
    // A second name for a file elsewhere is no file of ours either.
    linkSync(join(outside, 'x.md'), join(folder, 'x.md'));
    await expect(shelf.save(draft('x'), null)).rejects.toMatchObject({ status: 409 });
    expect(readdirSync(outside)).toEqual(['x.md']);
    expect(readFileSync(join(outside, 'x.md'), 'utf8')).toContain('Out.');
  });

  it('lets one of two at once win', async () => {
    const both = await Promise.allSettled([shelf.save(draft('a', 'One.'), null), shelf.save(draft('a', 'Two.'), null)]);
    expect(both.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(readdirSync(folder)).toEqual(['a.md']);
  });
});

describe('looking', () => {
  it('says whether the header has lines a proposal would not keep', async () => {
    put(join(folder, 'plain.md'), '---\ndescription: Mine\nargument-hint: x\n\n---\nMine.');
    put(join(folder, 'more.md'), '---\ndescription: Mine\nallowed-tools: Bash\n---\nMine.');
    expect(await shelf.look('plain')).toMatchObject({ otherLines: false });
    expect(await shelf.look('more')).toMatchObject({ otherLines: true });
  });

  it("names the command a file that can't be used would be", async () => {
    put(join(folder, 'broken.md'), 'no header');
    expect((await shelf.view()).problems).toEqual([{ path: join(folder, 'broken.md'), name: 'broken', problem: expect.any(String) }]);
  });
});

describe('deleting', () => {
  it('moves the file to library/replaced and says where', async () => {
    await shelf.save(draft(), null);
    const text = readFileSync(join(folder, 'release.md'), 'utf8');
    const to = await shelf.remove('release', await versionOf());
    expect(to).toBe(join(data, 'library', 'replaced', 'release-2026-12-29.md'));
    expect(readFileSync(to, 'utf8')).toBe(text);
    expect(readdirSync(folder)).toEqual([]);
    await shelf.save(draft(), null);
    expect(await shelf.remove('release', await versionOf())).toBe(join(data, 'library', 'replaced', 'release-2026-12-29-2.md'));
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it('refuses one that changed, or is not there', async () => {
    await shelf.save(draft(), null);
    await expect(shelf.remove('release', 'old')).rejects.toMatchObject({ status: 409 });
    await expect(shelf.remove('nope', 'old')).rejects.toMatchObject({ status: 404 });
    await expect(shelf.remove('../../otherbench', 'old')).rejects.toMatchObject({ status: 400 });
    expect(readdirSync(folder)).toEqual(['release.md']);
  });
});

describe('what an AI proposed', () => {
  it('is saved as it was shown, and what it replaces is kept', async () => {
    const was = '---\ndescription: Mine\nallowed-tools: Bash\n---\nMine.';
    put(join(folder, 'release.md'), was);
    const seen = await shelf.look('release');
    expect(seen).toEqual({ draft: { name: 'release', description: 'Mine', argumentHint: '', instructions: 'Mine.' }, version: expect.any(String), otherLines: true });
    await shelf.saveProposed(draft(), (seen as { version: string }).version);
    // Only what the card had: not a line of the old header.
    expect(readFileSync(join(folder, 'release.md'), 'utf8')).toBe('---\ndescription: "Make a release"\nargument-hint: "[version]"\n---\nRelease it.\n');
    expect(replaced()).toEqual(['release-2026-12-29.md']);
    expect(readFileSync(join(data, 'library', 'replaced', 'release-2026-12-29.md'), 'utf8')).toBe(was);
  });

  it('is not saved over what changed while the card was open', async () => {
    expect(await shelf.look('release')).toBeNull();
    put(join(folder, 'release.md'), '---\ndescription: Mine\n---\nMine.');
    await expect(shelf.saveProposed(draft(), null)).rejects.toMatchObject({ status: 409 });
    expect(replaced()).toEqual([]);
    expect(await shelf.look('release')).toMatchObject({ draft: { description: 'Mine' } });
    put(join(folder, 'broken.md'), 'none');
    expect(await shelf.look('broken')).toEqual({ problem: expect.stringContaining('broken.md') });
  });
});

it('knows which names Claude Code uses too', async () => {
  put(join(tmp, 'claude', 'commands', 'Deploy.md'), 'x');
  put(join(tmp, 'claude', 'skills', 'tidy', 'SKILL.md'), 'x');
  expect(await Promise.all(['init', 'deploy', 'tidy', 'release'].map((name) => shelf.claudeHas(name)))).toEqual([true, true, true, false]);
  expect((await shelf.view()).claudeNames).toEqual(expect.arrayContaining(['init', 'deploy', 'tidy']));
});

it('lists what cannot be used, and why', async () => {
  put(join(folder, 'clear.md'), '---\ndescription: x\n---\nx');
  put(join(folder, 'README.md'), 'notes');
  expect(await shelf.view()).toMatchObject({ commands: [], problems: [{ path: join(folder, 'clear.md'), problem: expect.stringMatching(/already means/) }] });
});
