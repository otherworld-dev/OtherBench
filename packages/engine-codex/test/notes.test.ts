import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlanGate, PLAN_REFUSAL } from '@otherbench/core/domain/thread-tools.js';
import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import type { UserAsk } from '@otherbench/core/ports/tool-provider.js';
import { CodexRequestError } from '../src/app-server.js';
import { ReplyNotes } from '../src/notes.js';
import { EngineChat, type Outcome } from './engine-chat.js';
import { windows } from './hook-helpers.js';
import type { ScriptedTurn } from './scripted-codex.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let chat: EngineChat;
/** What the engine gave back, a list for each time. */
let dropped: string[][];
beforeEach(() => {
  chat = new EngineChat({ chatSettings: () => ({ autoMode: false }) });
  dropped = [];
  chat.engine.onBackground((event) => void (event.type === 'notes-dropped' && dropped.push(event.noteIds)));
});
afterEach(() => chat.clean());

const note = (id: string, text = id, attachments: { attachmentId: string; mime: string; filename: string }[] = []) => ({ id, text, attachments });
/** The reply's id is the next message's but one: the user's comes first. */
const nextReply = (): string => `m${Number(/\d+$/.exec(chat.message('user', '').id)![0]) + 2}`;
const add = (id: string, text?: string, attachments?: Parameters<typeof note>[2]): Promise<boolean> => chat.engine.sendToReply(reply, note(id, text, attachments));
const steers = (): any[] => chat.codex.asked('turn/steer');
/** What the chat shows of a reply, in order. */
const shown = (o: Outcome): string[] => o.events.flatMap((e: EngineEvent) => (e.type === 'text-delta' ? [e.text] : e.type === 'note-picked' ? [`note ${e.noteId}`] : e.type === 'notice' ? [`notice ${e.text}`] : e.type === 'error' ? ['error'] : e.type === 'finish' ? ['finish'] : []));
const waitFor = (test: () => void): Promise<void> => vi.waitFor(test, { timeout: 3_000, interval: 5 });
const later = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));
/** The next message starts a thread of its own, with the history. */
const startsAfresh = async (): Promise<void> => {
  chat.codex.scripts = [(turn) => turn.done()];
  const before = chat.codex.asked('turn/start').at(-1).threadId;
  await chat.send('and now?');
  const { threadId, input } = chat.codex.asked('turn/start').at(-1);
  expect(threadId).not.toBe(before);
  expect(input[0].text).toMatch(/<otherbench-history>[^]*and now\?$/);
};
const goesOn = async (): Promise<void> => {
  chat.codex.scripts = [(turn) => turn.done()];
  const before = chat.codex.asked('turn/start').at(-1).threadId;
  await chat.send('and now?');
  expect(chat.codex.asked('turn/start').at(-1)).toMatchObject({ threadId: before, input: [{ text: 'and now?' }] });
};

let reply: string;
beforeEach(() => void (reply = nextReply()));

