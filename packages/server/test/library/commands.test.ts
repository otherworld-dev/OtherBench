import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_COMMAND_FILE_BYTES } from '@otherbench/core/domain/commands.js';
import { createCommandLibrary } from '../../src/library/commands.js';
import { createProjectTrust, type ProjectTrust } from '../../src/library/trust.js';

let tmp: string;
let dataDir: string;
let project: string;
let trust: ProjectTrust;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-commands-')));
  dataDir = join(tmp, 'data');
  project = join(tmp, 'Project');
  mkdirSync(dataDir);
  mkdirSync(project);
  const values = new Map<string, unknown>();
  trust = createProjectTrust({ getValue: (key) => values.get(key) ?? null, setValue: (key, value) => void values.set(key, value) });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const mine = (...path: string[]): string => join(dataDir, 'library', 'commands', ...path);
const theirs = (...path: string[]): string => join(project, '.agents', 'commands', ...path);
function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const text = (body: string, more = ''): string => `---\ndescription: About it.\n${more}---\n${body}`;
const library = () => createCommandLibrary({ dataDir, trust });
const names = async (): Promise<string[]> => (await library().list(project)).commands.map((c) => `${c.level}:${c.name}`);
async function allow(): Promise<void> {
  const { notAllowed } = await library().list(project);
  trust.allow(notAllowed!.folder, notAllowed!.hash);
}
const EMPTY = { commands: [], notAllowed: null, problems: [] };

