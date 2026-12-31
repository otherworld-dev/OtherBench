import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CallWatch, Checks } from '../src/call-watch.js';
import type { CheckedCall } from '../src/hook-gate.js';
import type { ServerNotification } from '../src/protocol/ServerNotification.js';

const allowed = (toolName: string): CheckedCall => ({ toolName, cwd: 'E:/ws', command: toolName === 'Bash' ? 'go' : null, refused: null, parentToolUseId: null, paths: toolName === 'apply_patch' ? [] : null });
const refused = (toolName: string): CheckedCall => ({ ...allowed(toolName), refused: 'No.', paths: null });
const ITEMS: Record<string, object> = {
  Bash: { type: 'commandExecution', command: 'go' },
  apply_patch: { type: 'fileChange', changes: [] },
  view_image: { type: 'imageView', path: 'a.png' },
  webrun: { type: 'webSearch', query: 'x', action: null, results: null },
  mcp__s__t: { type: 'mcpToolCall', server: 's', tool: 't', arguments: { a: 1 } },
};
const item = (id: string, it: object, method = 'item/completed') => ({ method, params: { threadId: 't', turnId: 'u', item: { id, ...it } } }) as unknown as ServerNotification;
const hook = (id: string, status: string, eventName = 'preToolUse') => ({ method: 'hook/completed', params: { threadId: 't', turnId: 'u', run: { id: `pre-tool-use:0:x:${id}`, status, eventName, entries: [] } } }) as unknown as ServerNotification;

function watched(...rows: [string, CheckedCall][]): CallWatch {
  const checks = new Checks();
  for (const [id, check] of rows) checks.set(id, check);
  return new CallWatch(checks);
}

describe('what Codex says it ran', () => {
  it.each(Object.keys(ITEMS))('%s passes when it was allowed under its id, and only then', (tool) => {
    expect(watched(['a', allowed(tool)]).look(item('a', ITEMS[tool]!))).toBeNull();
    expect(watched().look(item('a', ITEMS[tool]!, 'item/started'))).toMatchObject({ id: 'a', why: expect.stringContaining('had not checked') });
    expect(watched(['b', allowed(tool)]).look(item('a', ITEMS[tool]!))).not.toBeNull();
    expect(watched(['a', refused(tool)]).look(item('a', ITEMS[tool]!))).toMatchObject({ why: expect.stringContaining('had refused') });
    const other = tool === 'view_image' ? 'Bash' : 'view_image';
    expect(watched(['a', allowed(other)]).look(item('a', ITEMS[tool]!))).not.toBeNull();
  });

  it("another server's tool of the same name does not pass", () => {
    expect(watched(['a', allowed('mcp__s__t')]).look(item('a', { ...ITEMS.mcp__s__t, server: 'other' }))).not.toBeNull();
  });

  it.each(['dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity', 'imageGeneration', 'somethingNew'])('%s never passes', (type) => {
    expect(watched(['a', allowed('Bash')]).look(item('a', { type }))).not.toBeNull();
  });

  it.each(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction', 'hookPrompt'])('%s is no call', (type) => {
    expect(watched().look(item('a', { type }))).toBeNull();
  });

  it('a command whose patch was refused still ran by its own check, the patch did not', () => {
    const checks = new Checks();
    checks.set('cmd', allowed('Bash'));
    checks.set('p', refused('apply_patch'));
    checks.set('cmd', refused('apply_patch'));
    const watch = new CallWatch(checks);
    expect(watch.look(hook('cmd', 'completed'))).toBeNull();
    expect(watch.look(item('cmd', ITEMS.Bash!))).toBeNull();
    expect(watch.look(item('cmd', ITEMS.apply_patch!))).not.toBeNull();
    // Never allowed as a command: only its patch was asked about.
    expect(watched(['cmd', refused('apply_patch')]).look(item('cmd', ITEMS.Bash!))).not.toBeNull();
  });
});

