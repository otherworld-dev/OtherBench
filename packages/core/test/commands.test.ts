import { describe, expect, it } from 'vitest';
import { isProtectedAgentPath } from '../src/domain/agent-tools.js';
import { commandOf, fillCommand, filledLength, filledTextOf, parseCommandFile, RESERVED_COMMANDS, searchableTexts, typedCommand, typedTexts, type Command } from '../src/domain/commands.js';
import type { Part } from '../src/types/messages.js';

const cmd = (instructions: string, name = instructions.split(' ')[0]!.toLowerCase().replace('.', '')): Command => ({ name, description: 'd', argumentHint: '', instructions, level: 'machine' });
const file = (header: string, body = 'Do it.'): string => `---\n${header}\n---\n${body}`;

describe('fillCommand', () => {
  it('puts what was typed in place, as it is', () => {
    expect(fillCommand(cmd('Release $ARGUMENTS now'), 'v1.2 $& $ARGUMENTS')).toBe('[Command /release]\nRelease v1.2 $& $ARGUMENTS now');
  });
  it('adds it at the end when there is no place', () => {
    expect(fillCommand(cmd('Commit.'), 'only docs')).toBe('[Command /commit]\nCommit.\n\nonly docs');
  });
  it('adds nothing when nothing was typed', () => {
    expect(fillCommand(cmd('Commit.'), '')).toBe('[Command /commit]\nCommit.');
    expect(fillCommand(cmd('Release $ARGUMENTS now'), '')).toBe('[Command /release]\nRelease  now');
  });
  it('never starts with a slash, so Claude Code does not read it as its own', () => {
    expect(fillCommand(cmd('/compact', 'x'), '')).toBe('[Command /x]\n/compact');
    expect(fillCommand(cmd('$ARGUMENTS', 'x'), '/clear')).toBe('[Command /x]\n/clear');
  });
  it.each([['Commit.', ''], ['Commit.', 'a'], ['A $ARGUMENTS b $ARGUMENTS', 'xyz'], ['A $ARGUMENTS', '']])('knows the length of %j with %j beforehand', (text, args) => {
    expect(filledLength(cmd(text), args)).toBe(fillCommand(cmd(text), args).length);
  });
});

describe('parseCommandFile', () => {
  it('reads the description, the hint and the instructions', () => {
    expect(parseCommandFile('release', '\uFEFF' + file('description: "Release it"\r\nargument-hint: [version] # x', '\r\nRun a.\r\nRun b.\r\n'))).toEqual({
      name: 'release', description: 'Release it', argumentHint: '[version] # x', instructions: 'Run a.\nRun b.', level: 'machine',
    });
    expect(parseCommandFile('x', file('description: X'))).toMatchObject({ argumentHint: '' });
  });
  it('keeps the menu to one line each', () => {
    expect(parseCommandFile('x', file('description: >\n  One\n  two\u202E\nargument-hint: ' + 'a'.repeat(500)))).toMatchObject({ description: 'One two', argumentHint: expect.stringMatching(/^a{50,100}…?$/) as string });
  });
  it.each([
    ['Release', file('description: X'), 'name'],
    ['a/b', file('description: X'), 'name'],
    ['x', 'Just text', 'header'],
    ['x', file('argument-hint: y'), 'description'],
    ['x', file('description: X', '\n \n'), 'instructions'],
  ])('says what is wrong with %j %j', (name, text, about) => {
    expect(parseCommandFile(name, text)).toEqual({ problem: expect.stringContaining(about) as string });
  });
  it.each(RESERVED_COMMANDS)('never takes /%s', (name) => {
    expect(parseCommandFile(name, file('description: X'))).toHaveProperty('problem');
    expect(typedCommand(`/${name} x`)).toBeNull();
  });
});

describe('typedCommand', () => {
  it.each<[string, string, string]>([
    ['/release v1', 'release', 'v1'],
    [' /Release ', 'release', ''],
    ['/release\nline one\nline two', 'release', 'line one\nline two'],
  ])('%j', (text, name, args) => expect(typedCommand(text)).toEqual({ name, args }));
  it.each(['/etc/hosts is wrong', 'please /release', '/', '//x', '/superpowers:x', '/a.b', ''])('%j is no command', (text) => expect(typedCommand(text)).toBeNull());
});

describe('a message made from a command', () => {
  const part: Part = { type: 'text', text: '[Command /release]\nRelease v1 now', command: { name: 'release', args: 'v1' } };

  it('is told by its field alone, never by its words', () => {
    const typed: Part = { type: 'text', text: '[Command /release]\nRelease v1 now' };
    expect(commandOf(part)).toEqual({ name: 'release', args: 'v1' });
    expect(commandOf(typed)).toBeNull();
    expect(typedTexts([typed])).toEqual([typed.text]);
    for (const command of [null, 'release', { name: 'release' }, { name: '../x', args: '' }, { name: 'release', args: 1 }]) expect(commandOf({ ...typed, command } as unknown as Part)).toBeNull();
  });
  it('reads as it was typed, and is found by that and by what was sent', () => {
    expect(typedTexts([part, { type: 'text', text: 'b' }])).toEqual(['/release v1', 'b']);
    expect(typedTexts([{ ...part, command: { name: 'release', args: '' } }])).toEqual(['/release']);
    expect(filledTextOf(part)).toBe('Release v1 now');
    expect(searchableTexts([part]).join('\n')).toBe('/release v1\nRelease v1 now');
  });
});

it('a project’s commands are setup files, which ask before they are changed', () => {
  for (const path of ['.agents/commands', '.agents/commands/release.md', '.Agents/Commands/release.md', 'sub/.agents/commands/x.md']) expect(isProtectedAgentPath(path), path).toBe(true);
});