describe("this machine's commands", () => {
  it('are none when there is no folder', async () => {
    expect(await library().list(null)).toEqual(EMPTY);
    expect(await library().list(join(tmp, 'gone'))).toEqual(EMPTY);
    expect(await library().find(null, 'release')).toBeNull();
  });

  it('are the Markdown files, by name', async () => {
    put(mine('release.md'), text('Release $ARGUMENTS.', 'argument-hint: "[version]"\n'));
    put(mine('commit.md'), text('Commit.'));
    put(mine('notes.txt'), 'x');
    put(mine('sub', 'inner.md'), text('Inner.'));
    const { commands, problems } = await library().list(null);
    expect(commands).toEqual([
      { name: 'commit', description: 'About it.', argumentHint: '', instructions: 'Commit.', level: 'machine' },
      { name: 'release', description: 'About it.', argumentHint: '[version]', instructions: 'Release $ARGUMENTS.', level: 'machine' },
    ]);
    expect(problems).toEqual([]);
    expect(await library().find(null, 'release')).toEqual(commands[1]);
    expect(await library().find(null, 'inner')).toBeNull();
  });

  it.each<[string, (path: string) => void, string]>([
    ['too long', (path) => put(path, text('x'.repeat(MAX_COMMAND_FILE_BYTES))), 'It is over 100 KB.'],
    ['not text', (path) => put(path, Buffer.from([0x2d, 0xff, 0x00])), "It isn't plain text (UTF-8)."],
    ['without a header', (path) => put(path, 'Release.'), 'header'],
    ['a second name for another file', (path) => { put(join(tmp, 'secret.md'), text('Secret.')); mkdirSync(dirname(path), { recursive: true }); linkSync(join(tmp, 'secret.md'), path); }, 'hard link'],
  ])('refuses one that is %s, and says why to whoever types it', async (_, make, why) => {
    make(mine('release.md'));
    const { commands, problems } = await library().list(null);
    expect(commands).toEqual([]);
    expect(problems).toEqual([{ path: mine('release.md'), name: 'release', problem: expect.stringContaining(why) as string }]);
    expect(await library().find(null, 'release')).toEqual({ refused: expect.stringMatching(/^\/release can't be used\. /) as string, notAllowed: false });
  });

  it.each(['README.md', 'readme.md', 'ReadMe.MD'])('leaves out a %s: no command and nothing wrong', async (name) => {
    put(mine(name), 'About these commands.');
    expect(await library().list(null)).toEqual(EMPTY);
    expect(await library().find(null, 'readme')).toBeNull();
    put(mine(name), text('With a header.'));
    expect(await library().list(null)).toEqual(EMPTY);
  });

  it('takes a file of exactly 100 KB', async () => {
    const head = text('');
    put(mine('release.md'), head + 'x'.repeat(MAX_COMMAND_FILE_BYTES - head.length));
    expect((await library().list(null)).commands).toHaveLength(1);
  });

  it('reads nothing through a link to a folder', async () => {
    put(join(tmp, 'elsewhere', 'release.md'), text('Elsewhere.'));
    mkdirSync(join(dataDir, 'library'));
    symlinkSync(join(tmp, 'elsewhere'), mine(), 'junction');
    expect(await library().list(null)).toMatchObject({ commands: [], problems: [{ path: mine(), name: null, problem: expect.stringContaining('link') as string }] });
    mkdirSync(join(project, '.agents'));
    symlinkSync(join(tmp, 'elsewhere'), theirs(), 'junction');
    expect(await library().list(project)).toMatchObject({ commands: [], notAllowed: null });
  });

  it('never has a reserved name', async () => {
    put(mine('clear.md'), text('Boo.'));
    expect((await library().list(null)).commands).toEqual([]);
  });
});

describe("a project's commands", () => {
  beforeEach(() => {
    put(mine('shared.md'), text('Mine.'));
    put(theirs('shared.md'), text('Theirs.'));
    put(theirs('release.md'), text('Release.'));
    put(theirs('README.txt'), 'x');
  });

  it("aren't used until allowed, hide nothing until then, and say so when typed", async () => {
    expect(await names()).toEqual(['machine:shared']);
    expect((await library().list(project)).notAllowed).toEqual({
      folder: theirs(), hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string, commands: [expect.objectContaining({ name: 'release', instructions: 'Release.' }), expect.objectContaining({ name: 'shared' })], others: ['README.txt'], broken: [],
    });
    expect(await library().find(project, 'release')).toEqual({ refused: "This project's /release isn't allowed yet.", notAllowed: true });
    expect(await library().find(project, 'shared')).toMatchObject({ level: 'machine' });
    expect(await library().find(null, 'release')).toBeNull();
  });

  it('come first once allowed, and win a clash', async () => {
    await allow();
    expect(await names()).toEqual(['project:release', 'project:shared']);
    expect(await library().find(project, 'shared')).toMatchObject({ level: 'project', instructions: 'Theirs.' });
  });

  it('are allowed apart from the skills', async () => {
    trust.allow(join(project, '.agents', 'skills'), (await library().list(project)).notAllowed!.hash);
    expect(await names()).toEqual(['machine:shared']);
  });

  it.each<[string, () => void]>([
    ['a command changed', () => put(theirs('release.md'), text('Release it all.'))],
    ['one was added', () => put(theirs('new.md'), text('New.'))],
    ['another file changed', () => put(theirs('README.txt'), 'y')],
    ['a file in a folder was added', () => put(theirs('sub', 'x.sh'), 'x')],
  ])('ask again when %s', async (_, change) => {
    await allow();
    change();
    expect(await names()).toEqual(['machine:shared']);
    expect(await library().find(project, 'release')).toHaveProperty('refused');
  });

  it("can't be allowed when not all of the folder can be looked through", async () => {
    put(theirs('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'x'), 'x');
    expect((await library().list(project)).notAllowed).toBeNull();
    expect(await library().find(project, 'release')).toEqual({ refused: expect.stringMatching(/^This project's \/release can't be used\. Some of this folder/) as string, notAllowed: true });
  });

  it("with a file that can't be used: it isn't allowed yet either, and there is something to look at", async () => {
    put(theirs('start.md'), 'Start $ARGUMENTS.');
    expect((await library().list(project)).notAllowed).toMatchObject({ others: ['README.txt'], broken: [{ name: 'start.md', problem: 'It has no header between two "---" lines.' }] });
    expect(await library().find(project, 'start')).toEqual({ refused: "This project's /start isn't allowed yet.", notAllowed: true });
    await allow();
    expect(await library().find(project, 'start')).toEqual({ refused: 'This project\'s /start can\'t be used. It has no header between two "---" lines.', notAllowed: false });
  });

  it('are something to look at when none of them can be used, but not when nothing is meant as one', async () => {
    rmSync(theirs(), { recursive: true });
    put(theirs('README.txt'), 'x');
    expect((await library().list(project)).notAllowed).toBeNull();
    put(theirs('start.md'), 'Start.');
    expect((await library().list(project)).notAllowed).toMatchObject({ commands: [], broken: [{ name: 'start.md' }] });
  });

  it('with only a README.md wait for nothing, but it counts in what was allowed', async () => {
    rmSync(theirs(), { recursive: true });
    put(theirs('README.md'), 'About these.');
    expect(await library().list(project)).toMatchObject({ notAllowed: null, problems: [] });
    put(theirs('ship.md'), text('Ship.'));
    expect((await library().list(project)).notAllowed).toMatchObject({ others: ['README.md'], broken: [] });
    await allow();
    expect(await names()).toContain('project:ship');
    put(theirs('README.md'), 'Something else.');
    expect(await names()).not.toContain('project:ship');
  });

  it("change nothing about this machine's until allowed, a broken one included", async () => {
    put(mine('release.md'), 'No header.');
    expect(await library().find(project, 'release')).toEqual({ refused: '/release can\'t be used. It has no header between two "---" lines.', notAllowed: false });
  });
});
