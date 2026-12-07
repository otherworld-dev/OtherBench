import { describe, expect, it, vi } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { BackgroundTasks } from '../src/background.js';
import { LivePool, LiveProcess, NOTE_PICKED, PromptQueue, SELF_START_WAIT_MS, lifecycleOf, liveKey } from '../src/live.js';

/** A fake Claude Code output the test pushes messages into. */
function output() {
  const queued: SDKMessage[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const stream = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queued.length > 0) yield queued.shift()!;
        if (done) return;
        await new Promise<void>((r) => (wake = r));
        wake = null;
      }
    },
    interrupt: async () => undefined,
    stopTask: async () => undefined,
  };
  return {
    stream,
    emit: (m: object) => {
      queued.push(m as SDKMessage);
      wake?.();
    },
    end: () => {
      done = true;
      wake?.();
    },
  };
}

const text = (t: string) => ({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: t } } });
const result = (uuids?: string[]) => ({ type: 'result', subtype: 'success', is_error: false, usage: {}, ...(uuids ? { user_message_uuids: uuids } : {}) });
const tick = () => new Promise((r) => setTimeout(r, 0));

function process(out = output()) {
  const live = new LiveProcess('key', new PromptQueue(), new AbortController(), out.stream);
  const idle: SDKMessage[] = [];
  live.onIdle = (m) => idle.push(m);
  return { live, out, idle };
}

async function take(feed: AsyncIterable<SDKMessage>): Promise<SDKMessage[]> {
  const got: SDKMessage[] = [];
  for await (const m of feed) got.push(m);
  return got;
}

describe('LiveProcess', () => {
  it("hands the attached reply its turn up to its own result, and what comes after to idle handling", async () => {
    const { live, out, idle } = process();
    const feed = live.attach('u1');
    out.emit(text('one'));
    out.emit(result(['u1']));
    out.emit(text('stray'));
    const got = await take(feed);
    await tick();
    expect(got.map((m) => (m as { type: string }).type)).toEqual(['stream_event', 'result']);
    expect(idle).toEqual([text('stray')]);
  });

  it("doesn't end the reply on a result for another message", async () => {
    const { live, out, idle } = process();
    const feed = live.attach('u1');
    out.emit(result(['someone-else']));
    out.emit(text('mine'));
    out.emit(result(['u1']));
    const got = await take(feed);
    expect(got).toEqual([text('mine'), result(['u1'])]);
    expect(idle).toEqual([result(['someone-else'])]);
  });

  it('ends a reply on a result that names no message (an older Claude Code)', async () => {
    const { live, out } = process();
    const feed = live.attach('u1');
    out.emit(result());
    expect(await take(feed)).toEqual([result()]);
  });

  it('is free once the attached reply has its result', async () => {
    const { live, out } = process();
    void take(live.attach('u1'));
    let free = false;
    void live.whenFree().then(() => (free = true));
    await tick();
    expect(free).toBe(false);
    out.emit(result(['u1']));
    await tick();
    expect(free).toBe(true);
  });

  it('ends the attached feed when the output ends', async () => {
    const { live, out } = process();
    const feed = live.attach('u1');
    out.emit(text('half'));
    out.end();
    expect(await take(feed)).toEqual([text('half')]);
  });

  it("doesn't end a user's reply on the result of a turn Claude Code ran by itself", async () => {
    const { live, out, idle } = process();
    const feed = live.attach('u1');
    const selfResult = { type: 'result', subtype: 'success', is_error: false, usage: {}, user_message_uuids: [], origin: { kind: 'task-notification' } };
    out.emit(selfResult);
    out.emit(text('mine'));
    out.emit(result(['u1']));
    expect(await take(feed)).toEqual([text('mine'), result(['u1'])]);
    expect(idle).toEqual([selfResult]);
  });

  it('ends a self-started turn on its own result', async () => {
    const { live, out } = process();
    const feed = live.attach('self-1');
    const selfResult = { type: 'result', subtype: 'success', is_error: false, usage: {}, user_message_uuids: [], origin: { kind: 'task-notification' } };
    out.emit(text('carried on'));
    out.emit(selfResult);
    expect(await take(feed)).toEqual([text('carried on'), selfResult]);
  });
});

