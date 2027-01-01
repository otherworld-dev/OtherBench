import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import { CARRY_ON_KINDS } from '@otherbench/core/domain/engine-traits.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { CodexRequestError } from '../src/app-server.js';
import { HELPER_FILE_ENV } from '../src/hook-server.js';
import { TOOLS_SERVER_NAME, TOOLS_TOKEN_ENV } from '../src/start-config.js';
import { instructionsFor } from '../src/user-input.js';
import { EngineChat, outcome, type Outcome } from './engine-chat.js';
import { policy, windows } from './hook-helpers.js';
import type { Script } from './scripted-codex.js';

let chat: EngineChat;
beforeEach(() => void (chat = new EngineChat()));
afterEach(() => chat.clean());

const inputOf = (n: number): string => chat.codex.asked('turn/start')[n].input[0].text as string;
const notices = (o: Outcome): string[] => o.events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const results = (o: Outcome) => o.events.filter((e): e is Extract<EngineEvent, { type: 'tool-result' }> => e.type === 'tool-result');
const unchecked = () => chat.hooks.audit().filter((row) => row.grantedBy === 'deny:unchecked');
const cardTool = (execute: ToolSpec['execute'], name = 'mcp__deck__add'): ToolSpec => ({ name, description: 'd', parameters: { type: 'object', properties: {} }, risk: 'mutate', source: 'mcp', serverId: 's', execute });

