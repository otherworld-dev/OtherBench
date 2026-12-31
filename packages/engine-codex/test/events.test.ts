import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import { latestTodos, TODO_TOOL } from '@otherbench/core/domain/thread-tools.js';
import { estimateCost } from '@otherbench/core/types/usage.js';
import { CodexEventMapper, hookCallId, type EventSources } from '../src/events.js';
import type { CheckedCall } from '../src/hook-gate.js';
import { withoutTokens } from '../src/stderr-tail.js';
import type { ServerNotification } from '../src/protocol/ServerNotification.js';

const SHELL = process.platform === 'win32' ? 'PowerShell' : 'Bash';

/** The turns of a recording made with the real Codex (0.180.0), each with its thread's id. */
function recorded(name: 'allow' | 'deny' | 'steer'): { threadId: string; notifications: ServerNotification[] }[] {
  const threads = new Map<string, ServerNotification[]>();
  for (const line of readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), 'utf8').split('\n').filter(Boolean)) {
    const n = JSON.parse(line) as ServerNotification;
    const { threadId } = n.params as { threadId: string };
    threads.set(threadId, [...(threads.get(threadId) ?? []), n]);
  }
  return [...threads].map(([threadId, notifications]) => ({ threadId, notifications }));
}

const none: EventSources = { redact: withoutTokens, toolName: () => undefined, asked: () => undefined, checked: () => undefined, result: () => undefined, refusal: () => undefined };

function play(turn: { threadId: string; notifications: ServerNotification[] }, over: Partial<EventSources> = {}) {
  const mapper = new CodexEventMapper(turn.threadId, { ...none, ...over }, () => 5);
  return { mapper, events: turn.notifications.flatMap((n) => mapper.map(n)) };
}

/** What a reply shows, one entry per run of text and per call or result. */
function shown(events: EngineEvent[]): string[] {
  const out: string[] = [];
  let text = '';
  for (const event of events) {
    if (event.type === 'text-delta') text += event.text;
    if (event.type !== 'tool-call' && event.type !== 'tool-result') continue;
    if (text) out.push('text');
    text = '';
    out.push(`${event.type} ${event.name}${event.type === 'tool-result' && event.isError ? ' failed' : ''}`);
  }
  return text ? [...out, 'text'] : out;
}

const [command, patch, mcp] = recorded('allow');

