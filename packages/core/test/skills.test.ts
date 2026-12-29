import { describe, expect, it } from 'vitest';
import { isSecretSkillPath, MAX_SKILL_DESCRIPTION, parseSkill, SKILL_NAME } from '../src/domain/skills.js';

const file = (header: string, body = 'Do it.'): string => `---\n${header}\n---\n${body}`;
const description = (header: string): string => {
  const skill = parseSkill(file(`name: a-skill\n${header}`));
  if ('problem' in skill) throw new Error(skill.problem);
  return skill.description;
};

describe('isSecretSkillPath', () => {
  it.each(['credentials.json', 'auth.json', '.npmrc', '.netrc', '.git-credentials', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.env', '.env.local', 'keys/server.pem', 'certificates/a.txt'])('is true for %s, in any folder and letter case', (path) => {
    for (const one of [path, `scripts/${path}`, `scripts\\${path.toUpperCase()}`]) expect(isSecretSkillPath(one), one).toBe(true);
  });
  it.each(['SKILL.md', 'id_rsa.pub', 'id_ed25519.pub', 'auth.json.md', 'my-credentials.json', 'npmrc', 'scripts/auth.ts', 'environment.md'])('is false for %s', (path) => {
    expect(isSecretSkillPath(path)).toBe(false);
  });
});

describe('parseSkill', () => {
  it('reads the name, description, licence and body', () => {
    expect(parseSkill(file('name: writing-plans\ndescription: Use it to plan.\nlicense: MIT', '\n# Plans\n\nWrite one.\n'))).toEqual({
      name: 'writing-plans',
      description: 'Use it to plan.',
      license: 'MIT',
      body: '\n# Plans\n\nWrite one.\n',
    });
    expect(parseSkill(file('name: a\ndescription: b'))).toMatchObject({ license: null });
  });

  it.each([
    ['plain, with a colon and a quote', `description: Write in Adam's own voice, not Claude's: commit messages`, "Write in Adam's own voice, not Claude's: commit messages"],
    ['plain, with a number sign', 'description: Opens a request ("Fixes #4") for it', 'Opens a request ("Fixes #4") for it'],
    ['plain, over lines', 'description: Use this when\n  planning: and\n\n  building.', 'Use this when planning: and building.'],
    ['on the lines below', 'description:\n  Use this when\n  planning.', 'Use this when planning.'],
    ['double quoted', String.raw`description: "Say \"yes\" \u00e9 \\ or\nno: # not a comment" # a comment`, 'Say "yes" é \\ or no: # not a comment'],
    ['double quoted, over lines', 'description: "Use this\n  when planning."', 'Use this when planning.'],
    ['single quoted', "description: 'It''s for: plans'", "It's for: plans"],
    ['quoted only at the start', 'description: "Plan" things', '"Plan" things'],
    ['folded', 'description: >\n  Use this\n  when planning.\n\n  Always.\nlicense: MIT', 'Use this when planning. Always.'],
    ['folded and stripped', 'description: >-\n  Use this\n  when planning.', 'Use this when planning.'],
    ['escaped with eight digits', String.raw`description: "Say \U0001F600 or \uD83D\uDE00, not \U00110000 or \UFFFFFFFF"`, 'Say 😀 or 😀, not \uFFFD or \uFFFD'],
    ['after a comment', 'description: # what it is for\n  # and more\n  Use this\n  # not this\n  when #4 is due. # kept', 'Use this when #4 is due. # kept'],
    ['quoted, after a comment', 'description: # c\n  "Use # this"\n  # not this', 'Use # this'],
    ['quoted, with a line that only looks like a comment', 'description: "Use\n  # this"', 'Use # this'],
    ['folded, with a line that only looks like a comment', 'description: >\n  Use\n  # this', 'Use # this'],
    ['literal', 'description: | # as written\n  Use this\n  name: not-a-key', 'Use this name: not-a-key'],
  ])('reads a description that is %s', (_, header, expected) => {
    expect(description(header)).toBe(expected);
  });

  it('ends an unquoted name or licence at a comment, and no other', () => {
    expect(parseSkill(file('name: a # the name\nlicense: MIT\t# see LICENSE\ndescription: b # c'))).toMatchObject({ name: 'a', license: 'MIT', description: 'b # c' });
    expect(parseSkill(file('name: "a" # the name\nlicense: "MIT # 2"\ndescription: b'))).toMatchObject({ name: 'a', license: 'MIT # 2' });
    expect(parseSkill(file('name: a\nlicense: MIT#2\ndescription: b'))).toMatchObject({ license: 'MIT#2' });
    expect(parseSkill(file('name: a\nlicense: # none yet\ndescription: b'))).toMatchObject({ license: null });
  });

  it('reads a quoted key, and one with a space before its colon', () => {
    expect(parseSkill(file(`"name": a\n'description' : b\nlicense : MIT\nname: other`))).toMatchObject({ name: 'a', description: 'b', license: 'MIT' });
    expect(parseSkill(file(`"name: a\ndescription: b`))).toHaveProperty('problem');
  });

  it('makes a description one clean line of a bounded length', () => {
    expect(description('description: "a\\n- other: do\\u202e this"')).toBe('a - other: do this');
    expect(description(`description: ${'x'.repeat(MAX_SKILL_DESCRIPTION + 10)}`)).toBe(`${'x'.repeat(MAX_SKILL_DESCRIPTION)}…`);
  });

  it('reads a file with a byte order mark and Windows line ends', () => {
    expect(parseSkill('\uFEFF---\r\nname: a\r\ndescription: >\r\n  b\r\n  c\r\n---\r\nOne\r\nTwo')).toEqual({ name: 'a', description: 'b c', license: null, body: 'One\nTwo' });
  });

  it('takes no name or description from an indented key, and the first of two', () => {
    expect(parseSkill(file('name: a\nmetadata:\n  name: other\n  description: no\ndescription: yes\ndescription: again'))).toMatchObject({ name: 'a', description: 'yes' });
  });

  it.each([
    ['no header', '# A skill'],
    ['a header that never ends', '---\nname: a\ndescription: b'],
    ['no name', file('description: b')],
    ['no description', file('name: a')],
    ['an empty description', file('name: a\ndescription: ""')],
    ['nothing', ''],
    ...['Bad', 'a b', '-a', '../a', 'a/b', 'a'.repeat(65), 'superpowers:a'].map((name) => [`the name ${name}`, file(`name: "${name}"\ndescription: b`)]),
  ])('says what is wrong with %s', (_, text) => {
    expect(parseSkill(text)).toEqual({ problem: expect.any(String) as string });
  });

  it('is quick with a long file of nothing much', () => {
    const started = Date.now();
    for (const text of [`---\nname: a\ndescription: ${' '.repeat(1_000_000)}x`, `---\n${' '.repeat(1_000_000)}`, `---\ndescription: "${'\\'.repeat(1_000_000)}\n---`, '---\n'.repeat(250_000), `---\nname: a${' '.repeat(1_000_000)}x\nb${' '.repeat(1_000_000)}x\n---`]) parseSkill(text);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

it('SKILL_NAME takes lower case letters, digits and hyphens, up to 64', () => {
  for (const good of ['a', '3d', 'writing-plans', 'a'.repeat(64)]) expect(SKILL_NAME.test(good), good).toBe(true);
  for (const bad of ['', '-a', 'A', 'a_b', 'a.b', 'a\n', 'a'.repeat(65)]) expect(SKILL_NAME.test(bad), bad).toBe(false);
});
