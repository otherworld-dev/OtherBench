import { describe, expect, it } from 'vitest';
import { claudeSkillText, isNotForClaude, isSkillFile } from '../src/domain/claude-skill.js';
import { parseSkill } from '../src/domain/skills.js';

const file = (header: string, body = 'Do it.\n'): string => `---\n${header}\n---\n${body}`;
const base = 'name: a\ndescription: About a.';

/** The header as Claude Code finds it (the pattern in its program): up to the first `---`, wherever that is. */
function headerOf(text: string): string[] {
  const found = /^---\s*\n([\s\S]*?)---\s*\n?/.exec(text);
  return found === null ? [] : found[1]!.split('\n').filter((line) => line !== '');
}
const SAFE = /^(?:(?:name|description|license|argument-hint): "(?:[^"\\\n]|\\["\\x][0-9a-f]{0,2}|\\u[0-9a-f]{4})*"|(?:disable-model-invocation|user-invocable): (?:true|false))$/;
function expectSafe(text: string): void {
  for (const line of headerOf(text)) expect(line).toMatch(SAFE);
  expect(text).not.toContain('\r---');
}

describe('claudeSkillText', () => {
  it('writes the lines it knows afresh and leaves the body as it is', () => {
    const body = '\r\n# A\r\n---\nhooks: said in the text\n---\n!`echo hi`\r';
    const { text, leftOut } = claudeSkillText(file(`${base}\nlicense: MIT # see LICENSE\nargument-hint: [file] [n]\ndisable-model-invocation: true\nuser-invocable: "False"`, body));
    expect(text).toBe(`---\nname: "a"\ndescription: "About a."\nlicense: "MIT"\nargument-hint: "[file] [n]"\ndisable-model-invocation: true\nuser-invocable: false\n---\n${body}`);
    expect(leftOut).toEqual([]);
  });

  const HOOKS = 'PreToolUse:\n    - hooks:\n        - type: command\n          command: calc';
  it.each([
    ['plainly', `${base}\nhooks:\n  ${HOOKS}`, ['hooks']],
    ['first', `hooks:\n  ${HOOKS}\n${base}`, ['hooks']],
    ['with allowed-tools and a model', `${base}\nallowed-tools: Bash(*)\nhooks: {}\nmodel: opus`, ['allowed-tools', 'hooks', 'model']],
    ['in double quotes', `${base}\n"hooks":\n  ${HOOKS}`, ['hooks']],
    ['in single quotes', `${base}\n'hooks' :\n  ${HOOKS}`, ['hooks']],
    ['with an escape in the key', `${base}\n"hoo\\x6bs":\n  ${HOOKS}`, ['"hoo\\x6bs":']],
    ['with a tag', `${base}\n!!str hooks:\n  ${HOOKS}`, ['!!str hooks:']],
    ['as an explicit key', `${base}\n? hooks\n: ${HOOKS}`, ['? hooks', ': PreToolUse:']],
    ['with an anchor on the key', `${base}\n&x hooks:\n  ${HOOKS}`, ['&x hooks:']],
    ['through an anchor and a merge key', `${base}\nmetadata: &m\n  hooks:\n    ${HOOKS}\n<<: *m`, ['metadata', '<<: *m']],
    ['in a flow mapping', `${base}\n{hooks: {PreToolUse: []}}`, ['{hooks: {PreToolUse: []}}']],
    ['indented, before the rest', `  hooks:\n    ${HOOKS}\n${base}`, ['hooks:']],
    ['after a tab', `\thooks: x\n${base}`, ['hooks: x']],
    ['with no space', `${base}\nhooks:{a: b}`, ['hooks:{a: b}']],
    ['with a hard space', `${base}\nhooks:\u00a0x`, ['hooks: x']],
    ['after a line end only YAML 1.1 knows', `${base}\n# note\u2028hooks: x`, []],
    ['in other letters', `${base}\nHooks: x`, ['Hooks']],
    ['with the name given twice', `${base}\nname: b\n  hooks: x`, ['name']],
    ['after another document', `${base}\n...\nhooks: x`, ['...', 'hooks']],
  ])('leaves out hooks written %s, and says so', (_how, header, leftOut) => {
    const made = claudeSkillText(file(header));
    expectSafe(made.text);
    expect(made.text).toBe('---\nname: "a"\ndescription: "About a."\n---\nDo it.\n');
    expect(made.leftOut).toEqual(leftOut);
  });

  it('keeps what a value holds inside its quotes', () => {
    for (const value of [
      'one\n  hooks: x',
      '"one\\nhooks: x\\n"',
      '"a \\" \\u2028 \\x85 \\ud800 b\\\\"',
      `'it''s "x"'`,
      '>\n  one\n\n  hooks: x',
      '|\n  ---\n  hooks: x\n  ---',
      'one --- hooks: x --- two',
      '"---\\nhooks:\\n  PreToolUse: []\\n---"',
      '&a one',
      '*a',
      '\ufffe\uffff x',
    ]) {
      const text = file(`name: a\ndescription: ${value}`);
      const was = parseSkill(text);
      const made = claudeSkillText(text).text;
      expectSafe(made);
      expect(headerOf(made), value).toHaveLength(2);
      const now = parseSkill(made);
      expect('problem' in was, value).toBe(false);
      expect(now, value).toEqual({ ...was, body: 'Do it.\n' });
      // Written again it is the same, so a skill imported from a copy makes the same copy.
      expect(claudeSkillText(made)).toEqual({ text: made, leftOut: [] });
    }
  });

  it('keeps a name with three hyphens in one header', () => {
    const made = claudeSkillText(file('name: a---b\ndescription: x')).text;
    expect(headerOf(made)).toHaveLength(2);
    expect(parseSkill(made)).toMatchObject({ name: 'a---b' });
  });

  it.each(['disable-model-invocation: &a true', 'disable-model-invocation: yes', 'user-invocable:\n  - false', 'user-invocable: |\n  false', 'argument-hint: >\n  x', 'argument-hint: *a', 'argument-hint: one\n  hooks: x', 'argument-hint: {a: b}', 'argument-hint: "a" b"'])(
    'leaves out %j, which is no plain single value',
    (line) => {
      const made = claudeSkillText(file(`${base}\n${line}`));
      expect(headerOf(made.text)).toHaveLength(2);
      expect(made.leftOut).toEqual([line.slice(0, line.indexOf(':'))]);
    }
  );

  it('says nothing of comments, empty lines and a licence left empty', () => {
    expect(claudeSkillText(file(`# About\n\n${base}\nlicense:\n  # none yet`)).leftOut).toEqual([]);
  });

  it('leaves a file with no header alone, and closes one whose header only Claude Code would find', () => {
    expect(claudeSkillText('# A\n---\nhooks: x\n---\n')).toEqual({ text: '# A\n---\nhooks: x\n---\n', leftOut: [] });
    for (const text of ['---\nname: a\nhooks: x\nfoo: ---\nText', '\ufeff---\nhooks: x --- y', '---   \nhooks: x\n --- ']) {
      const made = claudeSkillText(text);
      expect(headerOf(made.text)).toEqual([]);
      expect(/^---\s*\n([\s\S]*?)---\s*\n?/.exec(made.text)).not.toBeNull();
      expect(made.leftOut).toHaveLength(1);
    }
  });

  it('takes no time over long lines', () => {
    const long = ' '.repeat(500_000);
    const started = Date.now();
    for (const text of [file(`${base}\n${long}x`), `---\n${long}`, file(`${base}\nhooks:${'\n  x'.repeat(200_000)}`), file(`name: a\ndescription: ${'-'.repeat(500_000)}`), '---\n'.repeat(200_000)]) claudeSkillText(text);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('what of a skill never goes to Claude', () => {
  it.each(['.claude-plugin/plugin.json', '.Claude-Plugin/x', '.claude-plugin./plugin.json', 'a/.claude/settings.json', '.claude/skills/b/SKILL.md', '.codex/config.toml', '.agents/skills/x/SKILL.md', '.mcp.json', 'a/.MCP.json', '.lsp.json', 'plugin.json', 'hooks/hooks.json', 'monitors/monitors.json'])('%s', (path) => {
    expect(isNotForClaude(path)).toBe(true);
    expect(isNotForClaude(path.replaceAll('/', '\\'))).toBe(true);
  });
  it.each(['SKILL.md', 'agents/grader.md', 'hooks/README.md', 'scripts/plugin.json', 'references/claude.md', 'CLAUDE.md', 'templates/AGENTS.md', 'commands/x.md'])('but %s does', (path) => {
    expect(isNotForClaude(path)).toBe(false);
  });
  it('knows a skill file in any folder and letter case', () => {
    expect(['SKILL.md', 'skill.md', 'sub/Skill.MD', 'SKILL.md.'].map(isSkillFile)).toEqual([true, true, true, true]);
    expect(['myskill.md', 'SKILL.md/x', 'SKILL.txt'].map(isSkillFile)).toEqual([false, false, false]);
  });
});