describe('LiveProcess and its permission mode', () => {
  it('follows the mode Claude Code reports, at the start of each turn and when it changes', async () => {
    const { live, out } = process();
    void take(live.attach('u1'));
    out.emit({ type: 'system', subtype: 'init', permissionMode: 'default' });
    await tick();
    expect(live.permissionMode).toBe('default');
    out.emit({ type: 'system', subtype: 'status', status: null, permissionMode: 'auto' });
    await tick();
    expect(live.permissionMode).toBe('auto');
  });

  it("leaves the mode out of the process key: it's switched on a live process, not a reason for a new one", () => {
    const own = { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: '' };
    const connection = { backend: 'claude', token: null };
    expect(liveKey({ cwd: 'x', permissionMode: 'auto' }, connection, own)).toBe(liveKey({ cwd: 'x', permissionMode: 'default' }, connection, own));
  });
});

describe('LivePool.takeWhenFree', () => {
  it("waits for a process that's busy with a turn before handing it out", async () => {
    const pool = new LivePool(60_000, 3);
    const { live, out } = process();
    live.sessionId = 's1';
    pool.release(live);
    void take(live.attach('self-started'));
    let taken: LiveProcess | null | undefined;
    void pool.takeWhenFree('s1', 'key').then((p) => (taken = p));
    await tick();
    expect(taken).toBeUndefined();
    out.emit(result(['self-started']));
    await tick();
    await tick();
    expect(taken).toBe(live);
  });

  it('waits for the turn a just-finished background task is starting before handing the process out', async () => {
    const pool = new LivePool(60_000, 3);
    const { live, out } = process();
    live.sessionId = 's1';
    live.background = new BackgroundTasks('chat-s1', () => {});
    live.background.handle({ type: 'system', subtype: 'task_started', task_id: 'k1', description: 'go test', task_type: 'local_bash', is_backgrounded: true });
    pool.release(live);
    out.emit({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: '', output_file: '' });
    await tick();
    let taken: LiveProcess | null | undefined;
    void pool.takeWhenFree('s1', 'key').then((p) => (taken = p));
    await tick();
    expect(taken).toBeUndefined();
    out.emit(text('Reading the test output'));
    await tick();
    void take(live.attach('self-started'));
    out.emit(result(['self-started']));
    await tick();
    await tick();
    expect(taken).toBe(live);
  });
});

