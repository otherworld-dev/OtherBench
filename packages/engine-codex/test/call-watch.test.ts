import { describe, expect, it } from 'vitest';
import { CallWatch, Checks } from '../src/call-watch.js';
import type { CheckedCall } from '../src/hook-gate.js';
import type { ServerNotification } from '../src/protocol/ServerNotification.js';

const allowed = (toolName: string): CheckedCall => ({ toolName, cwd: 'E:/ws', command: toolName === 'Bash' ? 'go' : null, refused: null });
const refused = (toolName: string): CheckedCall => ({ ...allowed(toolName), refused: 'No.' });
const ITEMS: Record<string, object> = {
  Bash: { type: 'commandExecution', command: 'go' },
  apply_patch: { type: 'fileChange', changes: [] },
  view_image: { type: 'imageView', path: 'a.png' },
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

  it.each(['webSearch', 'dynamicToolCall', 'collabAgentToolCall', 'subAgentActivity', 'imageGeneration', 'somethingNew'])('%s never passes', (type) => {
    expect(watched(['a', allowed('Bash')]).look(item('a', { type }))).not.toBeNull();
  });

  it.each(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction', 'hookPrompt'])('%s is no call', (type) => {
    expect(watched().look(item('a', { type }))).toBeNull();
  });

  it('a patch inside a command has the command\'s id, and needs a patch check of its own, used once', () => {
    const watch = watched(['cmd', allowed('Bash')], ['p', allowed('apply_patch')], ['cmd', allowed('apply_patch')]);
    expect(watch.look(item('cmd', ITEMS.Bash!))).toBeNull();
    expect(watch.look(item('cmd', ITEMS.apply_patch!, 'item/started'))).toBeNull();
    expect(watch.look(item('cmd', ITEMS.apply_patch!))).toBeNull();
    expect(watched(['cmd', allowed('Bash')]).look(item('cmd', ITEMS.apply_patch!))).not.toBeNull();
    const twice = watched(['one', allowed('Bash')], ['two', allowed('Bash')], ['p', allowed('apply_patch')]);
    expect(twice.look(item('one', ITEMS.apply_patch!))).toBeNull();
    expect(twice.look(item('two', ITEMS.apply_patch!))).not.toBeNull();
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
});