describe('a recorded reply', () => {
  it('gives its text, calls and results in order', () => {
    expect(shown(play(command!).events)).toEqual(['text', `tool-call ${SHELL}`, `tool-result ${SHELL}`, 'text']);
    expect(shown(play(patch!).events)).toEqual(['text', `tool-call ${SHELL}`, `tool-result ${SHELL}`, 'tool-call apply_patch', 'tool-result apply_patch', `tool-call ${SHELL}`, `tool-result ${SHELL}`, 'text']);
    expect(shown(play(mcp!).events)).toEqual(['text', 'tool-call mcp__probe__slow_echo', 'tool-result mcp__probe__slow_echo failed', 'text']);
  });

  it('gives the text exactly once', () => {
    const { events } = play(command!);
    const said = command!.notifications.flatMap((n) => (n.method === 'item/completed' && n.params.item.type === 'agentMessage' ? [n.params.item.text] : []));
    expect(said).toHaveLength(2);
    expect(events.flatMap((e) => (e.type === 'text-delta' ? [e.text] : [])).join('')).toBe(said.join(''));
  });

  it('a command is the one that was run, without the shell around it, and its result is what it wrote', () => {
    const { events } = play(command!);
    expect(events).toContainEqual({ type: 'tool-call', id: expect.stringMatching(/^exec-/), name: SHELL, args: { command: 'Set-Content shell.txt hello\nGet-Content shell.txt' } });
    expect(events.find((e) => e.type === 'tool-result')).toMatchObject({ result: 'hello\r\n', isError: false });
  });

  it('a file change has its diff', () => {
    const { events } = play(patch!);
    const call = events.find((e) => e.type === 'tool-call' && e.name === 'apply_patch');
    expect(call).toMatchObject({ args: { changes: [{ path: expect.stringMatching(/a\.txt$/), kind: 'update', diff: '@@ -1 +1 @@\n-alpha\n+beta\n' }] } });
  });

  it('a failed MCP call says why', () => {
    const { events } = play(mcp!);
    expect(events.find((e) => e.type === 'tool-result')).toMatchObject({ isError: true, result: expect.stringContaining('requires approval') });
  });

  it("a call has the name and arguments it was approved with, and OtherBench's own tool its own name and raw result", () => {
    const raw = [{ type: 'image', data: 'x', mimeType: 'image/png' }];
    const own = play(mcp!, { toolName: (full) => (full === 'mcp__probe__slow_echo' ? 'generate_image' : undefined), result: () => raw });
    expect(own.events).toContainEqual({ type: 'tool-call', id: expect.any(String), name: 'generate_image', args: { text: 'hi' } });
    expect(own.events.find((e) => e.type === 'tool-result')).toMatchObject({ name: 'generate_image', result: raw, isError: false });
    const read = play(command!, { asked: () => ({ name: 'CodexRead', args: { command: 'x', path: 'a', paths: ['a'] } }) });
    expect(read.events).toContainEqual({ type: 'tool-call', id: expect.any(String), name: 'CodexRead', args: { command: 'x', path: 'a', paths: ['a'] } });
  });

  it('usage is the whole reply, with cached tokens inside the input and thinking apart from the output', () => {
    const usage = play(command!).mapper.usage();
    expect(usage).toEqual({ tokensIn: 22945, tokensOut: 70, tokensCached: 21014, tokensCacheWrite: 0, tokensReasoning: 0, contextTokens: 11528 });
    const prices = { priceInPer1m: 1, priceOutPer1m: 0, priceCachedPer1m: 0, currency: 'USD' };
    expect(estimateCost(usage, prices)).toBeCloseTo((22945 - 21014) / 1_000_000, 10);
  });

  it('usage of a later turn leaves out the turns before it', () => {
    const mapper = new CodexEventMapper('t', none);
    const count = (inputTokens: number, outputTokens: number, reasoningOutputTokens: number) => ({ totalTokens: 0, inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens });
    const update = (total: number, last: number, turnId = 'u') => mapper.map({ method: 'thread/tokenUsage/updated', params: { threadId: 't', turnId, tokenUsage: { total: count(total, total, 5), last: count(last, last, 5), modelContextWindow: null } } });
    // Told again on a resume, for the turn before.
    update(1000, 1000, 'before');
    mapper.map({ method: 'turn/started', params: { threadId: 't', turn: { id: 'u' } } } as ServerNotification);
    update(1100, 100);
    update(1100, 100);
    expect(mapper.usage()).toMatchObject({ tokensIn: 100, tokensOut: 95, tokensReasoning: 5, contextTokens: 100 });
  });

  it('a refused call is shown with its reason, though Codex reports no item for it', () => {
    const [refused] = recorded('deny');
    const checked: CheckedCall = { toolName: 'Bash', cwd: 'E:/ws', command: 'del x', refused: 'The user denied this tool call.', parentToolUseId: null, paths: null };
    const { events } = play(refused!, { checked: () => checked });
    expect(shown(events)).toEqual(['text', `tool-call ${SHELL}`, `tool-result ${SHELL} failed`, 'text']);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', args: { command: 'del x' } }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-result', result: 'The user denied this tool call.' }));
    expect(play(refused!).events).toContainEqual(expect.objectContaining({ type: 'tool-result', result: 'Blocked by the probe. Do not try another way.' }));
  });
});

