import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlanGate, PLAN_APPROVED, PLAN_REFUSAL } from '@otherbench/core/domain/thread-tools.js';
import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import type { ToolSpec, UserAsk } from '@otherbench/core/ports/tool-provider.js';
import { CodexRequestError } from '../src/app-server.js';
import { EngineChat, type Outcome } from './engine-chat.js';
import { policy, windows } from './hook-helpers.js';
import { readToml } from './read-toml.js';
import { ScriptedTurn, type Script, type ScriptedServer } from './scripted-codex.js';

type Reply = Parameters<EngineChat['hooks']['provider']['answerAsk']>[1];

let chat: EngineChat;
let asks: UserAsk[];
/** What the person says to each plan, in turn; null leaves its card waiting. */
let replies: (Reply | null)[];
/** As in turn.ts: closed again for each reply. */
const planning = () => ({ plan: createPlanGate() });

async function start(...deps: ConstructorParameters<typeof EngineChat>): Promise<void> {
  chat = new EngineChat(...deps);
  chat.tools = await chat.hooks.provider.listTools(chat.policy);
  asks = [];
  replies = [];
  chat.hooks.provider.onApprovalEvent((event) => {
    if (event.type !== 'ask') return;
    asks.push(event.ask);
    const reply = replies.length > 0 ? replies.shift()! : { approve: true as const };
    if (reply) queueMicrotask(() => chat.hooks.provider.answerAsk(event.ask.id, reply));
  });
}
beforeEach(() => start({ chatSettings: () => ({ autoMode: false }) }));
afterEach(() => chat.clean());

const textOf = (result: any): string => result.content[0].text as string;
const propose = (turn: ScriptedTurn, id = 'p1'): Promise<any> => turn.ownTool(id, 'propose_plan', { plan: '1. Change a.txt' });
const plan: Script = async (turn) => {
  turn.text('Looking.');
  await propose(turn);
  turn.text('Approved.');
  turn.done();
};
const writable = ({ input }: ScriptedServer): string[] => {
  const { filesystem } = (readToml(input.config).permissions as any).otherbench as { filesystem: Record<string, string> };
  return Object.keys(filesystem).filter((path) => filesystem[path] === 'write');
};
const toolResults = (o: Outcome) => o.events.filter((e): e is Extract<EngineEvent, { type: 'tool-result' }> => e.type === 'tool-result');
const ends = (o: Outcome) => o.events.filter((e) => e.type === 'finish' || e.type === 'error');
const alive = (): boolean[] => chat.codex.servers.map((server) => server.alive);

