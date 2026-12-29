import { describe, expect, it } from 'vitest';
import { readableText } from '../src/domain/card-text.js';
import { checkCommandDraft, CLAUDE_COMMAND_NAMES, commandFileText, commandNameProblem, MAX_COMMAND_FILE_BYTES, parseCommandFile, RESERVED_COMMANDS } from '../src/domain/commands.js';
import { PermissionBroker } from '../src/domain/permissions.js';
import { PROPOSE_COMMAND_TOOL } from '../src/domain/propose-command.js';
import { askReplyProblem } from '../src/domain/thread-tools.js';
import type { ToolContext, ToolSpec } from '../src/ports/tool-provider.js';
import { InMemoryStore } from '../src/testing/fakes.js';
import type { ToolPolicy } from '../src/types/config.js';
import type { AskInput } from '../src/types/thread.js';

const draft = { name: 'release', description: 'Make a release', argumentHint: '[version]', instructions: 'Release $ARGUMENTS.' };

describe('commandNameProblem', () => {
  it.each(['release', 'a', 'v2-notes', 'init'])('%s may be used', (name) => expect(commandNameProblem(name)).toBeNull());
  it.each([...RESERVED_COMMANDS])('/%s is taken', (name) => expect(commandNameProblem(name)).toMatch(/already means something else/));
  it.each(['', 'Release', 'a b', '../x', 'a/b', '-x', 'a.b', 'x'.repeat(65)])('%j is not allowed', (name) => expect(commandNameProblem(name)).toMatch(/lower case letters, digits and hyphens/));
  it.each(['readme', 'con', 'nul', 'com1', 'lpt9'])('%s can be no file here', (name) => expect(commandNameProblem(name)).toMatch(/can't be used/));
});

describe('checkCommandDraft', () => {
  it('gives it clean: one line each, line ends as \\n, no space around', () => {
    expect(checkCommandDraft({ ...draft, description: ' Make\r\na  release\u202e ', instructions: '\r\nOne\r\nTwo\r' })).toEqual({ ...draft, description: 'Make a release', instructions: 'One\nTwo' });
  });
  it.each<[Partial<typeof draft>, RegExp]>([
    [{ name: 'clear' }, /already means something else/],
    [{ description: ' ' }, /description/],
    [{ description: 'x'.repeat(1025) }, /1024/],
    [{ argumentHint: 'x'.repeat(101) }, /100/],
    [{ instructions: ' \n' }, /instructions/],
    [{ instructions: 'a\0b' }, /can't be saved/],
    [{ instructions: 'a\ud800b' }, /can't be saved/],
    [{ instructions: 'é'.repeat(MAX_COMMAND_FILE_BYTES / 2) }, /100 KB/],
  ])('refuses %j', (change, why) => expect(checkCommandDraft({ ...draft, ...change })).toEqual({ problem: expect.stringMatching(why) }));
  it('refuses what is no text', () => {
    expect(checkCommandDraft({ ...draft, instructions: 5 })).toEqual({ problem: expect.any(String) });
  });
});

describe('commandFileText', () => {
  it.each([
    draft,
    { ...draft, argumentHint: '' },
    { ...draft, description: 'Say "hi" to C:\\new # not a comment: yes', argumentHint: "it's | \\" },
    { ...draft, description: '> folded', instructions: '---\nname: x\n---\nrest' },
  ])('is read back as it was: %j', (one) => {
    expect(parseCommandFile(one.name, commandFileText(one))).toEqual({ ...one, level: 'machine' });
  });
  it('keeps the other lines of a header, and only those', () => {
    const was = '---\r\nallowed-tools: Bash(git:*)\r\ndescription: >\r\n  Old\r\n  words\r\n# mine\r\nargument-hint: "[x]"\r\nmodel:\r\n  opus\r\n---\r\nOld text';
    expect(commandFileText(draft, was)).toBe('---\ndescription: "Make a release"\nargument-hint: "[version]"\nallowed-tools: Bash(git:*)\n# mine\nmodel:\n  opus\n---\nRelease $ARGUMENTS.\n');
  });
});

it('knows the names of Claude Code’s own commands', () => {
  for (const name of ['init', 'review', 'code-review', 'context']) expect(CLAUDE_COMMAND_NAMES).toContain(name);
});

it('readableText shows what is hidden', () => {
  expect(readableText('\ufeffa\r\nb\u202ec \u2764\ufe0f')).toBe('a\nb<U+202E>c \u2764');
});

it('a command card is saved or put away, nothing else', () => {
  const ask: AskInput = { kind: 'command', toolName: PROPOSE_COMMAND_TOOL, ...draft, replaces: null, claudeToo: false };
  expect(askReplyProblem(ask, { approve: true })).toBeNull();
  expect(askReplyProblem(ask, { declined: true })).toBeNull();
  for (const reply of [{ changes: 'x' }, { answers: ['x'] }, { generate: { prompt: 'x', negativePrompt: null } }]) expect(askReplyProblem(ask, reply)).toMatch(/command/);
});

describe('the broker and propose_command', () => {
  const spec: ToolSpec = { name: PROPOSE_COMMAND_TOOL, description: '', parameters: {}, risk: 'mutate', source: 'thread', execute: async () => null };
  const broker = new PermissionBroker(new InMemoryStore());
  const decide = (over: Partial<ToolContext> = {}, policy: Partial<ToolPolicy> = {}) =>
    broker.decide(spec, draft, { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...policy }, { chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot: null, signal: new AbortController().signal, ...over });
  const tag = { callId: 'c', label: 'x', parentProfileId: 'p' };

  it('lets it raise its own card, in either approval mode', () => {
    expect(decide()).toMatchObject({ kind: 'allow' });
    expect(decide({}, { approvalMode: 'always_ask' })).toMatchObject({ kind: 'allow' });
  });
  it.each<[string, Partial<ToolContext>]>([
    ['a sub-agent', { subagent: tag }],
    ['a Claude Code helper', { shownSubagent: tag }],
    ['an unattended run', { unattended: true }],
    ['a job', { job: true }],
    ['a guided chat', { guided: { tools: [PROPOSE_COMMAND_TOOL] } }],
    ['a reply whose plan waits', { plan: { approved: false, approve: () => undefined } }],
  ])('refuses %s', (_, over) => expect(decide(over)).toMatchObject({ kind: 'deny' }));
});
