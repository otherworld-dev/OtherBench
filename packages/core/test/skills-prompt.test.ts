import { describe, expect, it } from 'vitest';
import { engineSkillNote, SKILLS_PROMPT_LIMIT, skillsPrompt, type Skill } from '../src/domain/skills.js';

const skill = (name: string, over: Partial<Skill> = {}): Skill => ({ name, description: `About ${name}.`, license: null, level: 'machine', folder: `/lib/${name}`, hash: 'h', ...over });

describe('skillsPrompt', () => {
  it('lists each skill on a line, the project ones first', () => {
    expect(skillsPrompt([skill('a'), skill('z', { level: 'project' })])).toEqual({
      text: '# Skills\nBefore a task a skill covers, load it with load_skill and follow it.\n\n- z: About z.\n- a: About a.',
      leftOut: [],
    });
    expect(skillsPrompt([])).toEqual({ text: '', leftOut: [] });
  });

  it('leaves out whole lines over the limit, and says how many last', () => {
    const many = Array.from({ length: 100 }, (_, i) => skill(`s${i}`, { description: 'd'.repeat(500) }));
    const { text, leftOut } = skillsPrompt([...many, skill('own', { level: 'project' })]);
    expect(text.length).toBeLessThanOrEqual(SKILLS_PROMPT_LIMIT);
    expect(text.length).toBeGreaterThan(SKILLS_PROMPT_LIMIT - 600);
    const lines = text.split('\n').slice(3);
    expect(lines[0]).toBe('- own: About own.');
    for (const line of lines.slice(1, -1)) expect(line).toMatch(/^- s\d+: d{500}$/);
    expect(lines.length - 1 + leftOut.length).toBe(101);
    expect(lines.at(-1)).toContain(`${leftOut.length} more skills`);
    expect(leftOut).toContain('s99');
    expect(leftOut).not.toContain('own');
  });

  it('never goes over a smaller limit, nor over its own', () => {
    const three = [skill('a'), skill('b', { description: 'x'.repeat(300) }), skill('c')];
    for (let limit = 0; limit < 500; limit++) {
      const { text, leftOut } = skillsPrompt(three, limit);
      expect(text.length).toBeLessThanOrEqual(limit);
      // Nothing to offer is no block at all.
      expect(text === '').toBe(leftOut.length === 3);
    }
    const many = Array.from({ length: 30 }, (_, i) => skill(`s${i}`, { description: 'd'.repeat(1000) }));
    expect(skillsPrompt(many, 1_000_000).text.length).toBeLessThanOrEqual(SKILLS_PROMPT_LIMIT);
  });
});

describe('engineSkillNote', () => {
  const ALONE = "You can't start helpers here: work through the steps in order yourself.";

  it('names each tool only when it is offered', () => {
    const all = engineSkillNote(new Set(['run_command', 'ask_user', 'subagent']));
    for (const name of ['run_command', 'ask_user', 'subagent']) expect(all).toContain(name);
    expect(all).not.toContain(ALONE);
    const none = engineSkillNote(new Set(['read_file']));
    expect(none).not.toMatch(/run_command|ask_user|subagent/);
    expect(none).toContain(ALONE);
  });

  it('is word for word what it was for an engine without a shell of its own', () => {
    expect(engineSkillNote(new Set(['run_command', 'ask_user', 'subagent']))).toBe('The skill may name tools you know under other names. To run a command, use run_command. To ask the user, use ask_user. To start a helper, use subagent.');
    expect(engineSkillNote(new Set())).toBe(`The skill may name tools you know under other names. You can't run commands here: tell the user which ones to run. To ask the user, ask in your reply. ${ALONE}`);
  });

  it("points an engine with a shell of its own at that, whatever it is offered", () => {
    for (const offered of [new Set<string>(), new Set(['run_command'])]) {
      expect(engineSkillNote(offered, true)).toContain('To run a command, use your own shell.');
      expect(engineSkillNote(offered, true)).not.toMatch(/run_command|can't run commands/);
    }
  });
});