describe.runIf(windows)('a message sent while Codex works', () => {
  it('is steered in and folded where Codex read it', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.scripts = [async (turn) => {
      turn.text('One.');
      sent = add('n1', 'also the footer');
      await turn.read();
      turn.text('Two.');
      turn.done();
    }];
    const out = await chat.send('x');
    expect(await sent).toBe(true);
    expect(shown(out)).toEqual(['One.', 'note n1', expect.stringContaining('Two.'), 'finish']);
    expect(steers()).toEqual([{ threadId: 'th-1', expectedTurnId: 'turn-1', clientUserMessageId: 'n1', input: [{ type: 'text', text: 'also the footer', text_elements: [] }] }]);
    expect(dropped).toEqual([]);
    expect(chat.engine.knowsNote('n1')).toBe(false);
    await goesOn();
  });

  it('is folded where a real Codex read it', async () => {
    const said = readFileSync(new URL('./fixtures/steer.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method: string; params: any });
    chat.codex.scripts = [async (turn) => {
      const sent = [add('note-1', 'plum'), add('note-2', 'pear')];
      expect(await Promise.all(sent)).toEqual([true, true]);
      for (const { method, params } of said) {
        const { item } = params;
        if (item && item.type !== 'userMessage' && item.type !== 'agentMessage') continue;
        if (/^item\/(agentMessage|started|completed)/.test(method)) turn.say(method, { ...params, threadId: turn.threadId, turnId: turn.id });
      }
      turn.done();
    }];
    const parts = shown(await chat.send('x')).join('').split(/note (note-\d)/);
    expect(parts.filter((_, i) => i % 2 === 1)).toEqual(['note-1', 'note-2']);
    expect(parts[2]).toMatch(/finish with “plum”[^]*keep the checklist$/);
    expect(parts[4]).toMatch(/plum pear/);
  });

  it('is refused by a turn that just ended or takes none, and the thread goes on', async () => {
    const refusals = ['no active turn to steer', 'cannot steer a compact turn'];
    const said: boolean[] = [];
    chat.codex.answers['turn/steer'] = () => { throw new CodexRequestError('turn/steer', -32600, refusals.shift()!, { codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } } }); };
    chat.codex.scripts = [async (turn) => { said.push(await add('n1'), await add('n2')); turn.done(); }];
    expect(shown(await chat.send('x'))).toEqual(['finish']);
    expect(said).toEqual([false, false]);
    expect(dropped).toEqual([]);
    await goesOn();
  });

  it('sent as the turn ends is refused, not sent on', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.answers['thread/backgroundTerminals/clean'] = async () => { sent ??= add('n1'); await later(); return {}; };
    await chat.send('x');
    expect(await sent).toBe(false);
    expect(steers()).toEqual([]);
    expect(await add('n2')).toBe(false);
    await goesOn();
  });

  it('that Codex took and never read is given back, and the next message starts a thread of its own', async () => {
    chat.codex.scripts = [async (turn) => { expect(await add('n1')).toBe(true); turn.done(); }];
    expect(shown(await chat.send('x'))).toEqual(['finish']);
    expect(dropped).toEqual([['n1']]);
    expect(chat.engine.knowsNote('n1')).toBe(false);
    await startsAfresh();
    await goesOn();
  });

  it('that Codex answers for only once the reply is over is refused, and may be in the thread', async () => {
    let sent: Promise<boolean> | undefined;
    let answer!: () => void;
    chat.codex.answers['turn/steer'] = () => new Promise((resolve) => (answer = () => resolve({ turnId: 'turn-1' })));
    chat.codex.scripts = [async (turn) => { sent = add('n1'); await waitFor(() => expect(steers()).toHaveLength(1)); turn.done(); }];
    await chat.send('x');
    setTimeout(answer, 20);
    await startsAfresh();
    expect(await sent).toBe(false);
    expect(dropped).toEqual([]);
  });

  it('that Codex never answers for is refused soon after the reply is over, and may be in the thread', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.answers['turn/steer'] = () => new Promise(() => {});
    chat.codex.scripts = [async (turn) => { sent = add('n1'); await waitFor(() => expect(steers()).toHaveLength(1)); turn.done(); }];
    await chat.send('x');
    const given = await Promise.race([sent, new Promise((resolve) => setTimeout(resolve, 2_000, 'still waiting'))]);
    expect(given).toBe(false);
    expect(dropped).toEqual([]);
    await startsAfresh();
  });

  it('says to a /compact after one was given back that the next message starts a new thread', async () => {
    chat.codex.scripts = [async (turn) => { await add('n1'); turn.done(); }];
    await chat.send('x');
    expect((await chat.send('/compact')).error?.message).toBe("Your next message starts a new Codex thread with this chat's history, so there's nothing to compact yet.");
    await startsAfresh();
  });

  it('whose image can not be loaded does not have the next one refused', async () => {
    const said: unknown[] = [];
    chat.codex.scripts = [async (turn) => {
      said.push(await add('n1', 'look', [{ attachmentId: 'a', mime: 'image/png', filename: 'a.png' }]).catch(() => 'failed'), await add('n2'));
      if (said[1] === true) await turn.read();
      turn.done();
    }];
    const out = await chat.send('x', { loadAttachment: async () => { throw new Error('gone'); } });
    expect(said).toEqual(['failed', true]);
    expect(shown(out)).toEqual(['note n2', 'finish']);
  });

  it.each(['unread', 'read, but not shown'])('is given back at Stop (%s), and the next message starts a thread of its own', async (how) => {
    const stop = new AbortController();
    chat.codex.scripts = [async (turn) => {
      expect(await add('n1')).toBe(true);
      if (how !== 'unread') { void turn.read(); }
      stop.abort();
    }];
    expect(shown(await chat.send('x', { signal: stop.signal }))).toEqual([]);
    expect(dropped).toEqual([['n1']]);
    await startsAfresh();
  });

  it('read just before Stop stays in the reply, and the thread goes on', async () => {
    const stop = new AbortController();
    chat.codex.scripts = [async (turn) => { void add('n1'); await turn.read(); }];
    const out = await chat.send('x', { signal: stop.signal }, (event) => { if (event.type === 'note-picked') setTimeout(() => stop.abort(), 10); });
    expect(shown(out)).toEqual(['note n1']);
    expect(dropped).toEqual([]);
    await goesOn();
  });

  it.each(['fails', 'loses its process'])('is given back when the reply %s', async (how) => {
    chat.codex.scripts = [async (turn) => {
      expect(await add('n1')).toBe(true);
      if (how === 'fails') turn.complete('failed', { message: 'No.', codexErrorInfo: null, additionalDetails: null });
      else turn.server.crash(3);
    }];
    expect(shown(await chat.send('x'))).toEqual(['error']);
    expect(dropped).toEqual([['n1']]);
    await startsAfresh();
  });

  it('that Codex died over is refused once', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.answers['turn/steer'] = (_params, server) => { server.crash(3); return new Promise(() => {}); };
    chat.codex.scripts = [() => void (sent = add('n1'))];
    expect(shown(await chat.send('x'))).toEqual(['error']);
    expect(await sent).toBe(false);
    expect(dropped).toEqual([]);
    await startsAfresh();
  });

  it('two with the same words are each folded once, in the order they were sent', async () => {
    let free!: (bytes: Buffer) => void;
    const loadAttachment = (): Promise<Buffer> => new Promise((resolve) => (free = resolve));
    chat.codex.scripts = [async (turn) => {
      // The first one's image takes longer to read than the second one's words.
      const sent = [add('n1', 'again', [{ attachmentId: 'a', mime: 'image/png', filename: 'a.png' }]), add('n2', 'again')];
      await later();
      expect(steers()).toEqual([]);
      free(PNG);
      expect(await Promise.all(sent)).toEqual([true, true]);
      await turn.read();
      turn.done();
    }];
    expect(shown(await chat.send('x', { loadAttachment }))).toEqual(['note n1', 'note n2', 'finish']);
    expect(steers().map((one) => one.clientUserMessageId)).toEqual(['n1', 'n2']);
  });

  it('one that already waits behind a refused one is refused too, and a later one is not', async () => {
    let refuse = (): void => {};
    const said: boolean[] = [];
    chat.codex.scripts = [async (turn) => {
      const { answers } = chat.codex;
      answers['turn/steer'] = () => new Promise((_, reject) => (refuse = () => reject(new CodexRequestError('turn/steer', -32600, 'no'))));
      const sent = [add('n1'), add('n2')];
      await waitFor(() => expect(steers()).toHaveLength(1));
      delete answers['turn/steer'];
      refuse();
      said.push(...(await Promise.all(sent)), await add('n3'));
      await turn.read();
      turn.done();
    }];
    expect(shown(await chat.send('x'))).toEqual(['note n3', 'finish']);
    expect(said).toEqual([false, false, true]);
  });

  it('sent before the turn has begun waits for it', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.answers['windowsSandbox/readiness'] = async () => { sent = add('n1'); await later(); return { status: 'ready' }; };
    chat.codex.scripts = [async (turn) => { await turn.read(); turn.done(); }];
    expect(shown(await chat.send('x'))).toEqual(['note n1', 'finish']);
    expect(await sent).toBe(true);
  });

  it('is refused when no turn comes for it in good time', async () => {
    chat.messages = [chat.message('user', 'x')];
    expect(await new ReplyNotes(chat.request(), 20, 20).send(note('n1'))).toBe(false);
  });

  it("carries its images, and names what isn't sent, as a message does", async () => {
    const files = [{ attachmentId: 'a', mime: 'image/png', filename: 'a.png' }, { attachmentId: 'b', mime: 'application/pdf', filename: 'spec.pdf' }];
    chat.codex.scripts = [async (turn) => { void add('n1', 'look', files); await turn.read(); turn.done(); }];
    const out = await chat.send('x', { loadAttachment: async () => PNG });
    expect(steers()[0].input).toEqual([
      { type: 'text', text: expect.stringMatching(/^look\n\n\(Attached files not sent[^]*spec\.pdf/), text_elements: [] },
      { type: 'image', url: `data:image/png;base64,${PNG.toString('base64')}` },
    ]);
    expect(shown(out)).toEqual(['note n1', 'notice Not sent to Codex (only images are): spec.pdf.', 'finish']);
  });

  it('can be taken back while its images are read, and not once Codex has it', async () => {
    let free!: (bytes: Buffer) => void;
    chat.codex.scripts = [async (turn) => {
      const sent = add('n1', 'look', [{ attachmentId: 'a', mime: 'image/png', filename: 'a.png' }]);
      await later();
      expect(chat.engine.knowsNote('n1')).toBe(true);
      expect(await chat.engine.withdrawNote('n1')).toBe(true);
      free(PNG);
      expect(await sent).toBe(false);
      expect(await add('n2')).toBe(true);
      expect(await chat.engine.withdrawNote('n2')).toBe(false);
      expect(chat.engine.knowsNote('n2')).toBe(true);
      await turn.read();
      expect(chat.engine.knowsNote('n2')).toBe(true);
      turn.done();
    }];
    expect(shown(await chat.send('x', { loadAttachment: () => new Promise((resolve) => (free = resolve)) }))).toEqual(['note n2', 'finish']);
    expect(steers()).toHaveLength(1);
  });

  it('is refused by a reply that compacts, a side call and one that is not there', async () => {
    await chat.send('x');
    const said: Promise<boolean>[] = [];
    const usual = chat.engine.sendToReply.bind(chat.engine);
    reply = nextReply();
    chat.codex.answers['thread/compact/start'] = ({ threadId }, server) => {
      said.push(usual(reply, note('n1')));
      setTimeout(() => { server.say('turn/started', { threadId, turn: { id: 'k' } }); server.say('item/completed', { threadId, turnId: 'k', item: { type: 'contextCompaction', id: 'i' } }); server.say('turn/completed', { threadId, turn: { id: 'k', status: 'completed', error: null } }); }, 20);
      return {};
    };
    expect((await chat.send('/compact')).error).toBeUndefined();
    reply = nextReply();
    chat.codex.scripts = [async (turn) => { said.push(usual(reply, note('n2')), usual('nobody', note('n3'))); await later(); turn.done(); }];
    await chat.send('title?', { purpose: 'utility' });
    expect(await Promise.all(said)).toEqual([false, false, false]);
    expect(steers()).toEqual([]);
  });

  it('ends what Codex was thinking of, which it then never finishes', async () => {
    chat.codex.scripts = [async (turn) => { turn.item('started', { type: 'reasoning', id: 'r', summary: [], content: [] }); void add('n1'); await turn.read(); turn.text('Yes.'); turn.done(); }];
    const thinking = (await chat.send('x')).events.flatMap((e) => (e.type === 'thinking' ? [e.since === null ? 'over' : 'thinking'] : e.type === 'text-delta' ? ['text'] : []));
    expect(thinking).toEqual(['thinking', 'over', 'text']);
  });
});