describe.runIf(windows)('a reply', () => {
  it('starts a thread within the chat\'s limits, and shows text, a command and what it used', async () => {
    chat.codex.scripts = [async (turn) => {
      turn.text('Looking.');
      await turn.command('exec-1', 'npm test', 'all fine\n');
      turn.usage(100, 20);
      turn.text('Done.');
      turn.done();
    }];
    const reply = await chat.send('hello');
    expect(reply.events.map((e) => e.type)).toEqual(['engine-meta', 'text-delta', 'tool-call', 'tool-result', 'text-delta', 'finish']);
    expect(reply.meta).toMatchObject({ engine: 'codex', sessionId: 'th-1', backend: 'codex:conn1', cwd: chat.hooks.work, instructions: expect.any(String) });
    expect(reply.events.at(-1)).toMatchObject({ usage: { tokensIn: 100, tokensOut: 20 } });
    const [start] = chat.codex.asked('thread/start');
    expect(start).toMatchObject({ cwd: chat.hooks.work, approvalPolicy: 'on-request', approvalsReviewer: 'user', developerInstructions: expect.stringContaining('Be brief.') });
    const [turn] = chat.codex.asked('turn/start');
    for (const params of [start, turn]) for (const name of ['sandbox', 'sandboxPolicy', 'permissions']) expect(params).not.toHaveProperty(name);
    expect(turn).toMatchObject({ input: [{ type: 'text', text: 'hello' }], effort: 'medium' });
    expect(JSON.stringify([chat.codex.last.input.config, chat.codex.last.input.env])).not.toContain('tok-value-1234');
    expect(chat.codex.last.requests.map((r) => r.method)).toEqual(['windowsSandbox/readiness', 'hooks/list', 'thread/start', 'model/list', 'turn/start', 'thread/backgroundTerminals/clean']);
  });

  it('carries on in the same process and thread, and resumes the thread in a new process', async () => {
    await chat.send('one');
    await chat.send('two');
    expect(chat.codex.servers).toHaveLength(1);
    expect(chat.codex.asked('thread/resume')).toEqual([]);
    expect(inputOf(1)).toBe('two');
    await chat.codex.last.close();
    const third = await chat.send('three');
    expect(chat.codex.servers).toHaveLength(2);
    expect(chat.codex.asked('thread/resume')).toEqual([expect.objectContaining({ threadId: 'th-1', excludeTurns: true, cwd: chat.hooks.work, approvalPolicy: 'on-request' })]);
    expect(chat.codex.last.requests.map((r) => r.method).slice(0, 3)).toEqual(['windowsSandbox/readiness', 'hooks/list', 'thread/resume']);
    expect(third.meta?.sessionId).toBe('th-1');
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
  });

  it('refuses to go on when the thread does not have its limits', async () => {
    chat.codex.answers['thread/start'] = ({ cwd }) => ({ thread: { id: 'x' }, cwd, activePermissionProfile: { id: ':workspace' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' });
    const reply = await chat.send('hello');
    expect(reply.error?.message).toContain("did not take on this chat's limits");
    expect(chat.codex.asked('turn/start')).toEqual([]);
    expect(chat.codex.last.alive).toBe(false);
  });

  it('keeps nothing of a reply that is over', async () => {
    await chat.send('one');
    const { last } = chat.codex;
    expect(chat.engine.counts()).toEqual({ processes: 1, idle: 1 });
    expect(await last.hook({ turn_id: 'turn-1', tool_use_id: 'z', tool_name: 'Bash', tool_input: { command: 'npm test' }, cwd: chat.hooks.work })).toEqual({ deny: expect.stringContaining('No reply is running') });
    expect(await last.ask('item/commandExecution/requestApproval', { kind: 'command' })).toBeUndefined();
  });

  it('two profiles in one chat answer at once, each in a process of its own', async () => {
    let both!: () => void;
    const meet = new Promise<void>((resolve) => (both = resolve));
    chat.codex.scripts = [async (turn) => { await meet; turn.text('A'); turn.done(); }, (turn) => { both(); turn.text('B'); turn.done(); }];
    chat.messages = [chat.message('user', 'hi')];
    const read = async (profileId: string) => { const out: EngineEvent[] = []; for await (const e of chat.engine.stream(chat.request({ profileId }))) out.push(e); return out; };
    const [a, b] = await Promise.all([read('p1'), read('p2')]);
    expect([a, b].map((events) => events.at(-1)?.type)).toEqual(['finish', 'finish']);
    expect(chat.codex.servers).toHaveLength(2);
  });

  it.each([['p2'], ['p1']])('compared again after %s was picked, both profiles still answer', async (picked) => {
    chat.codex.scripts = [(turn) => { turn.text(`From ${turn.threadId}`); turn.done(); }];
    const both = async () => {
      const requests = ['p1', 'p2'].map((profileId) => chat.request({ profileId }));
      return Promise.all(requests.map(async (req) => { const events: EngineEvent[] = []; for await (const e of chat.engine.stream(req)) events.push(e); return outcome(req.messageId, events); }));
    };
    chat.messages = [chat.message('user', 'hi')];
    const [first, second] = await both();
    const kept = (picked === 'p1' ? first : second)!;
    chat.messages = [...chat.messages, chat.message('assistant', kept.text, { id: kept.id, engineMeta: kept.meta! })];
    chat.messages = [...chat.messages, chat.message('user', 'again')];
    const answers = await both();
    expect(answers.map((one) => one.error)).toEqual([undefined, undefined]);
    const threads = answers.map((one) => one.meta?.sessionId);
    expect(new Set(threads).size).toBe(2);
    if (picked === 'p1') expect(threads[0]).toBe(first!.meta?.sessionId);
    expect(chat.codex.asked('turn/start').filter(({ input }) => /again$/.test(input[0].text as string))).toHaveLength(2);
  });

  it('an effort the model lacks becomes the nearest lower one', async () => {
    await chat.send('x', { effort: 'max' });
    expect(chat.codex.asked('turn/start')[0].effort).toBe('high');
  });

  it('sends images, and says which files it did not', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
    chat.messages = [chat.message('user', 'look', { parts: [{ type: 'text', text: 'look' }, { type: 'image', attachmentId: 'a', mime: 'image/png' }, { type: 'file', attachmentId: 'b', filename: 'x.pdf', mime: 'application/pdf' }] as never })];
    const events: EngineEvent[] = [];
    for await (const e of chat.engine.stream(chat.request({ loadAttachment: async () => png }))) events.push(e);
    expect(chat.codex.asked('turn/start')[0].input).toEqual([{ type: 'text', text: expect.stringContaining('x.pdf'), text_elements: [] }, { type: 'image', url: `data:image/png;base64,${png.toString('base64')}` }]);
    expect(events).toContainEqual({ type: 'notice', text: 'Not sent to Codex (only images are): x.pdf.' });
  });

  it("OtherBench's own tool shows under its own name with its raw result, and its card belongs to the call", async () => {
    const raw = [{ type: 'text', text: 'added' }];
    const seen: (string | undefined)[] = [];
    const signals = new Set<AbortSignal>();
    chat.tools = [cardTool(async (_args, ctx) => { seen.push(ctx.toolCallId); signals.add(ctx.signal); return raw; })];
    chat.codex.scripts = [async (turn) => { await turn.ownTool('exec-7', 'deck__add', { title: 'x' }); turn.done(); }];
    const reply = await chat.send('add it');
    expect(reply.events).toContainEqual({ type: 'tool-call', id: 'exec-7', name: 'mcp__deck__add', args: { title: 'x' } });
    expect(results(reply)).toEqual([{ type: 'tool-result', id: 'exec-7', name: 'mcp__deck__add', result: raw, isError: false }]);
    expect(seen).toEqual(['exec-7']);
    // However the reply ends, whatever a tool left waiting ends with it.
    expect([...signals].every((signal) => signal.aborted)).toBe(true);
  });

  it('a message sent on the side is shown, and a question that needs an answer is noted', async () => {
    chat.codex.scripts = [async (turn) => {
      expect(await turn.check('q', 'send_message_to_user_async', { message: 'By the way' })).toEqual({ allow: true });
      turn.text('By the way', { delivery: 'async' });
      expect(await turn.server.ask('item/tool/requestUserInput', { threadId: turn.threadId, turnId: turn.id, itemId: 'q2', questions: [{ id: '1', question: 'Red or blue?' }], isBlocking: true })).toBeUndefined();
      turn.done();
    }];
    const reply = await chat.send('x');
    expect(reply.text).toBe('By the way');
    expect(notices(reply)).toEqual([expect.stringContaining('Red or blue?')]);
  });

  it("Codex's own checklist tool draws one checklist card, and nothing is refused", async () => {
    chat.codex.scripts = [async (turn) => {
      const steps = [{ step: 'Read', status: 'in_progress' }];
      expect(await turn.check('q', 'update_plan', { plan: steps })).toEqual({ allow: true });
      turn.say('turn/plan/updated', { explanation: null, plan: [{ step: 'Read', status: 'inProgress' }] });
      turn.done();
    }];
    const reply = await chat.send('x');
    expect(reply.error).toBeUndefined();
    expect(reply.events.filter((e) => e.type === 'tool-call')).toMatchObject([{ name: 'update_todos', args: { todos: [{ content: 'Read', status: 'in_progress' }] } }]);
    expect(results(reply)).toMatchObject([{ name: 'update_todos', isError: false }]);
  });

  it('side calls use no tools or folder, and Codex keeps nothing of them', async () => {
    chat.codex.scripts = [(turn) => { turn.text('A title'); turn.done(); }];
    const reply = await chat.send('name this', { purpose: 'utility' });
    expect(reply.events.map((e) => e.type)).toEqual(['text-delta', 'finish']);
    expect(chat.codex.asked('thread/start')[0]).toMatchObject({ ephemeral: true });
    expect(chat.codex.asked('turn/start')[0].effort).toBe('low');
    expect(chat.codex.last.input.config).toContain('features.shell_tool=false');
  });

  it('lists the models that are not hidden, and tests the connection with them', async () => {
    const conn = chat.request().profile.connection;
    expect(await chat.engine.listModels(conn, null)).toEqual([{ modelId: 'gpt-x', displayName: 'GPT X', contextWindow: null, supportsVision: true, supportsTools: true }]);
    expect(await chat.engine.testConnection(conn, null)).toMatchObject({ ok: true });
    chat.signedOut = true;
    expect(await chat.engine.testConnection(conn, null)).toMatchObject({ ok: false, message: 'Sign in to ChatGPT again.' });
  });
});

describe.runIf(windows)('safety', () => {
  const ITEMS: [string, object][] = [
    ['command', { type: 'commandExecution', id: 'z', command: 'del x', cwd: 'E:/', status: 'completed', aggregatedOutput: '', exitCode: 0 }],
    ['patch', { type: 'fileChange', id: 'z', changes: [{ path: 'a', kind: { type: 'add' }, diff: '' }], status: 'completed' }],
    ['MCP call', { type: 'mcpToolCall', id: 'z', server: 'other', tool: 't', arguments: {}, status: 'completed', result: null, error: null }],
  ];
  it.each(ITEMS)('a finished %s with no matching check stops the reply, says so and writes an audit row', async (_name, item) => {
    chat.codex.scripts = [(turn) => { turn.item('completed', item); turn.text('never shown'); turn.done(); }];
    const reply = await chat.send('x');
    expect(reply.error).toMatchObject({ kind: 'unknown', message: expect.stringMatching(/had not checked.*so OtherBench stopped it/) });
    expect(reply.text).toBe('');
    expect(chat.codex.last.alive).toBe(false);
    expect(unchecked()).toHaveLength(1);
  });

  it.each(['failed', 'stopped', 'completed'])('a failed or missing hook run stops the reply (%s)', async (status) => {
    chat.codex.scripts = [(turn) => { turn.hookRan('z', status); turn.done(); }];
    expect((await chat.send('x')).error?.message).toContain("check on it didn't work");
    expect(unchecked()).toHaveLength(1);
  });

  it('a terminalInteraction notice with typed input stops the reply', async () => {
    chat.codex.scripts = [async (turn) => { await turn.command('a', 'npm run x'); turn.say('item/commandExecution/terminalInteraction', { itemId: 'a', processId: '1', stdin: 'y\n' }); turn.done(); }];
    expect((await chat.send('x')).error?.message).toContain('typed into a program');
  });

  it('goes on with the reply when Codex stops its own command with Ctrl+C', async () => {
    chat.codex.scripts = [async (turn) => { await turn.command('a', 'npm run x'); turn.say('item/commandExecution/terminalInteraction', { itemId: 'a', processId: '1', stdin: '\u0003' }); turn.done(); }];
    expect((await chat.send('x')).error).toBeFalsy();
    expect(chat.codex.last.alive).toBe(true);
    expect(unchecked()).toHaveLength(0);
  });

  it('a call in a thread that is not the reply\'s stops it, and one between replies ends the process', async () => {
    chat.codex.scripts = [(turn) => { turn.server.say('item/started', { threadId: 'other', turnId: 'q', item: ITEMS[0]![1] }); turn.done(); }, (turn) => turn.done()];
    expect((await chat.send('x')).error?.message).toContain('outside the reply');
    await chat.send('y');
    const { last } = chat.codex;
    last.say('item/completed', { threadId: 'th-2', turnId: 'q', item: ITEMS[0]![1] });
    expect(last.alive).toBe(false);
    expect(unchecked()).toHaveLength(2);
  });

  it('a call OtherBench refuses is shown with the reason, and the reply goes on', async () => {
    chat.hooks.answer = { choice: 'deny' };
    chat.codex.scripts = [async (turn) => { await turn.command('a', 'npm publish'); turn.text('Not allowed then.'); turn.done(); }];
    const reply = await chat.send('x');
    expect(results(reply)).toEqual([expect.objectContaining({ id: 'a', name: 'PowerShell', isError: true, result: expect.stringMatching(/denied/i) })]);
    expect(reply.text).toBe('Not allowed then.');
    expect(reply.error).toBeUndefined();
  });

  it('one approved patch does not stand for a second one inside a command', async () => {
    chat.codex.scripts = [async (turn) => {
      await turn.patch('p', 'a.txt');
      await turn.check('cmd', 'Bash', { command: 'npm test' });
      turn.running('cmd', 'npm test');
      turn.item('started', turn.change('cmd', 'a.txt'));
      turn.text('never shown');
      turn.done();
    }];
    const reply = await chat.send('x');
    expect(reply.error?.message).toMatch(/had not checked \(apply_patch\)/);
    expect(reply.text).toBe('');
    expect(unchecked()).toHaveLength(1);
  });

  it('a request to leave the sandbox becomes a card with no Always', async () => {
    const decisions: string[] = [];
    chat.codex.scripts = [async (turn) => {
      await turn.check('a', 'Bash', { command: 'git commit -m x' });
      const item = turn.running('a', 'git commit -m x');
      decisions.push((await turn.escalate('a', 'git commit -m x')).decision, (await turn.escalate('a', 'git push')).decision);
      for (const over of [{ kind: 'writeStdin' }, { networkApprovalContext: { host: 'x' } }, { additionalPermissions: {} }, { turnId: 'other' }, { threadId: 'other' }]) decisions.push((await turn.escalate('a', 'git commit -m x', over)).decision);
      turn.item('completed', { ...item, status: 'completed', aggregatedOutput: 'ok', exitCode: 0 });
      turn.done();
    }];
    const reply = await chat.send('commit');
    expect(reply.error).toBeUndefined();
    expect(decisions).toEqual(['accept', ...Array.from({ length: 6 }, () => 'decline')]);
    const card = chat.hooks.cards.at(-1)!;
    expect(chat.hooks.cards.filter((one) => one.toolName === card.toolName)).toHaveLength(1);
    expect(card).toMatchObject({ onceOnly: true });
  });

  it('any other request from Codex is declined', async () => {
    const answers: unknown[] = [];
    chat.codex.scripts = [async (turn) => {
      for (const method of ['item/fileChange/requestApproval', 'item/permissions/requestApproval', 'item/tool/call', 'applyPatchApproval', 'execCommandApproval', 'account/chatgptAuthTokens/refresh']) answers.push(await turn.server.ask(method, { threadId: turn.threadId }));
      turn.done();
    }];
    await chat.send('x');
    expect(answers).toEqual(Array.from({ length: 6 }, () => undefined));
  });
});

describe.runIf(windows)('Stop', () => {
  const stopWhen = async (type: EngineEvent['type'], text = 'x'): Promise<Outcome> => {
    const stop = new AbortController();
    return chat.send(text, { signal: stop.signal }, (event) => event.type === type && stop.abort());
  };

  it('interrupts, then cleans terminals, and keeps the process for the next message', async () => {
    chat.codex.scripts = [async (turn) => {
      await turn.check('a', 'Bash', { command: 'npm run slow' });
      const item = turn.running('a', 'npm run slow');
      chat.codex.answers['thread/backgroundTerminals/clean'] = () => { turn.item('completed', { ...item, status: 'failed', aggregatedOutput: '', exitCode: null }); return {}; };
    }, (turn) => { turn.text('Hello again.'); turn.done(); }];
    const stopped = await stopWhen('tool-call');
    expect(stopped.events.at(-1)?.type).toBe('tool-call');
    expect((await chat.send('again')).text).toBe('Hello again.');
    expect(chat.codex.servers).toHaveLength(1);
    const methods = chat.codex.last.requests.map((r) => r.method);
    expect(methods.slice(methods.indexOf('turn/interrupt'), methods.indexOf('turn/interrupt') + 3)).toEqual(['turn/interrupt', 'thread/backgroundTerminals/clean', 'turn/start']);
  });

  it.each<[string, () => unknown]>([
    ['fails', () => { throw new Error('no'); }],
    ['takes too long', () => new Promise(() => {})],
  ])('closes the process if cleaning %s, and the next turn waits for that', async (_name, clean) => {
    chat.codex.scripts = [(turn) => turn.text('Working'), (turn) => { expect(chat.codex.servers[0]!.alive).toBe(false); turn.text('ok'); turn.done(); }];
    chat.codex.answers['thread/backgroundTerminals/clean'] = clean;
    await stopWhen('text-delta');
    delete chat.codex.answers['thread/backgroundTerminals/clean'];
    chat.codex.answers['thread/backgroundTerminals/clean'] = (_p, server) => (server === chat.codex.servers[0] ? clean() : {});
    expect((await chat.send('again')).text).toBe('ok');
    expect(chat.codex.servers).toHaveLength(2);
    expect(chat.codex.asked('thread/resume')).toHaveLength(1);
  });

  it('refuses a card that is waiting, and ends a tool that is running', async () => {
    chat.hooks.answer = null;
    let answer: unknown;
    chat.codex.scripts = [async (turn) => { turn.text('Asking'); answer = await turn.check('a', 'Bash', { command: 'npm publish' }); }];
    const stop = new AbortController();
    const sent = chat.send('x', { signal: stop.signal });
    await vi.waitFor(() => expect(chat.hooks.cards).toHaveLength(1));
    stop.abort();
    await sent;
    await vi.waitFor(() => expect(answer).toEqual({ deny: expect.stringMatching(/stopped|ended/) }));
    expect(chat.codex.last.alive).toBe(true);
  });

  it('before the turn has begun ends the process, and starts none when it comes before that', async () => {
    const stop = new AbortController();
    chat.codex.answers['thread/start'] = () => { stop.abort(); return new Promise(() => {}); };
    expect((await chat.send('x', { signal: stop.signal })).events).toEqual([]);
    expect(chat.codex.last.alive).toBe(false);
    expect((await chat.send('y', { signal: AbortSignal.abort() })).events).toEqual([]);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('a reader that goes away stops it too', async () => {
    chat.codex.scripts = [(turn) => turn.text('Working')];
    chat.messages = [chat.message('user', 'x')];
    for await (const event of chat.engine.stream(chat.request())) if (event.type === 'text-delta') break;
    await vi.waitFor(() => expect(chat.codex.asked('turn/interrupt')).toHaveLength(1));
  });

  it('at a normal end too, a process whose terminals can not be cleaned is closed', async () => {
    chat.codex.answers['thread/backgroundTerminals/clean'] = () => new Promise(() => {});
    expect((await chat.send('x')).events.at(-1)?.type).toBe('finish');
    expect(chat.codex.last.alive).toBe(false);
  });
});

describe.runIf(windows)('when it goes wrong', () => {
  it('a crash mid-reply is a transient error and the next message resumes the thread', async () => {
    chat.codex.scripts = [(turn) => { turn.text('Work'); turn.server.crash(3, 'panicked'); }, (turn) => turn.done()];
    const crashed = await chat.send('x');
    expect(crashed).toMatchObject({ text: 'Work', error: { kind: 'transient', retryable: true, message: expect.stringContaining('panicked') } });
    expect((await chat.send('y')).error).toBeUndefined();
    expect(chat.codex.asked('thread/resume')).toHaveLength(1);
  });

  describe('a Codex that stops answering', () => {
    const never = () => new Promise(() => {});
    const silent = async (method: string, first?: string): Promise<EngineChat> => {
      const codex = new EngineChat({ waits: { cleanMs: 300, resultsMs: 200, answerMs: 100, resumeMs: 100 } });
      if (first) await codex.send(first);
      if (method === 'thread/resume') await codex.codex.last.close();
      codex.codex.answers[method] = never;
      return codex;
    };

    it.each([['windowsSandbox/readiness'], ['hooks/list'], ['thread/start'], ['thread/resume', 'x'], ['turn/start'], ['thread/compact/start', 'x']])('to %s is ended, and the reply fails in words', async (method, first?: string) => {
      const codex = await silent(method, first);
      const reply = await codex.send(method.includes('compact') ? '/compact' : 'y');
      expect(reply.error).toMatchObject({ kind: 'transient', message: expect.stringMatching(/^Codex did not answer within/) });
      expect(codex.codex.last.alive).toBe(false);
      delete codex.codex.answers[method];
      expect((await codex.send('again')).error).toBeUndefined();
      await codex.clean();
    });

    it('has longer to open a long thread again than for anything else', async () => {
      const codex = new EngineChat({ waits: { cleanMs: 300, resultsMs: 200, answerMs: 100, resumeMs: 5_000 } });
      await codex.send('x');
      await codex.codex.last.close();
      codex.codex.answers['thread/resume'] = async ({ threadId, cwd }) => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { thread: { id: threadId }, cwd, activePermissionProfile: { id: 'otherbench', extends: ':read-only' }, approvalPolicy: 'on-request', approvalsReviewer: 'user', instructionSources: [] };
      };
      expect((await codex.send('y')).error).toBeUndefined();
      await codex.codex.last.close();
      codex.codex.answers['hooks/list'] = never;
      expect((await codex.send('z')).error?.message).toMatch(/^Codex did not answer within/);
      await codex.clean();
    });

    it('while it starts holds up no later start once its reply was stopped', async () => {
      chat.codex.answers['windowsSandbox/readiness'] = never;
      const stop = new AbortController();
      const stopped = chat.send('x', { signal: stop.signal });
      await vi.waitFor(() => expect(chat.codex.asked('windowsSandbox/readiness')).toHaveLength(1));
      stop.abort();
      await stopped;
      delete chat.codex.answers['windowsSandbox/readiness'];
      expect((await chat.send('y')).error).toBeUndefined();
    });
  });

  describe('a thread the ChatGPT plan refuses', () => {
    const REFUSED = JSON.stringify({ error: { message: 'Remove unsupported input items.', type: 'invalid_request_error', param: 'input', code: 'subscription_sharing_unsupported_capability' } });
    const refuse: Script = (turn) => turn.complete('failed', { message: REFUSED, codexErrorInfo: 'other', additionalDetails: null });
    const answers = (text: string): Script => (turn) => { turn.text(text); turn.done(); };
    const threads = (): string[] => chat.codex.asked('turn/start').map((params) => params.threadId as string);
    const FRESH = [expect.stringContaining('started a new one')];
    let failed: Outcome;
    beforeEach(async () => {
      chat.codex.scripts = [answers('First answer.'), refuse, answers('Fine.')];
      await chat.send('one');
      failed = await chat.send('two');
      expect(failed.error?.message).toContain('Your next message will start a fresh Codex thread');
      expect(threads()).toEqual(['th-1', 'th-1']);
    });

    it('is left for a fresh one with the history at the next message, which the one after carries on', async () => {
      const next = await chat.send('three');
      expect(next).toMatchObject({ text: 'Fine.', error: undefined });
      expect(notices(next)).toEqual(FRESH);
      expect(inputOf(2)).toMatch(/one[^]*First answer\.[^]*two[^]*three$/);
      expect(notices(await chat.send('four'))).toEqual([]);
      expect(threads()).toEqual(['th-1', 'th-1', 'th-2', 'th-2']);
    });

    it.each(['in place', 'beside it'])('so it is when the reply is tried again %s', async (how) => {
      chat.messages = chat.messages.slice(0, -1);
      const again = await chat.answer(how === 'in place' ? { messageId: failed.id } : {});
      expect(notices(again)).toEqual(FRESH);
      expect(inputOf(2)).toMatch(/one[^]*First answer\.[^]*two$/);
      expect(threads()[2]).toBe('th-2');
    });

    it('so it is after a restart, by what the failed reply says', async () => {
      const { messages } = chat;
      const before = chat;
      chat = new EngineChat();
      await before.clean();
      chat.messages = messages.map((m) => (m.engineMeta ? { ...m, engineMeta: { ...m.engineMeta, cwd: chat.hooks.work } } : m));
      chat.codex.threads.add('th-1');
      expect(notices(await chat.send('three'))).toEqual(FRESH);
      expect(chat.codex.asked('thread/resume')).toEqual([]);
    });

    it('is not returned to after another AI replied', async () => {
      chat.claude('What is 2+2?', 'Four.');
      expect((await chat.send('three')).error).toBeUndefined();
      expect(inputOf(2)).toMatch(/First answer\.[^]*Four\.[^]*three$/);
      expect(threads()[2]).toBe('th-2');
      expect(chat.hooks.store.engineSessions.get('codex', 'th-1')?.unsafe).toBe(true);
    });

    it('can not be compacted', async () => {
      expect((await chat.send('/compact')).error?.message).toContain('starts a new Codex thread');
    });

    it('asks once for each message, and promises nothing more when the fresh one is refused too', async () => {
      chat.codex.scripts = [refuse];
      const next = await chat.send('three');
      expect(next.error?.message).not.toContain('next message');
      expect(threads()).toHaveLength(3);
      await chat.send('four');
      expect(threads()).toEqual(['th-1', 'th-1', 'th-2', 'th-3']);
    });
  });

  it('a used-up plan and being signed out offer to carry on with another AI', async () => {
    chat.codex.scripts = [(turn) => turn.complete('failed', { message: 'Limit', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null })];
    const limited = await chat.send('x');
    expect(limited.error).toMatchObject({ kind: 'rate_limit', detail: { usageLimit: true } });
    chat.signedOut = true;
    const out = await chat.send('y');
    expect(out.error).toMatchObject({ kind: 'auth', message: 'Sign in to ChatGPT again.' });
    for (const { error } of [limited, out]) expect(CARRY_ON_KINDS).toContain(error!.kind);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
  });

  it('with Codex neither installed nor signed in to, says first that it has to be installed', async () => {
    await chat.clean();
    chat = new EngineChat({ exe: async () => { throw new Error("Codex isn't installed on this computer."); } });
    chat.signedOut = true;
    const wanted = "Codex isn't installed on this computer.";
    expect((await chat.send('x')).error?.message).toBe(wanted);
    expect((await chat.send('x', { purpose: 'utility' })).error?.message).toBe(wanted);
    expect(await chat.engine.testConnection(chat.request().profile.connection, null)).toMatchObject({ ok: false, message: wanted });
  });

  // Each place where Codex's own words reach the reply. The log and Codex's end are app-server.test.ts's.
  const PLACES: [string, (words: string) => void][] = [
    ['a warning', (words) => (chat.codex.scripts = [(turn) => { turn.say('warning', { message: words }); turn.done(); }])],
    ['a model it changed to', (words) => (chat.codex.scripts = [(turn) => { turn.say('model/rerouted', { fromModel: 'a', toModel: words }); turn.done(); }])],
    ['a tool call that failed', (words) => {
      chat.tools = [cardTool(async () => 'x')];
      chat.codex.scripts = [async (turn) => {
        const item = { type: 'mcpToolCall', id: 'e1', server: TOOLS_SERVER_NAME, tool: 'deck__add', arguments: {}, status: 'failed', result: null, error: { message: words } };
        await turn.check('e1', `mcp__${TOOLS_SERVER_NAME}__deck__add`, {});
        turn.item('completed', item);
        turn.done();
      }];
    }],
    ['a turn that failed', (words) => (chat.codex.scripts = [(turn) => turn.complete('failed', { message: words, codexErrorInfo: null, additionalDetails: null })])],
    ['a turn it refused', (words) => (chat.codex.answers['turn/start'] = () => { throw new CodexRequestError('turn/start', -32600, words); })],
    ['a thread it refused', (words) => (chat.codex.answers['thread/start'] = () => { throw new CodexRequestError('thread/start', -32600, words); })],
    ['hooks it could not read', (words) => (chat.codex.answers['hooks/list'] = () => ({ data: [{ errors: [{ message: words }], hooks: [] }] }))],
    ['its sandbox', (words) => (chat.codex.answers['windowsSandbox/readiness'] = () => { throw new CodexRequestError('windowsSandbox/readiness', -1, words); })],
    ['a crash', (words) => (chat.codex.scripts = [(turn) => turn.server.crash(1, words)])],
  ];
  it.each(PLACES)("shows none of its process's secrets in %s", async (_name, arrange) => {
    await chat.clean();
    chat = new EngineChat({ env: () => ({ HTTPS_PROXY: 'http://ann:hun%40ter2@proxy.corp:1' }) });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    arrange('SAID ann hun@ter2 hun%40ter2 end');
    const reply = await chat.send('x');
    const shown = JSON.stringify([reply.events, log.mock.calls]);
    log.mockRestore();
    expect(shown).toMatch(/SAID.*end/);
    expect(shown).not.toMatch(/\bann\b|ter2/);
  });

  it("nor OtherBench's own tokens", async () => {
    let given: string[] = [];
    chat.codex.scripts = [(turn) => {
      const { env } = turn.server.input;
      given = [env[TOOLS_TOKEN_ENV]!, (JSON.parse(readFileSync(env[HELPER_FILE_ENV]!, 'utf8')) as { secret: string }).secret];
      turn.complete('failed', { message: `SAID ${given.join(' ')} end`, codexErrorInfo: null, additionalDetails: null });
    }];
    const { error } = await chat.send('x');
    expect(given.every((token) => token.length > 20)).toBe(true);
    expect(error?.message).toBe('SAID [removed] [removed] end');
  });

  it('nor does a list of models that failed', async () => {
    await chat.clean();
    chat = new EngineChat({ env: () => ({ HTTPS_PROXY: 'http://ann:hun%40ter2@proxy.corp:1' }) });
    chat.codex.answers['model/list'] = () => { throw new CodexRequestError('model/list', -1, 'SAID hun@ter2 end'); };
    const conn = chat.request().profile.connection;
    await expect(chat.engine.listModels(conn, null)).rejects.toThrow('SAID [removed] end');
    expect((await chat.engine.testConnection(conn, null)).message).toContain('SAID [removed] end');
  });

  it('a sign-in that can not be renewed just now is transient', async () => {
    await chat.clean();
    chat = new EngineChat({ tokens: { current: async () => { throw new Error("OpenAI couldn't be reached."); } } });
    expect((await chat.send('x')).error).toMatchObject({ kind: 'transient', retryable: true, message: expect.stringContaining("couldn't be reached") });
  });

  const refused = () => { throw new CodexRequestError('turn/start', -32600, 'Input is too long'); };
  const usual = () => delete chat.codex.answers['turn/start'];

  it('a message Codex refused is told with the whole history in the next one, in a new thread', async () => {
    chat.claude('What is 2+2?', 'Four.');
    chat.codex.answers['turn/start'] = refused;
    const failed = await chat.send('And 3+3?');
    expect(failed).toMatchObject({ meta: undefined, error: { message: expect.stringContaining('too long') } });
    usual();
    expect((await chat.send('what was it?')).error).toBeUndefined();
    expect(inputOf(1)).toMatch(/Four\.[^]*And 3\+3\?[^]*what was it\?$/);
    expect(chat.codex.asked('turn/start')[1].threadId).not.toBe(chat.codex.asked('turn/start')[0].threadId);
  });

  it('so is one refused in a thread that has answered before', async () => {
    chat.codex.scripts = [(turn) => { turn.text('First answer.'); turn.done(); }];
    await chat.send('one');
    chat.codex.answers['turn/start'] = refused;
    expect((await chat.send('two')).meta).toBeUndefined();
    usual();
    expect((await chat.send('three')).error).toBeUndefined();
    expect(inputOf(2)).toMatch(/one[^]*First answer\.[^]*two[^]*three$/);
  });

  it.each(['never', 'late'])('so is one stopped before Codex had taken it (it answers %s)', async (when) => {
    const stop = new AbortController();
    let late = (): void => {};
    chat.codex.answers['turn/start'] = () => { setTimeout(() => stop.abort()); return new Promise((resolve) => (late = () => resolve({ turn: { id: 'late' } }))); };
    chat.codex.answers['turn/interrupt'] = (_p, server) => { server.say('turn/completed', { threadId: 'th-1', turn: { id: 'late', status: 'interrupted', error: null } }); return {}; };
    const sent = chat.send('one', { signal: stop.signal });
    if (when === 'late') stop.signal.addEventListener('abort', () => setTimeout(late, 20));
    expect((await sent).meta).toBeUndefined();
    usual();
    expect((await chat.send('two')).error).toBeUndefined();
    expect(inputOf(1)).toMatch(/one[^]*two$/);
  });

  describe('a message Codex may have taken before its reply named the thread', () => {
    const LOST: [string, () => Promise<Outcome>][] = [
      ['stopped before Codex answered', async () => {
        const stop = new AbortController();
        chat.codex.answers['turn/start'] = () => { setTimeout(() => stop.abort()); return new Promise(() => {}); };
        return chat.send('OLD WORDING', { signal: stop.signal });
      }],
      ['stopped just as Codex answered', async () => {
        const stop = new AbortController();
        chat.messages = [...chat.messages, chat.message('user', '', { parts: [{ type: 'text', text: 'OLD WORDING' }, { type: 'file', attachmentId: 'b', filename: 'x.pdf', mime: 'application/pdf' }] as never })];
        const sent = chat.codex.asked('turn/start').length;
        // Its first event is a notice. While that is read, Codex answers and the thread's name waits behind it.
        return chat.answer({ signal: stop.signal }, async (event) => {
          expect(event.type).toBe('notice');
          await vi.waitFor(() => expect(chat.codex.asked('turn/start')).toHaveLength(sent + 1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          stop.abort();
        });
      }],
      ['lost when Codex died', async () => {
        chat.codex.answers['turn/start'] = (_p, server) => { server.crash(3); return new Promise(() => {}); };
        const crashed = await chat.send('OLD WORDING');
        expect(crashed.error?.kind).toBe('transient');
        return crashed;
      }],
    ];
    beforeEach(async () => {
      chat.codex.scripts = [(turn) => { turn.text('First answer.'); turn.done(); }];
      await chat.send('one');
    });
    /** The new reply is in a new thread with the history, and the next message carries that one on. */
    const isFresh = async (): Promise<void> => {
      const [first, , fresh] = chat.codex.asked('turn/start');
      expect(fresh.threadId).not.toBe(first.threadId);
      expect(inputOf(2)).toMatch(/one[^]*First answer\./);
      await chat.send('and then?');
      expect(chat.codex.asked('turn/start')[3].threadId).toBe(fresh.threadId);
      expect(inputOf(3)).toBe('and then?');
    };

    it.each(LOST)('is not in the thread that its edit goes to (%s)', async (_name, lose) => {
      const before = chat.messages;
      expect((await lose()).meta).toBeUndefined();
      usual();
      chat.messages = before;
      expect((await chat.send('new wording')).error).toBeUndefined();
      expect(inputOf(2)).not.toContain('OLD WORDING');
      await isFresh();
    });

    it.each(LOST)('is there once when it is answered again, in place or beside it (%s)', async (name, lose) => {
      const { id, meta } = await lose();
      expect(meta).toBeUndefined();
      usual();
      chat.messages = chat.messages.slice(0, -1);
      expect((await chat.answer(name.startsWith('lost') ? { messageId: id } : {})).error).toBeUndefined();
      expect(inputOf(2).match(/OLD WORDING/g)).toHaveLength(1);
      await isFresh();
    });

    it.each(LOST)('is told with the history when the chat just goes on (%s)', async (_name, lose) => {
      await lose();
      usual();
      expect((await chat.send('next')).error).toBeUndefined();
      expect(inputOf(2)).toMatch(/OLD WORDING[^]*next$/);
      await isFresh();
    });
  });

  it('a program that would let every call through starts no Codex, and is tried again with the next message', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const hookProgram = join(chat.hooks.base, 'program.mjs');
    writeFileSync(hookProgram, '');
    const codex = new EngineChat({ hookProgram });
    expect((await codex.send('x')).error?.message).toContain("doesn't work");
    expect(codex.codex.servers).toHaveLength(0);
    writeFileSync(hookProgram, 'process.exit(2)');
    expect((await codex.send('y')).error).toBeUndefined();
    await codex.clean();
    log.mockRestore();
  });

  it('a chat it can not be used in is refused in words, and starts nothing', async () => {
    for (const over of [{ job: true }, { guided: { tools: [], relay: [] } }, { workspaceRoot: 'E:\\nowhere-at-all' }]) expect((await chat.send('x', over)).error?.kind).toBe('unknown');
    expect((await chat.send('/clear now')).error?.message).toContain('/clear');
    expect(chat.codex.servers).toHaveLength(0);
  });
});

describe.runIf(windows)('switching', () => {
  it('Claude then Codex sends the history block', async () => {
    chat.claude('What is 2+2?', 'Four.');
    await chat.send('And 3+3?');
    expect(inputOf(0)).toMatch(/<otherbench-history>[^]*Four\.[^]*<\/otherbench-history>\n\nAnd 3\+3\?$/);
  });

  it('Codex, Claude, Codex resumes the same thread with a catch-up', async () => {
    const first = await chat.send('one');
    chat.claude('What is 2+2?', 'Four.');
    const back = await chat.send('and now?');
    expect(back.meta?.sessionId).toBe(first.meta?.sessionId);
    expect(inputOf(1)).toMatch(/since your last reply[^]*Four\.[^]*and now\?$/);
    expect(inputOf(1)).not.toContain('one');
    expect((await chat.send('go on')).meta?.sessionId).toBe(first.meta?.sessionId);
    expect(inputOf(2)).toBe('go on');
  });

  it('instructions changed since the thread began go in through thread/inject_items, once', async () => {
    await chat.send('one');
    chat.systemPrompt = 'Speak Dutch.';
    await chat.send('two');
    await chat.send('three');
    const injected = chat.codex.asked('thread/inject_items');
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ threadId: 'th-1', items: [{ role: 'developer', content: [{ text: expect.stringContaining('Speak Dutch.') }] }] });
  });

  it("tell of the tools by their names now after OtherBench restarted, once", async () => {
    chat.tools = [cardTool(async () => 'ok', 'mcp__deck__add'), cardTool(async () => 'ok', 'recall')];
    await chat.send('one');
    const full = `mcp__${TOOLS_SERVER_NAME}__recall`;
    expect(chat.codex.asked('thread/start')[0].developerInstructions).toContain(full);
    // Each start of OtherBench has another name for its tools server, so the last one told of others.
    const told = instructionsFor('Be brief.', { shell: true, patches: true, tools: chat.tools });
    expect(chat.messages.at(-1)?.engineMeta?.instructions).toBe(told.hash);
    chat.messages = chat.messages.map((m) => (m.engineMeta ? { ...m, engineMeta: { ...m.engineMeta, instructions: createHash('sha256').update(told.text.replaceAll(TOOLS_SERVER_NAME, 'otherbench_0000000000000000')).digest('hex').slice(0, 32) } } : m));
    await chat.codex.last.close();
    await chat.send('two');
    // The same tools in another order are no change.
    chat.tools = [...chat.tools].reverse();
    await chat.send('three');
    const injected = chat.codex.asked('thread/inject_items');
    expect(injected).toHaveLength(1);
    expect(injected[0].items[0].content[0].text).toContain(full);
  });

  it('are given again after Codex summarised the thread', async () => {
    chat.codex.scripts = [(turn) => { turn.item('completed', { type: 'contextCompaction', id: 'k' }); turn.done(); }, (turn) => turn.done()];
    const first = await chat.send('one');
    expect(notices(first)).toEqual([expect.stringContaining('summarised')]);
    expect(first.meta).not.toHaveProperty('instructions');
    await chat.send('two');
    expect(chat.codex.asked('thread/inject_items')).toHaveLength(1);
  });

  it('a thread Codex no longer has starts fresh with the history', async () => {
    chat.codex.scripts = [(turn) => { turn.text('First answer.'); turn.done(); }];
    await chat.send('one');
    await chat.codex.last.close();
    chat.codex.threads.clear();
    const again = await chat.send('two');
    expect(notices(again)).toEqual([expect.stringContaining('started a new one')]);
    expect(inputOf(1)).toMatch(/First answer\.[^]*two$/);
    expect(JSON.stringify(again.events)).not.toContain('DETAILS');
  });

  it('another profile of the chat takes the thread over from the process that has it', async () => {
    await chat.send('one');
    await chat.send('two', { profileId: 'p2' });
    expect(chat.codex.servers.map((server) => server.alive)).toEqual([false, true]);
    expect(chat.codex.asked('thread/resume')).toHaveLength(1);
  });

  it('a change of limits, tools or account gets a new process', async () => {
    await chat.send('one');
    chat.policy = policy({ fs: 'read' });
    await chat.send('two');
    chat.tools = [cardTool(async () => 'x')];
    await chat.send('three');
    expect(chat.codex.servers.map((server) => server.alive)).toEqual([false, false, true]);
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
  });

  it('so does a changed proxy, whose address is never shown', async () => {
    let env: Record<string, string> = { HTTPS_PROXY: 'http://u:pass-one@p:1', NO_PROXY: 'x' };
    await chat.clean();
    chat = new EngineChat({ env: () => env });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const replies = [await chat.send('one')];
    env = { NO_PROXY: 'x', HTTPS_PROXY: 'http://u:pass-one@p:1' };
    replies.push(await chat.send('two'));
    expect(chat.codex.servers).toHaveLength(1);
    env = { HTTPS_PROXY: 'http://u:pass-two@p:1', NO_PROXY: 'x' };
    replies.push(await chat.send('three'));
    expect(chat.codex.servers.map((server) => [server.alive, server.input.env.HTTPS_PROXY])).toEqual([[false, 'http://u:pass-one@p:1'], [true, 'http://u:pass-two@p:1']]);
    expect(JSON.stringify([replies, log.mock.calls, chat.codex.servers.map((server) => server.input.config)])).not.toMatch(/pass-(one|two)/);
    log.mockRestore();
  });

  it('/compact compacts the thread, and is refused when there is none', async () => {
    expect((await chat.send('/compact')).error?.message).toContain('no Codex thread');
    chat.messages = [];
    await chat.send('one');
    const compacted = await chat.send('/compact');
    expect(compacted.error).toBeUndefined();
    expect(notices(compacted)).toEqual([expect.stringContaining('summarised')]);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
    expect(chat.codex.asked('thread/compact/start')).toEqual([{ threadId: 'th-1' }]);
    // The same thread goes on.
    await chat.send('two');
    expect(chat.codex.asked('turn/start')[1]).toMatchObject({ threadId: 'th-1', input: [{ text: 'two' }] });
  });

  it('/compact fails when Codex ends without having compacted', async () => {
    await chat.send('one');
    chat.codex.answers['thread/compact/start'] = ({ threadId }, server) => {
      setTimeout(() => { server.say('turn/started', { threadId, turn: { id: 'k1' } }); server.say('turn/completed', { threadId, turn: { id: 'k1', status: 'completed', error: null } }); });
      return {};
    };
    expect((await chat.send('/compact')).error?.message).toBe('Codex finished without compacting.');
  });

  it('automatic compaction shows the same line, and the reply goes on', async () => {
    chat.codex.scripts = [(turn) => { turn.text('Before.'); turn.compacted(); turn.text('After.'); turn.done(); }];
    const reply = await chat.send('one');
    expect(reply.events.map((e) => e.type)).toEqual(['engine-meta', 'text-delta', 'notice', 'engine-meta', 'text-delta', 'finish']);
    const byItself = notices(reply);
    expect(notices(await chat.send('/compact'))).toEqual(byItself);
  });

  it('/clear starts a fresh thread that is told nothing of the old one', async () => {
    await chat.send('one');
    // The runner gives the engine only what comes after the line.
    chat.messages = [];
    const reply = await chat.send('two');
    expect(reply.meta?.sessionId).toBe('th-2');
    expect(inputOf(1)).toBe('two');
    expect(notices(reply)).toEqual([]);
  });
});

describe.runIf(windows)('the watch on files that set up AIs', () => {
  it('looks before a command runs and is told when it ends; a read is not one', async () => {
    const log: string[] = [];
    const watch = { beforeShell: async () => (log.push('before'), null), afterShell: () => void log.push('after') };
    await chat.clean();
    chat = new EngineChat({ setupWatch: watch });
    chat.codex.scripts = [async (turn) => { await turn.command('r', 'Get-Content notes.txt'); await turn.command('a', 'npm test'); log.push('ran'); turn.done(); }];
    await chat.send('x');
    expect(log).toEqual(['before', 'after', 'ran']);
    expect(chat.hooks.audit().map((row) => row.tool)).toEqual(['CodexRead', 'PowerShell']);
  });

  it('a patch inside a command is a call of its own, and the command goes on', async () => {
    const log: string[] = [];
    await chat.clean();
    chat = new EngineChat({ setupWatch: { beforeShell: async () => (log.push('before'), null), afterShell: () => void log.push('after') } });
    chat.codex.scripts = [async (turn) => {
      await turn.check('cmd', 'Bash', { command: 'npm test' });
      const command = turn.running('cmd', 'npm test');
      await turn.patch('p', 'a.txt', 'cmd');
      log.push('patched');
      turn.item('completed', { ...command, status: 'completed', aggregatedOutput: 'late output', exitCode: 0 });
      turn.done();
    }];
    const reply = await chat.send('x');
    expect(reply.error).toBeUndefined();
    expect(log).toEqual(['before', 'patched', 'after']);
    expect(reply.events.filter((e) => e.type === 'tool-call')).toEqual([expect.objectContaining({ id: 'cmd', name: 'PowerShell' }), expect.objectContaining({ id: 'p', name: 'apply_patch', args: expect.objectContaining({ changes: [expect.objectContaining({ diff: '+x' })] }) })]);
    expect(results(reply)).toEqual([expect.objectContaining({ id: 'p', isError: false }), expect.objectContaining({ id: 'cmd', result: 'late output' })]);
  });

  it.each([['dies by itself', true], ['is closed', undefined]])('is told whether a command may still run when Codex %s', async (_name, left) => {
    const ended: unknown[] = [];
    await chat.clean();
    chat = new EngineChat({ setupWatch: { beforeShell: async () => null, afterShell: (_ctx, leftRunning) => void ended.push(leftRunning) } });
    chat.codex.scripts = [async (turn) => { await turn.check('a', 'Bash', { command: 'npm test' }); turn.running('a', 'npm test'); if (left) turn.server.crash(3); else await turn.server.close(); }];
    expect((await chat.send('x')).error?.kind).toBe('transient');
    expect(ended).toEqual([left]);
  });

  it('Stop waits for a command after a patch in it has ended', async () => {
    let running = 0;
    await chat.clean();
    chat = new EngineChat({ setupWatch: { beforeShell: async () => (running++, null), afterShell: () => void running-- } });
    let end = (): void => {};
    chat.codex.scripts = [async (turn) => {
      await turn.check('cmd', 'Bash', { command: 'npm test' });
      const command = turn.running('cmd', 'npm test');
      await turn.patch('p', 'a.txt', 'cmd');
      end = () => turn.item('completed', { ...command, status: 'failed', aggregatedOutput: '', exitCode: null });
    }, (turn) => turn.done()];
    chat.codex.answers['thread/backgroundTerminals/clean'] = () => (setTimeout(() => end(), 60), {});
    const stop = new AbortController();
    await chat.send('x', { signal: stop.signal }, (e) => e.type === 'tool-result' && stop.abort());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(running).toBe(1);
    await chat.send('y');
    expect(running).toBe(0);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('a command does not run when it can not look, and one that is stopped is told of as ended', async () => {
    let refusal: string | null = 'It could not look.';
    let running = 0;
    await chat.clean();
    chat = new EngineChat({ setupWatch: { beforeShell: async () => { if (refusal === null) running++; return refusal; }, afterShell: () => void running-- } });
    chat.codex.scripts = [async (turn) => { await turn.command('a', 'npm test'); turn.done(); }, async (turn) => { await turn.check('b', 'Bash', { command: 'npm test' }); turn.running('b', 'npm test'); }];
    expect(results(await chat.send('x'))[0]).toMatchObject({ isError: true, result: 'It could not look.' });
    expect(chat.hooks.audit().at(-1)).toEqual({ tool: 'PowerShell', grantedBy: 'deny:policy', summary: 'It could not look.' });
    refusal = null;
    const stop = new AbortController();
    await chat.send('y', { signal: stop.signal }, (e) => e.type === 'tool-call' && stop.abort());
    expect(running).toBe(1);
    await vi.waitFor(() => expect(running).toBe(0));
  });
});

describe.runIf(windows)('Auto', () => {
  let on: boolean;
  beforeEach(async () => {
    on = true;
    await chat.clean();
    chat = new EngineChat({ chatSettings: (chatId) => (chatId === 'c1' ? { autoMode: on } : null) });
  });
  const auditOf = () => chat.hooks.audit().map((row) => [row.tool, row.grantedBy]);

  it('turned off mid-reply asks about the next call, and turned on again does not', async () => {
    chat.codex.scripts = [async (turn) => {
      await turn.command('a', 'npm test');
      on = false;
      await turn.command('b', 'npm test');
      on = true;
      await turn.command('c', 'npm test');
      turn.done();
    }];
    expect((await chat.send('x', { autoMode: true })).error).toBeUndefined();
    expect(chat.hooks.cards).toHaveLength(1);
    expect(auditOf()).toEqual([['PowerShell', 'auto:codex'], ['PowerShell', 'ask:once'], ['PowerShell', 'auto:codex']]);
  });

  it("approves OtherBench's own tools, but asks about an MCP server's, a setup file and a message to another chat", async () => {
    chat.hooks.mcp = [{ id: 's', name: 'deck', tools: [{ name: 'add', description: 'd', inputSchema: { type: 'object' } }] }];
    chat.policy = policy({ mcpServerIds: ['s'] });
    chat.tools = await chat.hooks.provider.listTools(chat.policy);
    chat.codex.scripts = [async (turn) => {
      await turn.ownTool('1', 'write_file', { path: 'a.txt', content: 'x' });
      await turn.ownTool('2', 'write_file', { path: 'AGENTS.md', content: 'x' });
      await turn.ownTool('3', 'deck__add', {});
      await turn.ownTool('4', 'message_chats', { command: 'send', messages: [{ chatId: 'c1', text: 'x' }] });
      turn.done();
    }];
    expect((await chat.send('x')).error).toBeUndefined();
    expect(chat.hooks.cards.map((one) => one.toolName)).toEqual(['write_file', 'mcp__deck__add', 'message_chats']);
    expect(auditOf()[0]).toEqual(['write_file', 'auto']);
    expect(chat.hooks.ran).toEqual(['add', 'message_chats']);
  });

  it("an unattended run goes by its own Auto, never the chat's", async () => {
    chat.codex.scripts = [async (turn) => { await turn.command('a', 'npm test'); turn.done(); }];
    await chat.send('x', { unattended: true, autoMode: false });
    on = false;
    await chat.send('x', { unattended: true, autoMode: true });
    expect(chat.hooks.cards).toEqual([]);
    expect(auditOf()).toEqual([['PowerShell', 'deny:unattended'], ['PowerShell', 'auto:codex']]);
  });
});

describe.runIf(windows)('an incognito chat in an app', () => {
  it('has its notes closed in the sandbox and to the gate, in a process of its own', async () => {
    const notes = join(chat.hooks.work, '.claude', 'memory');
    await chat.send('one');
    let answer: unknown;
    chat.codex.scripts = [async (turn) => { answer = await turn.check('v1', 'view_image', { path: '.claude/memory/a.png' }); turn.done(); }];
    const out = await chat.send('two', { incognito: { closedFolders: [notes] } });
    expect(out.error).toBeUndefined();
    const [plain, closed] = chat.codex.servers.map((server) => server.input.config.join('\n'));
    const named = JSON.stringify(notes).slice(1, -1);
    expect(plain).not.toContain(named);
    expect(closed).toContain(named);
    expect(chat.codex.servers.map((server) => server.alive)).toEqual([false, true]);
    expect(JSON.stringify(answer)).toContain('memory notes');
  });
});

describe.runIf(windows)('searching the web', () => {
  const setting = (n: number) => chat.codex.servers[n]!.input.config.find((entry) => entry.startsWith('web_search='));
  const onKey = async (usesKey: boolean): Promise<void> => {
    await chat.clean();
    chat = new EngineChat({ usesKey: () => usesKey });
  };

  it("follows the profile's web switch and, when off, is off in Codex too", async () => {
    await onKey(true);
    await chat.send('one');
    chat.policy = policy({ agentWeb: false });
    await chat.send('two');
    expect([setting(0), setting(1)]).toEqual(['web_search="live"', 'web_search="disabled"']);
    // One process can't be used for both.
    expect(chat.codex.servers.map((server) => server.alive)).toEqual([false, true]);
  });

  it('is off on a ChatGPT plan, whatever the switch says', async () => {
    await chat.send('one');
    expect(setting(0)).toBe('web_search="disabled"');
    await onKey(false);
    await chat.send('one');
    expect(setting(0)).toBe('web_search="disabled"');
  });

  it('is off for a title', async () => {
    await onKey(true);
    await chat.send('one', { purpose: 'utility' });
    expect(setting(0)).toBe('web_search="disabled"');
  });

  it('a search that was allowed is shown, and one nobody checked ends the reply', async () => {
    await onKey(true);
    const item = (id: string) => ({ type: 'webSearch', id, query: 'herons', action: { type: 'search', query: 'herons', queries: null }, results: [] });
    chat.codex.scripts = [async (turn) => {
      await turn.check('w', 'webrun', { search_query: [{ q: 'herons' }] });
      turn.item('started', { ...item('w'), query: '', action: null, results: null });
      turn.item('completed', item('w'));
      turn.done();
    }, (turn) => { turn.item('started', item('z')); turn.done(); }];
    const fine = await chat.send('x');
    expect(fine.error).toBeUndefined();
    expect(fine.events).toContainEqual({ type: 'tool-call', id: 'w', name: 'WebSearch', args: { query: 'herons' } });
    expect((await chat.send('y')).error?.message).toContain('had not checked');
    expect(unchecked()).toHaveLength(1);
  });
});
