import { describe, expect, it } from 'vitest';
import { collectRules, IMPORT_DEPTH, importsOf, projectRulesPrompt, RULES_CHAR_LIMIT } from '../src/domain/project-rules.js';

const rules = (files: Record<string, string>, more: { globalRules?: string | null; leaveOutAgentsMd?: boolean } = {}) =>
  collectRules({ read: (p) => files[p] ?? null, globalRules: null, leaveOutAgentsMd: false, ...more });

/** AGENTS.md importing l1.md, which imports l2.md, and so on, `n` deep. */
const chainOf = (n: number): Record<string, string> =>
  Object.fromEntries([['AGENTS.md', 'level0 @l1.md'], ...Array.from({ length: n }, (_, i) => [`l${i + 1}.md`, `level${i + 1}${i + 1 < n ? ` @l${i + 2}.md` : ''}`])]);

describe('collectRules', () => {
  it('prefers AGENTS.md, with CLAUDE.local.md after it', () => expect(rules({ 'AGENTS.md': 'A', 'CLAUDE.md': '@AGENTS.md', 'CLAUDE.local.md': 'L' }).files).toEqual(['AGENTS.md', 'CLAUDE.local.md']));

  it('falls back in order', () => {
    expect(rules({ 'CLAUDE.md': 'C', '.claude/CLAUDE.md': 'D' }).files).toEqual(['CLAUDE.md']);
    expect(rules({ '.claude/CLAUDE.md': 'D' }).files).toEqual(['.claude/CLAUDE.md']);
    // A blank file holds no rules, so it doesn't hide the next one.
    expect(rules({ 'AGENTS.md': ' \n', 'CLAUDE.md': 'C' }).files).toEqual(['CLAUDE.md']);
    // Only a pointer to an AGENTS.md that isn't there: never the rules itself.
    expect(rules({ 'CLAUDE.md': '@AGENTS.md\n', '.claude/CLAUDE.md': 'D' }).files).toEqual(['.claude/CLAUDE.md']);
    expect(rules({ '.claude/CLAUDE.md': '@../AGENTS.md' })).toMatchObject({ text: '', files: [] });
    // This one points to .claude/AGENTS.md, which nothing else reads.
    expect(rules({ '.claude/CLAUDE.md': '@AGENTS.md', '.claude/AGENTS.md': 'E' }).files).toEqual(['.claude/CLAUDE.md', '.claude/AGENTS.md']);
  });

  it('includes identical text once', () => {
    expect(rules({ 'AGENTS.md': 'same', 'CLAUDE.local.md': 'same' }).text.match(/same/g)).toHaveLength(1);
    expect(rules({ 'AGENTS.md': 'same\r\ntext\r\n' }, { globalRules: 'same\ntext' }).text.match(/same/g)).toHaveLength(1);
  });

  it('follows imports inside the folder only, 5 deep, and never loops', () => {
    expect(rules({ 'AGENTS.md': 'see @docs/a.md and @../out.md', 'docs/a.md': 'IN @../AGENTS.md' }).text).toContain('IN');
    expect(rules(chainOf(7)).text).toContain('level5');
    expect(rules(chainOf(7)).text).not.toContain('level6');
  });

  it('resolves an import against the file that names it', () => {
    expect(rules({ '.claude/CLAUDE.md': '@../docs/a.md', 'docs/a.md': '@b.md', 'docs/b.md': 'B', 'b.md': 'WRONG' }).files).toEqual(['.claude/CLAUDE.md', 'docs/a.md', 'docs/b.md']);
  });

  it('follows the imports of a file met first too deep and again nearer the top', () => {
    const files = { ...chainOf(5), 'l5.md': 'level5 @deep.md', 'deep.md': 'DEEP', 'CLAUDE.local.md': '@l5.md' };
    const r = rules(files);
    expect(r.text.match(/level5/g)).toHaveLength(1);
    expect(r.text).toContain('DEEP');
    expect(r.skipped).toEqual([]);
  });

  it('names what it skipped: too deep, or a document outside the folder, but not a mention that is no file', () => {
    expect(IMPORT_DEPTH).toBe(5);
    expect(rules(chainOf(7)).skipped).toEqual(['l6.md']);
    expect(rules({ 'AGENTS.md': 'ask @name about @types/node, @/lib/x.ts and @gone.md, see @../out.md and @~/home.md' }).skipped).toEqual(['../out.md', '~/home.md']);
  });

  it('only asks whether an import past the depth limit is there, never for its text', () => {
    const files = { ...chainOf(7), 'l5.md': 'level5 @l6.md @gone.md' };
    const asked: [string, boolean][] = [];
    const r = collectRules({ read: (p, onlyCheck) => (asked.push([p, onlyCheck === true]), files[p as keyof typeof files] ?? null), globalRules: null, leaveOutAgentsMd: false });
    expect(asked.filter(([, onlyCheck]) => onlyCheck).map(([p]) => p)).toEqual(['l6.md', 'gone.md']);
    expect(asked).not.toContainEqual(['l6.md', false]);
    expect(r.skipped).toEqual(['l6.md']);
  });

  it('leaves AGENTS.md to Codex', () => {
    expect(rules({ 'AGENTS.md': 'A', 'CLAUDE.local.md': 'L' }, { leaveOutAgentsMd: true }).files).toEqual(['CLAUDE.local.md']);
    const r = rules({ 'AGENTS.md': 'AGENTS-TEXT', 'CLAUDE.md': 'C', 'CLAUDE.local.md': 'L @AGENTS.md' }, { leaveOutAgentsMd: true });
    expect(r.files).toEqual(['CLAUDE.local.md']);
    expect(r.text).not.toContain('AGENTS-TEXT');
    expect(rules({ 'CLAUDE.md': 'C' }, { leaveOutAgentsMd: true }).files).toEqual(['CLAUDE.md']);
  });

  it('cuts at the limit and says so', () => {
    expect(rules({ 'AGENTS.md': 'x'.repeat(100_001) })).toMatchObject({ cut: true });
    expect(rules({ 'AGENTS.md': 'x'.repeat(RULES_CHAR_LIMIT) })).toMatchObject({ cut: false });
    const r = rules({ 'AGENTS.md': `@a.md ${'x'.repeat(60_000)}`, 'a.md': 'y'.repeat(60_000), 'CLAUDE.local.md': 'LOCAL' });
    expect(r.cut).toBe(true);
    expect(r.text.match(/[xy]/g)!.length).toBeLessThanOrEqual(RULES_CHAR_LIMIT);
    expect(r.text).not.toContain('LOCAL');
    // Never through the middle of a character stored as two.
    expect(rules({ 'AGENTS.md': `${'x'.repeat(RULES_CHAR_LIMIT - 1)}\u{1F600}` }).text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it('puts the global rules first and never follows their imports', () => {
    const r = rules({ 'AGENTS.md': 'PROJECT', 'x.md': 'MUST NOT APPEAR' }, { globalRules: 'GLOBAL @x.md' });
    expect(r.text.indexOf('GLOBAL')).toBeLessThan(r.text.indexOf('PROJECT'));
    expect(r.text).not.toContain('MUST NOT APPEAR');
    expect(r.files).toEqual(['AGENTS.md']);
    expect(r.skipped).toEqual(['~/.claude: x.md']);
  });

  it('gives nothing for a folder with no rules', () => expect(rules({})).toEqual({ text: '', files: [], cut: false, skipped: [] }));

  it('stops trying imports in a file that names thousands', () => {
    let reads = 0;
    const many = Array.from({ length: 5000 }, (_, i) => `@n${i}`).join(' ');
    collectRules({ read: (p) => (reads++, p === 'AGENTS.md' ? many : null), globalRules: null, leaveOutAgentsMd: false });
    expect(reads).toBeLessThan(600);
  });
});

describe('importsOf', () => {
  it('drops the punctuation after an import, however long the run', () => {
    expect(importsOf('see (@a.md), @b.md. and @c.md:')).toEqual(['b.md', 'c.md']);
    const started = Date.now();
    expect(importsOf(`@${'.'.repeat(300_000)}x`)).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('projectRulesPrompt', () => {
  it('heads the rules and points at the subfolders', () => {
    const prompt = projectRulesPrompt('RULE');
    expect(prompt).toMatch(/^# Project rules\n/);
    expect(prompt).toContain('A subfolder may have its own AGENTS.md or CLAUDE.md: read it before working there.');
    expect(prompt).toContain('RULE');
  });
});
