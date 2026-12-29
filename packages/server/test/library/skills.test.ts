import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSkillLibrary, SKILL_LIMITS } from '../../src/library/skills.js';
import { createProjectTrust } from '../../src/library/trust.js';

/** Every file opened, to tell a cached answer from a read, and that nothing behind a link is read. */
const opened = vi.hoisted((): string[] => []);
/** How many files are open now, and the most there were at once. */
const most = vi.hoisted(() => ({ now: 0, open: 0 }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const open: typeof real.open = async (path, ...rest) => {
    opened.push(String(path));
    most.open = Math.max(most.open, ++most.now);
    const file = await real.open(path, ...rest).catch((err: unknown) => {
      most.now--;
      throw err;
    });
    const close = file.close.bind(file);
    file.close = () => close().finally(() => most.now--);
    return file;
  };
  return { ...real, open, default: { ...real, open } };
});

let tmp: string;
let dataDir: string;
let project: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-skills-')));
  dataDir = join(tmp, 'data');
  project = join(tmp, 'Project');
  mkdirSync(dataDir);
  mkdirSync(project);
  opened.length = 0;
  most.now = most.open = 0;
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const machineRoot = (): string => join(dataDir, 'library', 'skills');
const projectRoot = (): string => join(project, '.agents', 'skills');
function put(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const skillText = (name: string, description = `About ${name}.`, body = `# ${name}`): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
const addSkill = (root: string, name: string, description?: string, body?: string): void => put(join(root, name, 'SKILL.md'), skillText(name, description, body));

function library(now?: () => number) {
  const values = new Map<string, unknown>();
  const trust = createProjectTrust({ getValue: (key) => values.get(key) ?? null, setValue: (key, value) => void values.set(key, value) });
  const lib = createSkillLibrary({ dataDir, trust, ...(now ? { now } : {}) });
  return {
    ...lib,
    names: async (root: string | null = project) => (await lib.list(root)).skills.map((s) => `${s.level}:${s.name}`),
    allow: async () => {
      const { notAllowed } = await lib.list(project);
      if (notAllowed === null) throw new Error('nothing to allow');
      trust.allow(notAllowed.folder, notAllowed.hash);
    },
  };
}
const EMPTY = { skills: [], notAllowed: null, problems: [] };

describe('the skills library', () => {
  it('is empty when there is none', async () => {
    const lib = library();
    expect(await lib.list(null)).toEqual(EMPTY);
    expect(await lib.list(project)).toEqual(EMPTY);
    expect(await lib.list(join(tmp, 'gone'))).toEqual(EMPTY);
    expect(await lib.find(project, 'a')).toBeNull();
  });

  it("lists this machine's skills by name, with their folder", async () => {
    addSkill(machineRoot(), 'b');
    addSkill(machineRoot(), 'a', 'First.');
    const { skills, problems } = await library().list(null);
    expect(problems).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(['a', 'b']);
    expect(skills[0]).toEqual({ name: 'a', description: 'First.', license: null, level: 'machine', folder: join(machineRoot(), 'a'), hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
  });

  it('finds a skill by its name, with a plugin in front too', async () => {
    addSkill(machineRoot(), 'writing-plans', 'Plans.', 'Write a plan.');
    const lib = library();
    const [listed] = (await lib.list(null)).skills;
    expect(await lib.find(null, 'writing-plans')).toEqual({ skill: listed, body: 'Write a plan.' });
    expect(await lib.find(null, 'superpowers:writing-plans')).toEqual({ skill: listed, body: 'Write a plan.' });
    for (const none of ['plans', '', '..', '../skills/writing-plans', 'a:b:writing-plans', 'Writing-Plans']) expect(await lib.find(null, none), none).toBeNull();
  });

  it('gives a skill the same hash wherever it is, and another for any change in it', async () => {
    addSkill(machineRoot(), 'a');
    put(join(machineRoot(), 'a', 'scripts', 'run.sh'), 'echo 1');
    addSkill(projectRoot(), 'a');
    put(join(projectRoot(), 'a', 'scripts', 'run.sh'), 'echo 1');
    const lib = library();
    const hash = async (): Promise<string> => (await lib.list(null)).skills[0]!.hash;
    const first = await hash();
    await lib.allow();
    expect((await lib.list(project)).skills[0]).toMatchObject({ level: 'project', hash: first });
    renameSync(join(machineRoot(), 'a', 'scripts', 'run.sh'), join(machineRoot(), 'a', 'scripts', 'ran.sh'));
    const renamed = await hash();
    expect(renamed).not.toBe(first);
    put(join(machineRoot(), 'a', 'scripts', 'ran.sh'), 'echo 2');
    expect(await hash()).not.toBe(renamed);
  });
});

describe("a project's skills", () => {
  beforeEach(() => {
    addSkill(machineRoot(), 'shared', 'Machine.', 'machine');
    addSkill(machineRoot(), 'zeta');
    addSkill(projectRoot(), 'shared', 'Project.', 'project');
    addSkill(projectRoot(), 'own');
  });

  it("aren't offered until allowed, and hide nothing until then", async () => {
    const lib = library();
    expect(await lib.names()).toEqual(['machine:shared', 'machine:zeta']);
    expect((await lib.list(project)).notAllowed).toEqual({ folder: projectRoot(), names: ['own', 'shared'], hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
    expect(await lib.find(project, 'own')).toBeNull();
    expect(await lib.find(project, 'shared')).toMatchObject({ skill: { level: 'machine' }, body: 'machine' });
  });

  it('come first once allowed, and win a clash', async () => {
    const lib = library();
    await lib.allow();
    const { skills, notAllowed } = await lib.list(project);
    expect(notAllowed).toBeNull();
    expect(skills.map((s) => `${s.level}:${s.name}`)).toEqual(['project:own', 'project:shared', 'machine:zeta']);
    expect(await lib.find(project, 'x:shared')).toEqual({ skill: skills[1], body: 'project' });
    expect(await lib.find(null, 'shared')).toMatchObject({ body: 'machine' });
  });

  it.each<[string, () => void]>([
    ['a skill changed', () => addSkill(projectRoot(), 'own', 'Other.')],
    ['a file added to a skill', () => put(join(projectRoot(), 'own', 'extra.md'), 'x')],
    ['a skill removed', () => rmSync(join(projectRoot(), 'own'), { recursive: true })],
    ['a skill added', () => addSkill(projectRoot(), 'new')],
    ['a file beside the skills', () => put(join(projectRoot(), 'notes.txt'), 'x')],
    ['a hidden folder beside them', () => put(join(projectRoot(), '.lib', 'x.sh'), 'x')],
    ['a skill that is a problem', () => put(join(projectRoot(), 'broken', 'SKILL.md'), 'x')],
  ])('ask again after %s', async (_, change) => {
    const lib = library();
    await lib.allow();
    expect(await lib.names()).toContain('project:shared');
    change();
    expect(await lib.names()).toEqual(['machine:shared', 'machine:zeta']);
    expect((await lib.list(project)).notAllowed?.names).toContain('shared');
    expect(await lib.find(project, 'shared')).toMatchObject({ body: 'machine' });
    await lib.allow();
    expect(await lib.names()).toContain('project:shared');
  });

  it('ask again after a change inside a skill that is a problem', async () => {
    put(join(projectRoot(), 'broken', 'run.sh'), 'echo 1');
    const lib = library();
    await lib.allow();
    put(join(projectRoot(), 'broken', 'run.sh'), 'echo 22');
    expect((await lib.list(project)).notAllowed).not.toBeNull();
  });

  it('are not asked about when there is none to offer', async () => {
    rmSync(projectRoot(), { recursive: true });
    put(join(projectRoot(), 'broken', 'SKILL.md'), 'x');
    const { notAllowed, problems } = await library().list(project);
    expect(notAllowed).toBeNull();
    expect(problems).toEqual([{ folder: join(projectRoot(), 'broken'), problem: expect.any(String) as string }]);
  });

  it('with a problem leave the one on this machine by that name', async () => {
    put(join(projectRoot(), 'shared', 'SKILL.md'), 'x');
    const lib = library();
    await lib.allow();
    expect(await lib.names()).toEqual(['project:own', 'machine:shared', 'machine:zeta']);
    expect(await lib.find(project, 'shared')).toMatchObject({ body: 'machine' });
  });
});

describe('reading', () => {
  it('opens at most 16 files at once, more than one, and hashes them in the same order each time', async () => {
    for (let s = 0; s < 5; s++) {
      addSkill(machineRoot(), `s${s}`);
      for (let i = 0; i < 20; i++) put(join(machineRoot(), `s${s}`, `f${i}`), `${s} ${i}`);
    }
    const first = await library().list(null);
    expect(first.skills).toHaveLength(5);
    expect(most.open).toBeGreaterThan(1);
    expect(most.open).toBeLessThanOrEqual(16);
    expect(await library().list(null)).toEqual(first);
  });
});

describe('the cache', () => {
  // As seen a minute from now, when what was just written is no longer recent.
  const later = (): number => Date.now() + 60_000;

  it('reads nothing again while nothing changed, but always reads what find gives', async () => {
    addSkill(machineRoot(), 'a');
    addSkill(machineRoot(), 'b');
    const lib = library(later);
    const first = await lib.list(null);
    expect(opened).toHaveLength(2);
    expect(await lib.list(null)).toEqual(first);
    expect(opened).toHaveLength(2);
    await lib.find(null, 'a');
    expect(opened.slice(2)).toEqual([join(machineRoot(), 'a', 'SKILL.md')]);
  });

  it('notices a change that keeps the size and the modified time', async () => {
    addSkill(projectRoot(), 'a');
    const script = join(projectRoot(), 'a', 'run.sh');
    put(script, 'echo 1');
    const lib = library(later);
    await lib.allow();
    expect(await lib.names()).toEqual(['project:a']);
    const { atime, mtime } = statSync(script);
    // A change time can't be set back, but it only ticks so often.
    await new Promise((done) => setTimeout(done, 50));
    writeFileSync(script, 'echo 2');
    utimesSync(script, atime, mtime);
    expect(await lib.names()).toEqual([]);
  });

  it('keeps nothing of a file that changed a moment ago', async () => {
    addSkill(machineRoot(), 'a');
    const lib = library();
    await lib.list(null);
    await lib.list(null);
    expect(opened).toHaveLength(2);
  });
});

describe('a problem', () => {
  const problemsOf = async (lib = library()) => (await lib.list(null)).problems;
  const one = (name: string, problem: RegExp) => [{ folder: join(machineRoot(), name), problem: expect.stringMatching(problem) as string }];

  it.each<[string, () => void, RegExp]>([
    ['no SKILL.md', () => put(join(machineRoot(), 'bad', 'README.md'), 'x'), /no SKILL\.md/],
    ['no description', () => put(join(machineRoot(), 'bad', 'SKILL.md'), '---\nname: bad\n---\n'), /description/],
    ['a name that differs from the folder', () => put(join(machineRoot(), 'bad', 'SKILL.md'), skillText('other')), /other.*bad/],
    ['a bad name', () => put(join(machineRoot(), 'bad', 'SKILL.md'), skillText('Bad Name')), /name/],
    ['a file over 1 MB', () => { addSkill(machineRoot(), 'bad'); put(join(machineRoot(), 'bad', 'big.bin'), Buffer.alloc(1024 * 1024 + 1)); }, /big\.bin.*1 MB/],
    ['a SKILL.md that is not text', () => put(join(machineRoot(), 'bad', 'SKILL.md'), Buffer.concat([Buffer.from(skillText('bad')), Buffer.from([0xff])])), /text/],
    ['a second name for a file', () => { addSkill(machineRoot(), 'bad'); put(join(tmp, 'secret'), 'x'); linkSync(join(tmp, 'secret'), join(machineRoot(), 'bad', 'x')); }, /second name/],
    ['too many files', () => { addSkill(machineRoot(), 'bad'); for (let i = 0; i < SKILL_LIMITS.entries; i++) put(join(machineRoot(), 'bad', 'f', `${i}`), ''); }, /too many/],
    ['folders too deep', () => { addSkill(machineRoot(), 'bad'); put(join(machineRoot(), 'bad', ...Array.from({ length: SKILL_LIMITS.depth + 1 }, () => 'd'), 'x'), ''); }, /deep/],
    ['too much in it', () => { addSkill(machineRoot(), 'bad'); for (let i = 0; i <= SKILL_LIMITS.bytes / (1024 * 1024); i++) put(join(machineRoot(), 'bad', `${i}`), Buffer.alloc(1024 * 1024)); }, /MB/],
  ])('is %s, and the other skills are still there', async (_, make, problem) => {
    addSkill(machineRoot(), 'good');
    make();
    const lib = library();
    expect(await problemsOf(lib)).toEqual(one('bad', problem));
    expect(await lib.names(null)).toEqual(['machine:good']);
    expect(await lib.find(null, 'bad')).toBeNull();
  });

  it.each(['a linked folder in a skill', 'a skill that is a link'])('is %s, and nothing in the skill is read', async (kind) => {
    addSkill(join(tmp, 'outside'), 'bad');
    if (kind === 'a skill that is a link') {
      mkdirSync(machineRoot(), { recursive: true });
      symlinkSync(join(tmp, 'outside', 'bad'), join(machineRoot(), 'bad'), 'junction');
    } else {
      addSkill(machineRoot(), 'bad');
      symlinkSync(join(tmp, 'outside'), join(machineRoot(), 'bad', 'more'), 'junction');
    }
    expect(await problemsOf()).toEqual(one('bad', /link/));
    expect(opened).toEqual([]);
  });

  it.each([['skills'], ['library']])('is a library whose %s folder is a link, and nothing in it is read', async (part) => {
    const outside = join(tmp, 'outside');
    addSkill(part === 'skills' ? outside : join(outside, 'skills'), 'a');
    const link = part === 'skills' ? machineRoot() : dirname(machineRoot());
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(outside, link, 'junction');
    const lib = library();
    expect(await lib.list(null)).toEqual({ ...EMPTY, problems: [{ folder: machineRoot(), problem: expect.stringMatching(/link/) as string }] });
    expect(await lib.find(null, 'a')).toBeNull();
    expect(opened).toEqual([]);
  });

  it("is a project's linked .agents folder", async () => {
    addSkill(join(tmp, 'outside', 'skills'), 'a');
    symlinkSync(join(tmp, 'outside'), join(project, '.agents'), 'junction');
    expect(await library().list(project)).toEqual({ ...EMPTY, problems: [{ folder: projectRoot(), problem: expect.stringMatching(/link/) as string }] });
    expect(opened).toEqual([]);
  });

  it("offers none of a project's skills when they can't all be checked", async () => {
    addSkill(projectRoot(), 'a');
    for (let i = 0; i <= SKILL_LIMITS.entries; i++) put(join(projectRoot(), 'huge', `${i}`), '');
    const { skills, notAllowed, problems } = await library().list(project);
    expect([skills, notAllowed]).toEqual([[], null]);
    expect(problems.map((p) => p.folder)).toEqual([join(projectRoot(), 'huge'), projectRoot()]);
    expect(problems[1]!.problem).toMatch(/"huge".*too many files/);
  });

  it('names a hidden folder that stops them being checked, and why', async () => {
    addSkill(projectRoot(), 'a');
    put(join(projectRoot(), '.deep', ...Array.from({ length: SKILL_LIMITS.depth + 1 }, () => 'd'), 'x'), '');
    const { skills, notAllowed, problems } = await library().list(project);
    expect([skills, notAllowed]).toEqual([[], null]);
    expect(problems).toEqual([{ folder: projectRoot(), problem: expect.stringMatching(/"\.deep".*too deep/) as string }]);
  });

  it('is a file where the library should be', async () => {
    put(machineRoot(), 'x');
    expect(await library().list(null)).toEqual({ ...EMPTY, problems: [{ folder: machineRoot(), problem: expect.stringMatching(/folder/) as string }] });
  });
});