describe.runIf(windows)('Plan mode', () => {
  it('while planning nothing is writable and only read commands run', async () => {
    let said: unknown[] = [];
    chat.codex.scripts = [async (turn) => {
      await turn.command('r', 'Get-ChildItem');
      said = [await turn.check('c', 'Bash', { command: 'npm test' }), await turn.check('w', 'apply_patch', { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' })];
      const { decision } = await turn.escalate('r', 'Get-ChildItem');
      said.push(decision);
      turn.done();
    }];
    const reply = await chat.send('x', { ...planning(), autoMode: true });
    expect(reply.error).toBeUndefined();
    expect(writable(chat.codex.last)).toEqual([]);
    expect(said).toEqual([{ deny: PLAN_REFUSAL }, { deny: PLAN_REFUSAL }, 'decline']);
    expect(chat.hooks.cards).toEqual([]);
    expect(toolResults(reply).map((e) => [e.name, e.isError])).toEqual([['CodexRead', false], ['PowerShell', true], ['apply_patch', true]]);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('propose_plan raises the plan card', async () => {
    chat.codex.scripts = [plan, (turn) => turn.done()];
    await chat.send('x', planning());
    expect(asks).toMatchObject([{ kind: 'plan', plan: '1. Change a.txt' }]);
  });

  it("approval restarts the thread with the profile's limits and carries on", async () => {
    let answer = '';
    chat.codex.scripts = [async (turn) => {
      turn.text('Looking.');
      answer = textOf(await propose(turn));
      turn.usage(100, 10);
      turn.done();
    }, async (turn) => {
      turn.text('Doing it.');
      await turn.patch('w', 'a.txt');
      turn.usage(150, 15, 50);
      turn.done();
    }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toEqual([expect.objectContaining({ type: 'finish', usage: expect.objectContaining({ contextTokens: 50 }) })]);
    expect(reply.text).toBe('Looking.Doing it.');
    expect(alive()).toEqual([false, true]);
    expect(chat.codex.servers.map((server) => writable(server).includes(chat.hooks.work))).toEqual([false, true]);
    // The same thread, told to go on.
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
    expect(chat.codex.asked('thread/resume')).toMatchObject([{ threadId: 'th-1' }]);
    expect(chat.codex.asked('thread/inject_items')).toEqual([]);
    const [, second] = chat.codex.asked('turn/start');
    expect(second.input).toHaveLength(1);
    expect(second.input[0].text).toMatch(/approved your plan/);
    // Codex is told to end its turn; the chat keeps what the tool said.
    expect(answer).toMatch(/end your turn/i);
    expect(toolResults(reply)[0]).toMatchObject({ name: 'propose_plan', result: PLAN_APPROVED, isError: false });
    expect(toolResults(reply)[1]).toMatchObject({ name: 'apply_patch', isError: false });
  });

  it('counts what both turns used, and parts their words', async () => {
    chat.codex.scripts = [async (turn) => { await propose(turn); turn.usage(100, 10); turn.text('Right.'); turn.done(); }, (turn) => { turn.usage(180, 14, 80); turn.text('Done.'); turn.done(); }];
    // Codex counts for the whole thread: the last call read 80 and wrote 4.
    const reply = await chat.send('x', planning());
    expect(reply.text).toBe('Right.\n\nDone.');
    const { usage } = reply.events.at(-1) as Extract<EngineEvent, { type: 'finish' }>;
    expect(usage.tokensIn).toBe(180);
  });

  it('refusal keeps it read-only, and it can propose again', async () => {
    replies = [{ changes: 'Smaller.' }, { approve: true }];
    const said: unknown[] = [];
    chat.codex.scripts = [async (turn) => {
      said.push(textOf(await propose(turn)));
      said.push(await turn.check('c', 'Bash', { command: 'npm test' }));
      await propose(turn, 'p2');
      turn.done();
    }, async (turn) => { await turn.command('d', 'npm test'); turn.done(); }];
    const reply = await chat.send('x', planning());
    expect(reply.error).toBeUndefined();
    expect(said).toEqual([expect.stringContaining('Smaller.'), { deny: PLAN_REFUSAL }]);
    expect(asks).toHaveLength(2);
    expect(chat.codex.servers).toHaveLength(2);
    expect(toolResults(reply).at(-1)).toMatchObject({ name: 'PowerShell', isError: false });
  });

  it('a reply whose plan is never approved stays in its one process', async () => {
    replies = [{ changes: 'No.' }];
    const reply = await (chat.codex.scripts = [plan], chat.send('x', planning()));
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('once the plan is approved nothing more runs in the process it planned in', async () => {
    const said: unknown[] = [];
    chat.codex.scripts = [async (turn) => {
      await propose(turn);
      said.push(await turn.check('a', 'Bash', { command: 'npm test' }), await turn.check('b', 'Bash', { command: 'Get-ChildItem' }));
      said.push(textOf(await turn.ownTool('c', 'write_file', { path: 'a.txt', content: 'x' }).catch(() => ({ content: [{ text: 'refused' }] }))));
      turn.done();
    }, (turn) => turn.done()];
    chat.hooks.answer = null;
    await chat.send('x', planning());
    for (const one of said.slice(0, 2)) expect(one).toEqual({ deny: expect.stringMatching(/end your turn/i) });
    expect(chat.hooks.cards).toEqual([]);
  });

  it('a turn that goes on after the approval is ended, and the reply still carries on', async () => {
    await chat.clean();
    await start({ waits: { cleanMs: 200, resultsMs: 100, planMs: 30 } });
    chat.codex.scripts = [async (turn) => { await propose(turn); turn.text('Still going.'); }, (turn) => { turn.text('Done.'); turn.done(); }];
    const reply = await chat.send('x', planning());
    expect(chat.codex.asked('turn/interrupt')).toHaveLength(1);
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
    expect(reply.text).toBe('Still going.\n\nDone.');
  });

  it('so is one that takes no notice of that, with its process', async () => {
    await chat.clean();
    await start({ waits: { cleanMs: 100, resultsMs: 100, planMs: 30 } });
    chat.codex.answers['turn/interrupt'] = () => new Promise(() => {});
    chat.codex.scripts = [async (turn) => { await propose(turn); }, (turn) => { turn.text('Done.'); turn.done(); }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
    expect(reply.text).toBe('Done.');
    expect(alive()).toEqual([false, true]);
  });

  it('a failure after the approval still fails the reply', async () => {
    chat.codex.scripts = [async (turn) => { await propose(turn); turn.complete('failed', { message: 'Boom', codexErrorInfo: 'other', additionalDetails: null }); }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: 'Boom' } }]);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('so does something nobody had allowed', async () => {
    chat.codex.scripts = [async (turn) => { await propose(turn); turn.running('u', 'npm test'); turn.done(); }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: expect.stringContaining('had not checked') } }]);
    expect(chat.codex.servers).toHaveLength(1);
    expect(alive()).toEqual([false]);
  });

  it('so does something that ran as the process it planned in was being closed', async () => {
    let turn!: ScriptedTurn;
    chat.codex.answers['thread/backgroundTerminals/clean'] = () => { setTimeout(() => turn.running('u', 'npm test'), 20); return new Promise((resolve) => setTimeout(resolve, 50, {})); };
    chat.codex.scripts = [async (t) => { turn = t; await propose(t); t.done(); }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: expect.stringContaining('had not checked') } }]);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
    expect(alive()).toEqual([false]);
  });

  it('or after that, until it is gone', async () => {
    let turn!: ScriptedTurn;
    chat.codex.scripts = [async (t) => {
      turn = t;
      const { server } = t;
      const close = server.close.bind(server);
      let closing: Promise<void> | undefined;
      server.close = () => (closing ??= (async () => { await Promise.resolve(); turn.running('u', 'npm test'); await close(); })());
      await propose(t);
      t.done();
    }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: expect.stringContaining('had not checked') } }]);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
  });

  it('the process it planned in is gone before another starts', async () => {
    let before: boolean[] = [];
    await chat.clean();
    await start({ exe: async () => { before = alive(); return 'C:\\codex\\codex.exe'; } });
    chat.codex.scripts = [plan, (turn) => turn.done()];
    await chat.send('x', planning());
    expect(before).toEqual([false]);
    expect(alive()).toEqual([false, true]);
  });

  it('a call it makes between the two is refused', async () => {
    let said: unknown[] = [];
    let turn!: ScriptedTurn;
    chat.codex.answers['thread/backgroundTerminals/clean'] = async () => {
      said = [await turn.server.hook({ turn_id: turn.id, tool_use_id: 'late', tool_name: 'Bash', tool_input: { command: 'Get-ChildItem' }, cwd: turn.cwd }), await turn.escalate('late', 'Get-ChildItem')];
      return {};
    };
    chat.codex.scripts = [async (t) => { turn = t; await propose(t); t.done(); }, (t) => t.done()];
    const reply = await chat.send('x', planning());
    expect(said).toEqual([{ deny: expect.any(String) }, { decision: 'decline' }]);
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
  });

  it('a card that waits beside the plan ends as the plan is approved', async () => {
    chat.policy = policy({ approvalMode: 'always_ask' });
    chat.tools = await chat.hooks.provider.listTools(chat.policy);
    chat.hooks.answer = null;
    replies = [null];
    const ended: string[] = [];
    chat.hooks.provider.onApprovalEvent((event) => { if (event.type === 'resolved') ended.push(event.requestId); });
    let said: unknown;
    chat.codex.scripts = [async (turn) => {
      const waits = turn.check('r', 'Bash', { command: 'Get-ChildItem' });
      const planned = propose(turn);
      await vi.waitFor(() => expect([chat.hooks.cards.length, asks.length]).toEqual([1, 1]));
      chat.hooks.provider.answerAsk(asks[0]!.id, { approve: true });
      // Nobody answers it.
      said = await waits;
      await planned;
      turn.done();
    }, (turn) => turn.done()];
    const reply = await chat.send('x', planning());
    expect(said).toEqual({ deny: expect.stringMatching(/end your turn/i) });
    expect(ended).toContain(chat.hooks.cards[0]!.id);
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
  });

  it('a profile that may change nothing carries on in the same turn', async () => {
    chat.policy = policy({ fs: 'read' });
    chat.tools = await chat.hooks.provider.listTools(chat.policy);
    let answer = '';
    chat.codex.scripts = [async (turn) => { answer = textOf(await propose(turn)); await turn.command('c', 'npm test'); turn.done(); }];
    const reply = await chat.send('x', planning());
    expect(answer).toBe(PLAN_APPROVED);
    expect(toolResults(reply).at(-1)).toMatchObject({ name: 'PowerShell', isError: false });
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('a plan approved in Auto is carried out in Auto', async () => {
    await chat.clean();
    await start({ chatSettings: () => ({ autoMode: true }) });
    chat.codex.scripts = [plan, async (turn) => { await turn.command('c', 'npm test'); turn.done(); }];
    const reply = await chat.send('x', { ...planning(), autoMode: true });
    expect(reply.error).toBeUndefined();
    // Auto doesn't answer the plan itself.
    expect(asks).toHaveLength(1);
    expect(chat.hooks.cards).toEqual([]);
    expect(chat.hooks.audit().at(-1)).toMatchObject({ tool: 'PowerShell', grantedBy: 'auto:codex' });
  });

  it('nobody to approve it leaves it read-only', async () => {
    let answer = '';
    chat.codex.scripts = [async (turn) => { answer = textOf(await propose(turn)); turn.done(); }];
    const reply = await chat.send('x', { ...planning(), unattended: true, autoMode: true });
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
    expect(answer).toContain('Nobody can approve a plan');
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('a page or a picture counts for the whole reply: its signal is one object, and ends with it', async () => {
    const seen: AbortSignal[] = [];
    const look: ToolSpec = { name: 'mcp__deck__get', description: 'd', parameters: { type: 'object', properties: {} }, risk: 'read', source: 'mcp', serverId: 's', execute: async (_args, ctx) => (seen.push(ctx.signal), 'ok') };
    chat.tools = [...chat.tools, look];
    const open: boolean[] = [];
    chat.codex.scripts = [async (turn) => { await turn.ownTool('g', 'deck__get', {}); await propose(turn); turn.done(); }, async (turn) => { open.push(seen[0]!.aborted); turn.done(); }];
    await chat.send('x', planning());
    expect(open).toEqual([false]);
    await vi.waitFor(() => expect(seen[0]!.aborted).toBe(true));
  });
});

describe.runIf(windows)('the message after a plan', () => {
  it('in Plan mode still, starts closed again and has the same thread', async () => {
    let said: unknown;
    chat.codex.scripts = [plan, (turn) => turn.done(), async (turn) => { said = await turn.check('c', 'Bash', { command: 'npm test' }); turn.done(); }];
    await chat.send('x', planning());
    await chat.send('y', planning());
    expect(said).toEqual({ deny: PLAN_REFUSAL });
    expect(chat.codex.servers.map((server) => writable(server).length > 0)).toEqual([false, true, false]);
    expect(alive()).toEqual([false, false, true]);
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
    expect(chat.codex.asked('turn/start')[2]).toMatchObject({ threadId: 'th-1', input: [{ text: 'y' }] });
  });

  it('without it uses the process that carried it out', async () => {
    chat.codex.scripts = [plan, (turn) => turn.done()];
    await chat.send('x', planning());
    await chat.send('y');
    expect(chat.codex.servers).toHaveLength(2);
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
  });

  it('/compact works in Plan mode, with nothing to approve', async () => {
    await chat.send('x');
    chat.codex.answers['thread/compact/start'] = ({ threadId }, server) => {
      const say = (method: string, params: object): void => server.say(method, { threadId, turnId: 'k1', ...params });
      setTimeout(() => { say('turn/started', { turn: { id: 'k1' } }); say('item/completed', { item: { type: 'contextCompaction', id: 'i' } }); say('turn/completed', { turn: { id: 'k1', status: 'completed', error: null } }); });
      return {};
    };
    const reply = await chat.send('/compact', planning());
    expect(ends(reply)).toMatchObject([{ type: 'finish' }]);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
  });

  it('a thread Codex summarised while planning is given its instructions again', async () => {
    chat.codex.scripts = [async (turn) => { turn.item('completed', { type: 'contextCompaction', id: 'i' }); await propose(turn); turn.done(); }, (turn) => turn.done()];
    const reply = await chat.send('x', planning());
    expect(chat.codex.asked('thread/inject_items')).toHaveLength(1);
    expect(reply.meta?.instructions).toEqual(expect.any(String));
  });
});

describe.runIf(windows)('Stop, in Plan mode', () => {
  it('during the plan card starts nothing more', async () => {
    replies = [null];
    chat.codex.scripts = [plan];
    const stop = new AbortController();
    const sent = chat.send('x', { ...planning(), signal: stop.signal });
    await vi.waitFor(() => expect(asks).toHaveLength(1));
    stop.abort();
    expect(ends(await sent)).toEqual([]);
    chat.codex.scripts = [(turn) => turn.done()];
    expect((await chat.send('y')).error).toBeUndefined();
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
    expect(chat.codex.asked('turn/start')).toHaveLength(2);
  });

  it('between the two processes starts no turn, and the next message carries on', async () => {
    const stop = new AbortController();
    chat.codex.answers['thread/resume'] = () => { stop.abort(); return new Promise(() => {}); };
    chat.codex.scripts = [plan];
    expect(ends(await chat.send('x', { ...planning(), signal: stop.signal }))).toEqual([]);
    expect(chat.codex.asked('turn/start')).toHaveLength(1);
    await vi.waitFor(() => expect(alive()).toEqual([false, false]));
    delete chat.codex.answers['thread/resume'];
    chat.codex.scripts = [(turn) => { turn.text('Hello again.'); turn.done(); }];
    expect(await chat.send('y')).toMatchObject({ text: 'Hello again.', error: undefined });
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
  });

  it('as the planning turn ends starts no second process', async () => {
    const stop = new AbortController();
    chat.codex.answers['thread/backgroundTerminals/clean'] = () => { stop.abort(); return {}; };
    chat.codex.scripts = [plan];
    expect(ends(await chat.send('x', { ...planning(), signal: stop.signal }))).toEqual([]);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('right after the switch interrupts the second turn', async () => {
    const stop = new AbortController();
    chat.codex.scripts = [plan, (turn) => turn.text('Working')];
    expect(ends(await chat.send('x', { ...planning(), signal: stop.signal }, (e) => e.type === 'text-delta' && e.text.includes('Working') && stop.abort()))).toEqual([]);
    await vi.waitFor(() => expect(chat.codex.last.requests.map((r) => r.method)).toContain('turn/interrupt'));
  });
});

describe.runIf(windows)('when the approved plan can not be started on', () => {
  const failed = async (): Promise<Outcome> => {
    chat.codex.scripts = [plan];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: expect.stringMatching(/plan was approved, but Codex couldn't start on it.*Send another message to carry on\./) } }]);
    chat.codex.answers = {};
    chat.codex.scripts = [(turn) => { turn.text('On it.'); turn.done(); }];
    expect(await chat.send('go on')).toMatchObject({ text: 'On it.', error: undefined });
    return reply;
  };

  it('because no second process starts, it says so, and the next message carries on', async () => {
    let starts = 0;
    await chat.clean();
    await start({ exe: async () => { if (++starts === 4) throw new Error('No Codex.'); return 'C:\\codex\\codex.exe'; } });
    await failed();
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
  });

  it('because Codex refuses the turn, it says so, and the next message carries on', async () => {
    chat.codex.answers['turn/start'] = (params, server) => {
      if (chat.codex.servers.length > 1) throw new CodexRequestError('turn/start', -32600, 'not now', {});
      const turn = new ScriptedTurn(server, params.threadId, 'turn-a');
      setTimeout(() => void plan(turn));
      return { turn: { id: 'turn-a' } };
    };
    await failed();
  });

  it('because its process ends as it is asked, it says so, and the next message carries on', async () => {
    chat.codex.answers['turn/start'] = (params, server) => {
      if (chat.codex.servers.length > 1) { server.crash(1, 'Boom'); return new Promise(() => {}); }
      const turn = new ScriptedTurn(server, params.threadId, 'turn-a');
      setTimeout(() => void plan(turn));
      return { turn: { id: 'turn-a' } };
    };
    await failed();
  });

  it('because the process it planned in can not be ended, it says so and starts no other', async () => {
    chat.codex.scripts = [async (turn) => {
      turn.server.close = async () => turn.server.crash(null);
      await propose(turn);
      turn.done();
    }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: expect.stringMatching(/plan was approved, but Codex couldn't start on it.*may still be running.*Send another message to carry on\./) } }]);
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('because the process it planned in ended by itself, the reply fails and the next message carries on', async () => {
    chat.codex.scripts = [async (turn) => { await propose(turn); turn.server.crash(1, 'Boom'); }];
    const reply = await chat.send('x', planning());
    expect(ends(reply)).toMatchObject([{ type: 'error', error: { message: expect.stringContaining('Boom') } }]);
    expect(chat.codex.servers).toHaveLength(1);
    chat.codex.scripts = [(turn) => { turn.text('On it.'); turn.done(); }];
    expect(await chat.send('go on')).toMatchObject({ text: 'On it.', error: undefined });
    expect(chat.codex.asked('thread/start')).toHaveLength(1);
  });

  it('because its thread can not be opened, it says so, and the next message carries on', async () => {
    chat.codex.answers['thread/resume'] = () => { throw new CodexRequestError('thread/resume', -32600, 'no rollout found', {}); };
    await failed();
  });
});