describe.runIf(windows)('a message sent while Codex works, in Plan mode', () => {
  let asks: UserAsk[];
  const planning = () => ({ plan: createPlanGate() });
  const propose = (turn: ScriptedTurn): Promise<unknown> => turn.ownTool('p1', 'propose_plan', { plan: '1. Change a.txt' });
  const approve = (): void => void chat.hooks.provider.answerAsk(asks[0]!.id, { approve: true });
  beforeEach(async () => {
    chat.tools = await chat.hooks.provider.listTools(chat.policy);
    asks = [];
    chat.hooks.provider.onApprovalEvent((event) => void (event.type === 'ask' && asks.push(event.ask)));
  });

  it('goes to the turn that plans, and does not open the plan', async () => {
    let checked: unknown;
    chat.codex.scripts = [async (turn) => { void add('n1', 'go ahead, change it'); await turn.read(); checked = await turn.check('c', 'Bash', { command: 'npm test' }); turn.done(); }];
    const out = await chat.send('x', planning());
    expect(shown(out)).toEqual(['note n1', 'finish']);
    expect(checked).toEqual({ deny: PLAN_REFUSAL });
    expect(chat.codex.servers).toHaveLength(1);
  });

  it('goes to the turn that carries the plan out once it is approved', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.scripts = [async (turn) => {
      const answered = propose(turn);
      await waitFor(() => expect(asks).toHaveLength(1));
      approve();
      await answered;
      sent = add('n1');
      await later();
      turn.done();
    }, async (turn) => { await turn.read(); turn.text('Done.'); turn.done(); }];
    expect(shown(await chat.send('x', planning()))).toEqual(['note n1', 'Done.', 'finish']);
    expect(await sent).toBe(true);
    expect(steers()).toMatchObject([{ expectedTurnId: 'turn-2' }]);
    expect(chat.codex.servers.map((server) => server.requests.filter((r) => r.method === 'turn/steer').length)).toEqual([0, 1]);
    await goesOn();
  });

  it('is refused when that turn never begins', async () => {
    let sent: Promise<boolean> | undefined;
    chat.codex.scripts = [async (turn) => {
      const answered = propose(turn);
      await waitFor(() => expect(asks).toHaveLength(1));
      approve();
      await answered;
      chat.codex.answers['turn/start'] = () => { throw new CodexRequestError('turn/start', -32600, 'No.'); };
      sent = add('n1');
      turn.done();
    }];
    expect(shown(await chat.send('x', planning())).at(-1)).toBe('error');
    expect(await sent).toBe(false);
    expect([steers(), dropped]).toEqual([[], []]);
  });

  it('that the planning turn took and never read is not sent again, and is given back once, at the end', async () => {
    chat.codex.scripts = [async (turn) => {
      const answered = propose(turn);
      await waitFor(() => expect(asks).toHaveLength(1));
      expect(await add('n1')).toBe(true);
      approve();
      await answered;
      turn.done();
    }, (turn) => { expect(dropped).toEqual([]); turn.done(); }];
    expect(shown(await chat.send('x', planning()))).toEqual(['finish']);
    expect(steers()).toHaveLength(1);
    expect(dropped).toEqual([['n1']]);
    await startsAfresh();
  });
});