describe('a patch', () => {
  let ws: string;
  beforeEach(() => void (ws = realpathSync.native(mkdtempSync(join(tmpdir(), 'ob-codex-watch-')))));
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  /** An allowed check for these files, made inside `parent`, or not known to be inside anything. */
  const patch = (names: string[], parent: string | null = null): CheckedCall => ({ ...allowed('apply_patch'), cwd: ws, parentToolUseId: parent, paths: names.map((name) => join(ws, name)) });
  const changes = (names: string[]) => ({ type: 'fileChange', changes: names.map((name) => ({ path: join(ws, name), kind: { type: 'add' }, diff: '' })) });
  const started = (id: string, ...names: string[]) => item(id, changes(names), 'item/started');
  const completed = (id: string, ...names: string[]) => item(id, changes(names));
  const HAD_NOT = { toolName: 'apply_patch', why: expect.stringContaining('had not checked') };

  it('passes under its own id for the files it was allowed for, once', () => {
    const watch = watched(['p', patch(['a', 'b'])]);
    expect(watch.look(started('p', 'b', 'a'))).toBeNull();
    expect(watch.look(started('p', 'b', 'a'))).toBeNull();
    expect(watch.look(completed('p', 'b', 'a'))).toBeNull();
    expect(watch.look(started('p', 'b', 'a'))).toMatchObject(HAD_NOT);
  });

  it.each([['another file', ['c']], ['one more', ['a', 'b', 'c']], ['one fewer', ['a']], ['none', []]])('does not when it changes %s', (_name, names) => {
    expect(watched(['p', patch(['a', 'b'])]).look(started('p', ...names))).toMatchObject({ why: expect.stringContaining('other files than') });
    const watch = watched(['p', patch(['a', 'b'])]);
    expect(watch.look(started('p', 'a', 'b'))).toBeNull();
    expect(watch.look(completed('p', ...names))).not.toBeNull();
    expect(watched(['cmd', allowed('Bash')], ['p', patch(['a', 'b'], 'cmd')]).look(started('cmd', ...names))).toMatchObject({ why: expect.stringContaining('other files than') });
  });

  it('counts where a file is moved to, and reads a name as Windows does', () => {
    const moved = (to: string) => item('p', { type: 'fileChange', changes: [{ path: join(ws, 'a'), kind: { type: 'update', move_path: join(ws, to) }, diff: '' }] });
    expect(watched(['p', patch(['a', 'b'])]).look(moved('b'))).toBeNull();
    expect(watched(['p', patch(['a', 'b'])]).look(moved('c'))).not.toBeNull();
    expect(watched(['p', patch(['a'])]).look(item('p', { type: 'fileChange', changes: [{ path: 'a', kind: { type: 'add' }, diff: '' }] }))).toBeNull();
    if (process.platform === 'win32') expect(watched(['p', patch(['Dir\\a'])]).look(started('p', 'dir/A'))).toBeNull();
  });

  it('is held to where a linked folder leads, also once what was there is gone', () => {
    mkdirSync(join(ws, 'real'));
    symlinkSync(join(ws, 'real'), join(ws, 'link'), 'junction');
    writeFileSync(join(ws, 'real', 'a'), '');
    const watch = watched(['p', patch(['real/a'])]);
    expect(watch.look(started('p', 'link/a'))).toBeNull();
    unlinkSync(join(ws, 'real', 'a'));
    expect(watch.look(completed('p', 'link/a'))).toBeNull();
    expect(watched(['p', patch(['link/a'])]).look(started('p', 'link/a'))).not.toBeNull();
  });

  it("inside a command has the command's id, and needs a check of its own made in that command", () => {
    const watch = watched(['cmd', allowed('Bash')], ['p', patch(['a'], 'cmd')]);
    expect(watch.look(item('cmd', ITEMS.Bash!, 'item/started'))).toBeNull();
    const begun = started('cmd', 'a');
    const ended = completed('cmd', 'a');
    expect(watch.look(begun)).toBeNull();
    expect(watch.look(ended)).toBeNull();
    // Told of as the call it is: the command goes on.
    for (const n of [begun, ended]) expect(watch.byCheck(n)).toMatchObject({ params: { item: { id: 'p', type: 'fileChange' } } });
    expect(watch.look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
    expect(watched(['cmd', allowed('Bash')]).look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
    expect(watched(['cmd', allowed('Bash')], ['p', patch(['a'], 'other')]).look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
    expect(watched(['p', patch(['a'], 'cmd')]).look(started('cmd', 'a'))).not.toBeNull();
    // The hook's record of it under the command's id is not a check of the command.
    expect(watched(['p', patch(['a'], 'cmd')], ['cmd', patch(['a'], 'cmd')]).look(started('cmd', 'a'))).not.toBeNull();
  });

  it('that ran under its own id leaves no check for one inside a command', () => {
    const watch = watched(['p', patch(['a'])], ['cmd', allowed('Bash')]);
    expect(watch.look(started('p', 'a'))).toBeNull();
    expect(watch.look(completed('p', 'a'))).toBeNull();
    expect(watch.look(item('cmd', ITEMS.Bash!, 'item/started'))).toBeNull();
    expect(watch.look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
  });

  it('twice in one command needs two checks, and each is its own call', () => {
    const watch = watched(['cmd', allowed('Bash')], ['p', patch(['a'], 'cmd')], ['q', patch(['b'], 'cmd')]);
    const list = [started('cmd', 'b'), started('cmd', 'a'), completed('cmd', 'a'), completed('cmd', 'b')];
    expect(list.map((n) => watch.look(n))).toEqual([null, null, null, null]);
    expect(list.map((n) => (watch.byCheck(n).params as { item: { id: string } }).item.id)).toEqual(['q', 'p', 'p', 'q']);
    const same = watched(['cmd', allowed('Bash')], ['p', patch(['a'], 'cmd')]);
    expect(same.look(started('cmd', 'a'))).toBeNull();
    expect(same.look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
  });

  it('inside a command does not pass by a check that names no command, or another one', () => {
    expect(watched(['cmd', allowed('Bash')], ['p', patch(['a'])]).look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
    expect(watched(['p', patch(['a'])], ['cmd', allowed('Bash')]).look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
    expect(watched(['cmd', allowed('Bash')], ['p', { ...refused('apply_patch'), parentToolUseId: 'cmd' }], ['q', patch(['a'])]).look(started('cmd', 'a'))).toMatchObject(HAD_NOT);
    expect(watched(['cmd', allowed('Bash')], ['p', patch(['b'], 'cmd')], ['q', patch(['a'])]).look(started('cmd', 'a'))).toMatchObject({ why: expect.stringContaining('other files than') });
  });
});

describe('the check itself', () => {
  it('passes when it ran and allowed, or refused', () => {
    expect(watched(['a', allowed('Bash')]).look(hook('a', 'completed'))).toBeNull();
    expect(watched(['a', refused('Bash')]).look(hook('a', 'blocked'))).toBeNull();
  });

  it.each(['failed', 'stopped'])('stops the reply when it %s', (status) => {
    expect(watched(['a', allowed('Bash')]).look(hook('a', status))).toMatchObject({ kind: 'hook', why: expect.stringContaining('check') });
  });

  it('stops the reply when it says it ran and OtherBench was never asked, or had said no', () => {
    expect(watched().look(hook('a', 'completed'))).not.toBeNull();
    expect(watched(['a', refused('Bash')]).look(hook('a', 'completed'))).not.toBeNull();
    expect(watched().look(hook('a', 'blocked'))).not.toBeNull();
  });

  it('stops the reply for a hook of another kind', () => {
    expect(watched(['a', allowed('Bash')]).look(hook('a', 'completed', 'stop'))).not.toBeNull();
  });
});

describe('typed input', () => {
  const typed = (stdin: string) => ({ method: 'item/commandExecution/terminalInteraction', params: { threadId: 't', turnId: 'u', itemId: 'a', processId: '1', stdin } }) as ServerNotification;
  it('stops the reply; waiting for output does not', () => {
    const watch = watched(['a', allowed('Bash')]);
    expect(watch.look(typed(''))).toBeNull();
    expect(watch.look(typed('y\n'))).toMatchObject({ why: expect.stringContaining('typed') });
  });
  it('lets Codex stop its own command with Ctrl+C, and nothing sent along with it', () => {
    const watch = watched(['a', allowed('Bash')]);
    expect(watch.look(typed('\u0003'))).toBeNull();
    for (const more of ['\u0003y\n', 'y\u0003', '\u0003\n', '\u0004', '\u001a', '\n']) expect(watch.look(typed(more))).toMatchObject({ why: expect.stringContaining('typed') });
  });
});