describe('the parts a recording lacks', () => {
  const item = (method: 'item/started' | 'item/completed', it: object) => ({ method, params: { threadId: 't', turnId: 'u', item: it } }) as unknown as ServerNotification;
  const from = (...list: ServerNotification[]) => {
    const mapper = new CodexEventMapper('t', none, () => 7);
    return list.flatMap((n) => mapper.map(n));
  };
  const message = (id: string, text: string, over: object = {}) => ({ type: 'agentMessage', id, text, phase: null, delivery: null, questions: null, ...over });

  it('a message or a question Codex sends on the side is shown as text, apart from what came before', () => {
    const events = from(item('item/completed', message('a', 'One.')), item('item/started', message('b', 'Which?\n- red', { delivery: 'async' })), item('item/completed', message('b', 'Which?\n- red', { delivery: 'async', questions: [{ title: 'Which?', options: ['red'] }] })));
    expect(events).toEqual([{ type: 'text-delta', text: 'One.' }, { type: 'text-delta', text: '\n\nWhich?\n- red' }]);
  });

  it('the end of a message that was not sent as it was written is shown too', () => {
    const delta = { method: 'item/agentMessage/delta', params: { threadId: 't', turnId: 'u', itemId: 'a', delta: 'One' } } as ServerNotification;
    expect(from(delta, item('item/completed', message('a', 'One two')))).toEqual([{ type: 'text-delta', text: 'One' }, { type: 'text-delta', text: ' two' }]);
  });

  it('thinking shows while it lasts, and its summary as reasoning', () => {
    const summary = (summaryIndex: number, delta: string) => ({ method: 'item/reasoning/summaryTextDelta', params: { threadId: 't', turnId: 'u', itemId: 'r', summaryIndex, delta } }) as ServerNotification;
    const thought = { type: 'reasoning', id: 'r', summary: [], content: [] };
    expect(from(item('item/started', thought), summary(0, 'A'), summary(1, 'B'), item('item/completed', thought))).toEqual([
      { type: 'thinking', since: 7 },
      { type: 'reasoning-delta', text: 'A' },
      { type: 'reasoning-delta', text: '\n\nB' },
      { type: 'thinking', since: null },
    ]);
  });

  it('a command that fails says so with its exit code, and one refused outside the sandbox says why', () => {
    const run = (over: object) => ({ type: 'commandExecution', id: 'c', command: '"C:\\\\x\\\\powershell.exe" -NoProfile -Command \'go\'', cwd: 'E:/ws', status: 'completed', aggregatedOutput: 'out', exitCode: 0, ...over });
    expect(from(item('item/completed', run({ status: 'failed', exitCode: 3 })))).toEqual([
      { type: 'tool-call', id: 'c', name: SHELL, args: { command: 'go' } },
      { type: 'tool-result', id: 'c', name: SHELL, result: 'out\n(exit code 3)', isError: true },
    ]);
    expect(from(item('item/completed', run({ status: 'failed', exitCode: -1, aggregatedOutput: null }))).at(-1)).toMatchObject({ result: '(ended before it finished)', isError: true });
    const mapper = new CodexEventMapper('t', { ...none, refusal: () => 'The user denied it.' });
    expect(mapper.map(item('item/completed', run({ status: 'declined', exitCode: null, aggregatedOutput: null }))).at(-1)).toMatchObject({ result: 'The user denied it.', isError: true });
  });

  it('a very long output keeps its start and its end', () => {
    const [, result] = from(item('item/completed', { type: 'commandExecution', id: 'c', command: 'x', cwd: '', status: 'completed', aggregatedOutput: `start${'.'.repeat(500_000)}end`, exitCode: 0 }));
    const text = (result as { result: string }).result;
    expect(text.length).toBeLessThan(101_000);
    expect(text).toMatch(/^start[^]*characters left out[^]*end$/);
  });

  it('a call still open is closed with a reason, once', () => {
    const mapper = new CodexEventMapper('t', none);
    mapper.map(item('item/started', { type: 'commandExecution', id: 'c', command: 'x', cwd: '', status: 'inProgress', aggregatedOutput: null, exitCode: null }));
    expect(mapper.open.size).toBe(1);
    expect(mapper.closeOpen('Stopped.')).toEqual([{ type: 'tool-result', id: 'c', name: SHELL, result: 'Stopped.', isError: true }]);
    expect(mapper.closeOpen('Stopped.')).toEqual([]);
  });

  it("a warning is a notice, once, and another thread's messages are not shown", () => {
    const warning = { method: 'warning', params: { threadId: 't', message: 'Careful.' } } as ServerNotification;
    expect(from(warning, warning)).toEqual([{ type: 'notice', text: 'Codex: Careful.' }]);
    const address = { method: 'warning', params: { threadId: 't', message: 'http://ann:hunter2@proxy.corp is slow.' } } as ServerNotification;
    expect(from(address)).toEqual([{ type: 'notice', text: 'Codex: http://[removed]@proxy.corp is slow.' }]);
    expect(from({ method: 'item/completed', params: { threadId: 'other', turnId: 'u', item: message('a', 'x') } } as unknown as ServerNotification)).toEqual([]);
  });

  it('that Codex tries again after an error is said once, and an error it ends with is not', () => {
    const error = (message: string, willRetry: boolean) => ({ method: 'error', params: { threadId: 't', turnId: 'u', willRetry, error: { message, codexErrorInfo: null, additionalDetails: null } } }) as unknown as ServerNotification;
    expect(from(error('Reconnecting... 1/5', true), error('Reconnecting... 2/5', true), error('No.', false))).toEqual([{ type: 'notice', text: expect.stringContaining('trying again') }]);
  });

  it('why a call of a tool failed is shown without a password in it', () => {
    const [, result] = from(item('item/completed', { type: 'mcpToolCall', id: 'c', server: 's', tool: 't', arguments: {}, status: 'failed', result: null, error: { message: 'no route by http://ann:hunter2@proxy.corp' } }));
    expect(result).toMatchObject({ result: 'no route by http://[removed]@proxy.corp', isError: true });
  });

  it("a hook run's id ends in its call's", () => {
    expect(hookCallId('pre-tool-use:0:C:\\<session-flags>\\config.toml:exec-1')).toBe('exec-1');
  });
});

