import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Skill, SkillList } from '@otherbench/core/domain/skills.js';
import { createTurnSkills } from '../../src/library/turn-skills.js';

const skill = (name: string): Skill => ({ name, description: 'd', license: null, level: 'machine', folder: `/${name}`, hash: 'h' });
const listOf = (...names: string[]): SkillList => ({ skills: names.map(skill), notAllowed: { folder: '/p', names: ['waiting'], hash: 'h' }, problems: [{ folder: '/x', problem: 'bad' }] });
afterEach(() => vi.restoreAllMocks());

const NO_TIME = "The skills couldn't be read in time, so this reply was written without them.";
describe('createTurnSkills', () => {
  it("gives the library's skills but those switched off", async () => {
    const skills = createTurnSkills({ list: async () => listOf('a', 'b') });
    expect((await skills('/ws', ['b'])).skills.map((s) => s.name)).toEqual(['a']);
    const all = await skills(null, []);
    expect(all.skills.map((s) => s.name)).toEqual(['a', 'b']);
    expect(all.problem).toBeNull();
  });

  it('goes on without them, and logs it, when the list fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await createTurnSkills({ list: async () => Promise.reject(new Error('disk gone')) })('/ws', [])).toEqual({ skills: [], problem: NO_TIME });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('does not wait on a slow disk, nor start a second look while the first is still going', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let done!: (list: SkillList) => void;
    const list = vi.fn(() => new Promise<SkillList>((resolve) => (done = resolve)));
    const skills = createTurnSkills({ list }, 20);
    expect(await skills('/ws', [])).toEqual({ skills: [], problem: NO_TIME });
    expect(await skills('/ws', [])).toEqual({ skills: [], problem: NO_TIME });
    expect(list).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(2);
    done(listOf('a'));
    await new Promise((r) => setTimeout(r, 0));
    const next = skills('/ws', []);
    expect(list).toHaveBeenCalledTimes(2);
    done(listOf('b'));
    expect((await next).skills.map((s) => s.name)).toEqual(['b']);
  });
});