describe('LivePool.makeRoom', () => {
  it('never closes a process that is running a turn, even the longest idle one', async () => {
    const pool = new LivePool(60_000, 1);
    const busy = process();
    busy.live.sessionId = 's1';
    busy.live.lastUsed = 0;
    pool.release(busy.live);
    void take(busy.live.attach('self-started'));
    const other = process();
    other.live.sessionId = 's2';
    pool.release(other.live);
    expect(busy.live.isClosed).toBe(false);
  });

  /** A pooled process with background task `taskId` running, unused since `lastUsed`. */
  function working(pool: LivePool, sessionId: string, taskId: string, lastUsed: number) {
    const proc = process();
    proc.live.sessionId = sessionId;
    proc.live.background = new BackgroundTasks('chat-' + sessionId, () => {});
    proc.live.background.handle({ type: 'system', subtype: 'task_started', task_id: taskId, description: 'implementer', task_type: 'local_agent', is_backgrounded: true });
    pool.release(proc.live);
    proc.live.lastUsed = lastUsed;
    return proc;
  }

  it('goes over the cap rather than close a process with a background task running', () => {
    const pool = new LivePool(60_000, 1);
    const first = working(pool, 's1', 'k1', 0);
    const second = working(pool, 's2', 'k2', 1);
    const third = process();
    third.live.sessionId = 's3';
    pool.release(third.live);
    pool.makeRoom();
    expect(first.live.isClosed).toBe(false);
    expect(second.live.isClosed).toBe(false);
    expect(third.live.isClosed).toBe(true);
    expect(pool.size).toBe(2);
  });

  it('closes a process again once its background task has ended', () => {
    const pool = new LivePool(60_000, 1);
    const { live } = working(pool, 's1', 'k1', 0);
    pool.makeRoom();
    expect(live.isClosed).toBe(false);
    live.background!.handle({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: '', output_file: '' });
    pool.makeRoom();
    expect(live.isClosed).toBe(true);
  });

  const finished = (taskId: string) => ({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed', summary: '', output_file: '' });

  it("keeps a process whose background task just finished until the turn Claude Code starts for it has ended", async () => {
    // d730, 2026-11-13: a finished `go test` started a turn whose first frame took 13s on a
    // 642k-token context; another chat's reply ending meanwhile closed the "idle" process.
    const pool = new LivePool(60_000, 1);
    const { live, out } = working(pool, 's1', 'k1', 0);
    out.emit(finished('k1'));
    await tick();
    const other = process();
    other.live.sessionId = 's2';
    pool.release(other.live);
    expect(live.isClosed).toBe(false);
    // The turn's first frame: the engine attaches it as a self-start, and it runs to its result.
    out.emit(text('Reading the test output'));
    await tick();
    void take(live.attach('self-started'));
    pool.makeRoom();
    expect(live.isClosed).toBe(false);
    out.emit(result(['self-started']));
    await tick();
    pool.makeRoom();
    expect(live.isClosed).toBe(true);
  });

  it('stops keeping a process for a turn that never begins after SELF_START_WAIT_MS', async () => {
    vi.useFakeTimers();
    try {
      const pool = new LivePool(10 * SELF_START_WAIT_MS, 1);
      const { live, out } = working(pool, 's1', 'k1', 0);
      out.emit(finished('k1'));
      await vi.advanceTimersByTimeAsync(0);
      pool.makeRoom();
      expect(live.isClosed).toBe(false);
      await vi.advanceTimersByTimeAsync(SELF_START_WAIT_MS);
      pool.makeRoom();
      expect(live.isClosed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't keep a process for a notification no turn follows (skip_transcript, ambient)", async () => {
    for (const quiet of [{ skip_transcript: true }, { ambient: true }]) {
      const pool = new LivePool(60_000, 1);
      const { live, out } = working(pool, 's1', 'k1', 0);
      out.emit({ ...finished('k1'), ...quiet });
      await tick();
      pool.makeRoom();
      expect(live.isClosed).toBe(true);
    }
  });

  it("doesn't keep a process for a task that finished inside a reply's turn", async () => {
    const pool = new LivePool(60_000, 1);
    const { live, out } = working(pool, 's1', 'k1', 0);
    void take(live.attach('reply'));
    out.emit(finished('k1'));
    out.emit(result(['reply']));
    await tick();
    pool.makeRoom();
    expect(live.isClosed).toBe(true);
  });

  it("doesn't count a process that died as still running its background tasks", async () => {
    const pool = new LivePool(60_000, 1);
    const { live, out } = working(pool, 's1', 'k1', 0);
    out.end();
    await tick();
    expect(live.background!.running).toBe(false);
    pool.makeRoom();
    expect(pool.size).toBe(0);
  });
});

const lifecycle = (uuid: string, state: string) => ({ type: 'command_lifecycle', command_uuid: uuid, state, uuid: 'frame-' + uuid + state, session_id: 's' });

describe('LiveProcess and notes', () => {
  it("a note started while a turn is attached reaches that turn's feed as NOTE_PICKED", async () => {
    const { live, out } = process();
    const feed = live.attach('u1');
    live.notes.set('n1', 'm1');
    out.emit(lifecycle('n1', 'started'));
    out.emit(result(['u1', 'n1']));
    expect(await take(feed)).toEqual([{ type: NOTE_PICKED, noteId: 'n1' }, result(['u1', 'n1'])]);
    expect(live.notes.size).toBe(0);
    expect(live.starting).toEqual([]);
  });

  it("a note started after the turn's result is held in starting, not given to onIdle as a turn", async () => {
    const { live, out, idle } = process();
    const feed = live.attach('u1');
    live.notes.set('n1', 'm1');
    out.emit(result(['u1']));
    await take(feed);
    out.emit(lifecycle('n1', 'started'));
    await tick();
    expect(live.starting).toEqual(['n1']);
    expect(live.notes.has('n1')).toBe(false);
    expect(idle.some((m) => (m as { type: string }).type === NOTE_PICKED)).toBe(false);
  });

  it('forgets a note that completes or is cancelled, and reports it dropped unless the cancel was asked for', async () => {
    const { live, out } = process();
    const dropped: string[][] = [];
    live.onDropped = (d) => dropped.push(d);
    live.notes.set('n1', 'm1');
    live.notes.set('n2', 'm1');
    live.notes.set('n3', 'm1');
    live.cancelling.add('n3');
    out.emit(lifecycle('n1', 'cancelled'));
    out.emit(lifecycle('n2', 'completed'));
    out.emit(lifecycle('n3', 'cancelled'));
    await tick();
    expect(live.notes.size).toBe(0);
    // Claude Code dropped n1 and n2 unasked: nobody else would say they never ran. n3 was asked for.
    expect(dropped).toEqual([['n1'], ['n2']]);
  });

  it('knows a note while it is queued, starting or read, and not once it is forgotten', async () => {
    const { live, out } = process();
    const feed = live.attach('u1');
    live.notes.set('n1', 'm1');
    live.notes.set('n2', 'm1');
    live.notes.set('n3', 'm1');
    expect(live.knows('n1')).toBe(true);
    out.emit(lifecycle('n1', 'started'));
    out.emit(result(['u1', 'n1']));
    await take(feed);
    out.emit(lifecycle('n2', 'started'));
    out.emit(lifecycle('n3', 'cancelled'));
    await tick();
    expect(live.starting).toEqual(['n2']);
    // Read mid-reply (its pick may not have been shown yet), or started for a follow-on: Claude Code has it.
    expect([live.knows('n1'), live.knows('n2')]).toEqual([true, true]);
    expect(live.knows('n3')).toBe(false);
    expect(live.knows('n-other')).toBe(false);
  });

  it('lifecycleOf reads command_uuid and state, and is null for other messages', () => {
    expect(lifecycleOf(lifecycle('n1', 'started') as unknown as SDKMessage)).toEqual({ uuid: 'n1', state: 'started' });
    expect(lifecycleOf(text('x') as unknown as SDKMessage)).toBeNull();
    expect(lifecycleOf({ type: 'command_lifecycle', state: 'started' } as unknown as SDKMessage)).toBeNull();
  });

  it('records init capabilities', async () => {
    const { live, out } = process();
    out.emit({ type: 'system', subtype: 'init', capabilities: ['msg_lifecycle_v1', 'interrupt_send_now_v1'] });
    await tick();
    expect(live.capabilities).toEqual(['msg_lifecycle_v1', 'interrupt_send_now_v1']);
  });

  it('close reports unstarted and starting notes once through onClosed', async () => {
    const { live, out } = process();
    const calls: string[][] = [];
    live.onClosed = (d) => calls.push(d);
    live.notes.set('n1', 'm1');
    live.notes.set('n2', 'm1');
    out.emit(lifecycle('n2', 'started'));
    await tick();
    live.close();
    live.close();
    out.end();
    await tick();
    expect(calls).toEqual([['n1', 'n2']]);
  });

  /** A process with notes `ids` that Claude Code started after the reply's turn ended. */
  async function started(ids: string[]) {
    const p = process();
    const feed = p.live.attach('u1');
    for (const id of ids) p.live.notes.set(id, 'm1');
    p.out.emit(result(['u1']));
    await take(feed);
    for (const id of ids) p.out.emit(lifecycle(id, 'started'));
    await tick();
    return p;
  }

  it("a started note keeps the process in a turn until its follow-on's result", async () => {
    const { live, out } = await started(['n1']);
    let free = false;
    void live.whenFree().then(() => (free = true));
    expect(live.inTurn).toBe(true);
    await tick();
    expect(free).toBe(false);
    expect(live.takeStarting(text('late') as unknown as SDKMessage)).toEqual(['n1']);
    const feed = live.attach('n1');
    out.emit(text('late'));
    await tick();
    expect(free).toBe(false);
    out.emit(result(['n1']));
    await take(feed);
    await tick();
    expect(free).toBe(true);
    expect(live.inTurn).toBe(false);
  });

  it('a result naming a started note whose turn showed nothing frees the process, as does its completion, and reports the note dropped', async () => {
    const { live, out } = await started(['n1', 'n2']);
    const dropped: string[][] = [];
    live.onDropped = (d) => dropped.push(d);
    let free = false;
    void live.whenFree().then(() => (free = true));
    out.emit(result(['n1']));
    await tick();
    expect(live.starting).toEqual(['n2']);
    expect(free).toBe(false);
    expect(dropped).toEqual([['n1']]);
    out.emit(lifecycle('n2', 'completed'));
    // Its completion after its result reports nothing more.
    out.emit(lifecycle('n1', 'completed'));
    await tick();
    expect(live.starting).toEqual([]);
    expect(free).toBe(true);
    expect(dropped).toEqual([['n1'], ['n2']]);
  });

  it("a follow-on's own result reports none of its notes dropped", async () => {
    const { live, out } = await started(['n1']);
    const dropped: string[][] = [];
    live.onDropped = (d) => dropped.push(d);
    live.takeStarting(text('late') as unknown as SDKMessage);
    const feed = live.attach('n1');
    out.emit(result(['n1']));
    out.emit(lifecycle('n1', 'completed'));
    await take(feed);
    await tick();
    expect(dropped).toEqual([]);
  });

  it("takeStarting takes the notes a turn's first frame runs, and none for a background task's turn or another message's", async () => {
    const { live } = await started(['n1', 'n2']);
    const frame = (o: object) => ({ ...text('x'), ...o }) as unknown as SDKMessage;
    expect(live.takeStarting(frame({ origin: { kind: 'task-notification' } }))).toEqual([]);
    expect(live.takeStarting(frame({ user_message_uuid: 'tn-1' }))).toEqual([]);
    expect(live.starting).toEqual(['n1', 'n2']);
    expect(live.takeStarting(frame({ user_message_uuids: ['n2'] }))).toEqual(['n2']);
    expect(live.starting).toEqual(['n1']);
    // A frame naming no message is the started notes' turn.
    expect(live.takeStarting(frame({}))).toEqual(['n1']);
    expect(live.takeStarting(frame({}))).toEqual([]);
  });

  it('takeWhenFree waits for a pooled process whose started note has not begun its turn', async () => {
    const pool = new LivePool(60_000, 3);
    const { live, out } = await started(['n1']);
    live.sessionId = 's1';
    pool.release(live);
    let taken: LiveProcess | null | undefined;
    void pool.takeWhenFree('s1', 'key').then((p) => (taken = p));
    await tick();
    expect(taken).toBeUndefined();
    out.emit(result(['n1']));
    await tick();
    await tick();
    expect(taken).toBe(live);
  });

  it('reports dropped notes when the output ends', async () => {
    const { live, out } = process();
    const calls: string[][] = [];
    live.onClosed = (d) => calls.push(d);
    live.notes.set('n1', 'm1');
    out.end();
    await tick();
    expect(calls).toEqual([['n1']]);
  });
});