describe('a checklist of Codex\'s own', () => {
  const plan = (...steps: [string, string][]) => ({ method: 'turn/plan/updated', params: { threadId: 't', turnId: 'u', explanation: null, plan: steps.map(([step, status]) => ({ step, status })) } }) as unknown as ServerNotification;
  const list = (events: EngineEvent[]) => latestTodos(events.flatMap((e) => (e.type === 'tool-call' ? [e] : [])))?.map((todo) => [todo.content, todo.status]);

  it('turn/plan/updated draws the checklist card, the last one counts', () => {
    const mapper = new CodexEventMapper('t', none);
    const events = [plan(['Read', 'inProgress'], ['Write', 'pending']), plan(['Read', 'completed'], ['Write', 'inProgress'])].flatMap((n) => mapper.map(n));
    expect(events.map((e) => e.type)).toEqual(['tool-call', 'tool-result', 'tool-call', 'tool-result']);
    expect(new Set(events.map((e) => (e as { id: string }).id)).size).toBe(2);
    expect(list(events)).toEqual([['Read', 'completed'], ['Write', 'in_progress']]);
    expect(mapper.open.size).toBe(0);
  });

  it('one that is emptied empties the card, in a later process too, and one that was never there draws none', () => {
    const mapper = new CodexEventMapper('t', none);
    expect(mapper.map(plan())).toEqual([]);
    const first = mapper.map(plan(['Read', 'pending']));
    expect(list([...first, ...mapper.map(plan())])).toEqual([]);
    const next = new CodexEventMapper('t', none);
    next.follow(mapper);
    expect(list([...first, ...next.map(plan())])).toEqual([]);
  });

  it("gives way to one kept with OtherBench's tool, in a later process too", () => {
    const mapper = new CodexEventMapper('t', { ...none, toolName: () => TODO_TOOL });
    const own = { method: 'item/started', params: { threadId: 't', turnId: 'u', item: { type: 'mcpToolCall', id: 'c', server: 's', tool: 'update_todos', arguments: { todos: [{ content: 'Own', status: 'pending', activeForm: 'Own' }] } } } } as unknown as ServerNotification;
    expect(list([own, plan(['Read', 'pending'])].flatMap((n) => mapper.map(n)))).toEqual([['Own', 'pending']]);
    const next = new CodexEventMapper('t', none);
    next.follow(mapper);
    expect(next.map(plan(['Read', 'pending']))).toEqual([]);
  });
});

describe('a web search', () => {
  const say = (method: string, item: object) => ({ method, params: { threadId: 't', turnId: 'u', item: { type: 'webSearch', id: 'w', ...item } } }) as unknown as ServerNotification;

  it('shows what was asked, then what it found', () => {
    const mapper = new CodexEventMapper('t', { ...none, asked: () => ({ name: 'WebSearch', args: { query: 'herons; otters' } }) });
    expect(mapper.map(say('item/started', { query: '', action: null, results: null }))).toEqual([{ type: 'tool-call', id: 'w', name: 'WebSearch', args: { query: 'herons; otters' } }]);
    const results = [{ title: 'Herons', url: 'https://example.com/h', extra: 1 }, { odd: true }];
    expect(mapper.map(say('item/completed', { query: 'herons', action: { type: 'search', query: 'herons', queries: null }, results }))).toEqual([{ type: 'tool-result', id: 'w', name: 'WebSearch', result: 'Herons\nhttps://example.com/h', isError: false }]);
  });

  it('says so when Codex tells of no results', () => {
    const mapper = new CodexEventMapper('t', none);
    const [, result] = mapper.map(say('item/completed', { query: 'x', action: { type: 'openPage', url: 'https://example.com' }, results: null }));
    expect(result).toMatchObject({ result: 'Opened https://example.com' });
  });
});
