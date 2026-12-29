import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Skill, SkillList } from '@otherbench/core/domain/skills.js';
import { createTurnSkills } from '../../src/library/turn-skills.js';

const skill = (name: string): Skill => ({ name, description: 'd', license: null, level: 'machine', folder: `/${name}`, hash: 'h' });
const listOf = (...names: string[]): SkillList => ({ skills: names.map(skill), notAllowed: { folder: '/p', names: ['waiting'], hash: 'h' }, problems: [{ folder: '/x', problem: 'bad' }] });
afterEach(() => vi.restoreAllMocks());

describe('createTurnSkills', () => {
  it("gives the library's skills but those switched off", async () => {
    const skills = createTurnSkills({ list: async () => listOf('a', 'b') });
    expect((await skills('/ws', ['b'])).map((s) => s.name)).toEqual(['a']);
    expect((await skills(null, [])).map((s) => s.name)).toEqual(['a', 'b']);
  });

  it('goes on without them, and logs it, when the list fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await createTurnSkills({ list: async () => Promise.reject(new Error('disk gone')) })('/ws', [])).toEqual([]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('does not wait on a slow disk, nor start a second look while the first is still going', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let done!: (list: SkillList) => void;
    const list = vi.fn(() => new Promise<SkillList>((resolve) => (done = resolve)));
    const skills = createTurnSkills({ list }, 20);
    expect(await skills('/ws', [])).toEqual([]);
    expect(await skills('/ws', [])).toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(2);
    done(listOf('a'));
    await new Promise((r) => setTimeout(r, 0));
    const next = skills('/ws', []);
    expect(list).toHaveBeenCalledTimes(2);
    done(listOf('b'));
    expect((await next).map((s) => s.name)).toEqual(['b']);
  });
});
