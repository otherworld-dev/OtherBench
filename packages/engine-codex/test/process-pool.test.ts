import { afterEach, describe, expect, it, vi } from 'vitest';
import { startAppServer, type AppServer } from '../src/app-server.js';
import { LIVE_IDLE_MS, MAX_LIVE, ProcessPool, startKey, type PooledProcess } from '../src/process-pool.js';
import { FakeCodex, isRunning } from './helpers.js';

afterEach(() => void vi.useRealTimers());

/** An AppServer with no process behind it. */
class StubServer implements AppServer {
  alive = true;
  closed = 0;
  private end!: (exit: { code: number | null; stderr: string }) => void;
  readonly exited = new Promise<{ code: number | null; stderr: string }>((resolve) => (this.end = resolve));
  constructor(readonly name = '') {}
  request(): Promise<never> {
    return new Promise(() => {});
  }
  onNotification() {
    return () => {};
  }
  onRequest() {}
  crash(): void {
    this.alive = false;
    this.end({ code: 1, stderr: '' });
  }
  async close(): Promise<void> {
    this.closed++;
    this.crash();
  }
}

/** Takes with a stub that starts at once. */
function take(pool: ProcessPool, chatId: string, key = 'k', connectionId = 'c1'): Promise<PooledProcess> {
  return pool.take({ chatId, lane: chatId, connectionId, key, start: async () => new StubServer(chatId) });
}
const stub = (p: PooledProcess): StubServer => p.server as StubServer;
/** Lets everything already settled run on. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe('ProcessPool', () => {
  it('keeps as many, for as long, as Claude Code', () => {
    expect([LIVE_IDLE_MS, MAX_LIVE]).toEqual([30 * 60_000, 3]);
  });

  it("a chat's next message has the same process", async () => {
    const pool = new ProcessPool();
    const first = await take(pool, 'a');
    expect(first.reused).toBe(false);
    pool.release(first);
    const second = await take(pool, 'a');
    expect(second.server).toBe(first.server);
    expect(second.reused).toBe(true);
    pool.release(second);
    expect((await take(pool, 'b')).server).not.toBe(first.server);
  });

  it('a process is no longer idle from the moment it is picked', async () => {
    const pool = new ProcessPool();
    const first = await take(pool, 'a');
    expect(pool.isIdle(first.server)).toBe(false);
    pool.release(first);
    expect(pool.isIdle(first.server)).toBe(true);
    const next = take(pool, 'a');
    expect(pool.isIdle(first.server)).toBe(false);
    await next;
  });

  it('a changed profile starts a new process', async () => {
    const base = { folder: 'E:\\work', permissions: 'write', tools: ['read_file', 'recall'], connectionId: 'c1' };
    const key = startKey(base);
    expect(startKey({ ...base, tools: ['recall', 'read_file'] })).toBe(key);
    for (const change of [{ folder: 'E:\\other' }, { permissions: 'read' }, { tools: ['read_file'] }, { connectionId: 'c2' }]) expect(startKey({ ...base, ...change })).not.toBe(key);

    const pool = new ProcessPool();
    const first = await take(pool, 'a', key);
    pool.release(first);
    let closedFirst = false;
    const second = await pool.take({
      chatId: 'a', lane: 'a', connectionId: 'c1', key: 'changed',
      start: async () => {
        closedFirst = stub(first).closed > 0;
        return new StubServer();
      },
    });
    expect(second.server).not.toBe(first.server);
    expect(closedFirst).toBe(true);
  });

  it('profiles compared in one chat each keep their own process', async () => {
    const pool = new ProcessPool();
    const lane = (profile: string, key: string) => pool.take({ chatId: 'a', lane: `a/${profile}`, connectionId: 'c1', key, start: async () => new StubServer() });
    const [one, two] = await Promise.all([lane('p1', 'k'), lane('p2', 'k')]);
    pool.release(one);
    pool.release(two);
    // Taken the other way round, and with the same start key: still each its own.
    expect((await lane('p2', 'k')).server).toBe(two.server);
    expect((await lane('p1', 'k')).server).toBe(one.server);
    await pool.closeChats((id) => id === 'a');
    expect([stub(one).closed > 0, stub(two).closed > 0]).toEqual([true, true]);
  });

  it('a process that ended is not handed out again', async () => {
    const pool = new ProcessPool();
    const first = await take(pool, 'a');
    pool.release(first);
    stub(first).crash();
    expect((await take(pool, 'a')).server).not.toBe(first.server);
    // One that ended, or was closed, during its reply.
    const during = await take(pool, 'b');
    await during.server.close();
    pool.release(during);
    expect((await take(pool, 'b')).server).not.toBe(during.server);
  });

  it('a process still answering is left alone when its chat asks for another', async () => {
    const pool = new ProcessPool();
    const first = await take(pool, 'a');
    const second = await take(pool, 'a', 'other');
    expect(second.server).not.toBe(first.server);
    expect(stub(first).closed).toBe(0);
  });

  it('the fourth live chat closes the longest idle', async () => {
    vi.useFakeTimers();
    const pool = new ProcessPool();
    const live = [await take(pool, 'a'), await take(pool, 'b'), await take(pool, 'c')];
    for (const i of [1, 0, 2]) {
      pool.release(live[i]!);
      vi.advanceTimersByTime(1000);
    }
    await take(pool, 'd');
    expect(live.map((p) => stub(p).closed)).toEqual([0, 1, 0]);
  });

  it('a busy process is never closed to make room; the extra one goes once it is idle', async () => {
    const pool = new ProcessPool();
    const live = await Promise.all(['a', 'b', 'c', 'd'].map((id) => take(pool, id)));
    expect(live.map((p) => stub(p).closed)).toEqual([0, 0, 0, 0]);
    pool.release(live[2]!);
    expect(live.map((p) => stub(p).closed)).toEqual([0, 0, 1, 0]);
    pool.release(live[0]!);
    expect(stub(live[0]!).closed).toBe(0);
  });

  it('an idle process closes after half an hour, a busy one does not', async () => {
    vi.useFakeTimers();
    const pool = new ProcessPool();
    const idle = await take(pool, 'a');
    const busy = await take(pool, 'b');
    pool.release(busy);
    await take(pool, 'b');
    pool.release(idle);
    vi.advanceTimersByTime(LIVE_IDLE_MS - 1);
    expect(stub(idle).closed).toBe(0);
    vi.advanceTimersByTime(1);
    expect([stub(idle).closed, stub(busy).closed]).toEqual([1, 0]);
  });

  it('starts on one connection happen one at a time', async () => {
    const pool = new ProcessPool();
    const begun: string[] = [];
    const finish = new Map<string, (ok: boolean) => void>();
    const slow = (chatId: string, connectionId: string) =>
      pool.take({
        chatId, lane: chatId, connectionId, key: 'k',
        start: () => new Promise((resolve, reject) => {
          begun.push(chatId);
          finish.set(chatId, (ok) => (ok ? resolve(new StubServer()) : reject(new Error('no start'))));
        }),
      });
    const a = slow('a', 'c1');
    const b = slow('b', 'c1');
    const other = slow('x', 'c2');
    await settle();
    expect(begun).toEqual(['a', 'x']);
    // One that fails lets the next go.
    finish.get('a')!(false);
    await expect(a).rejects.toThrow('no start');
    await settle();
    expect(begun).toEqual(['a', 'x', 'b']);
    finish.get('b')!(true);
    finish.get('x')!(true);
    await Promise.all([b, other]);
  });

  it('Stop while waiting for another start gives up at once, and never starts', async () => {
    const pool = new ProcessPool();
    let finish!: (s: AppServer) => void;
    const first = pool.take({ chatId: 'a', lane: 'a', connectionId: 'c1', key: 'k', start: () => new Promise((r) => (finish = r)) });
    const stop = new AbortController();
    const start = vi.fn(async () => new StubServer());
    const second = pool.take({ chatId: 'b', lane: 'b', connectionId: 'c1', key: 'k', start, signal: stop.signal });
    const failed = expect(second).rejects.toThrow('stopped');
    await settle();
    stop.abort(new Error('stopped'));
    await failed;
    finish(new StubServer());
    await first;
    await settle();
    expect(start).not.toHaveBeenCalled();
  });

  it("closes a deleted chat's processes, busy or still starting", async () => {
    const pool = new ProcessPool();
    const busy = await take(pool, 'gone');
    const kept = await take(pool, 'kept');
    const late = new StubServer();
    let finish!: () => void;
    const starting = pool.take({ chatId: 'gone', lane: 'gone', connectionId: 'c1', key: 'k', start: () => new Promise((r) => (finish = () => r(late))) });
    const failed = expect(starting).rejects.toThrow(/closed/);
    await settle();
    const closing = pool.closeChats((id) => id === 'gone');
    await failed;
    finish();
    await closing;
    expect(late.closed).toBeGreaterThan(0);
    expect(stub(busy).closed).toBeGreaterThan(0);
    expect(stub(kept).closed).toBe(0);
  });

  // However many steps after the start's answer the end comes, somebody has to own the process.
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])('called off %i steps after it started, a process is closed before dispose, closeChats or the next start goes on', async (steps) => {
    for (const how of ['dispose', 'closeChats', 'stop'] as const) {
      const pool = new ProcessPool();
      let finish!: (s: AppServer) => void;
      let closed = false;
      const server = new StubServer();
      server.close = async () => {
        await new Promise((r) => setTimeout(r, 5));
        closed = true;
        server.crash();
      };
      const stop = new AbortController();
      const taking = pool.take({ chatId: 'a', lane: 'a', connectionId: 'c1', key: 'k', signal: stop.signal, start: () => new Promise((r) => (finish = r)) });
      const outcome = taking.then(() => 'taken', () => 'refused');
      await settle();
      finish(server);
      for (let i = 0; i < steps; i++) await Promise.resolve();
      if (how === 'dispose') await pool.dispose();
      else if (how === 'closeChats') await pool.closeChats(() => true);
      else {
        stop.abort(new Error('stopped'));
        let closedBefore = false;
        await pool.take({ chatId: 'b', lane: 'b', connectionId: 'c1', key: 'k', start: async () => ((closedBefore = closed), new StubServer()) });
        // Too late to stop: the reply has it, and gives it back itself.
        if ((await outcome) === 'taken') continue;
        expect(closedBefore, `${how} ${steps}`).toBe(true);
        continue;
      }
      expect(closed, `${how} ${steps}`).toBe(true);
    }
  });

  it("a start waits for its own connection's closings, and those that make room for it, but no other's", async () => {
    const pool = new ProcessPool();
    const slowly = async (chatId: string, connectionId: string) => {
      const held = await take(pool, chatId, 'k', connectionId);
      let finish!: () => void;
      held.server.close = () => new Promise((r) => (finish = r));
      return { held, finish: () => finish() };
    };
    const other = await slowly('a', 'c1');
    void pool.closeChats((id) => id === 'a');
    await take(pool, 'b', 'k', 'c2');
    let begun = false;
    const same = take(pool, 'c', 'k', 'c1').then(() => (begun = true));
    await settle();
    expect(begun).toBe(false);
    other.finish();
    await same;

    const full = new ProcessPool(LIVE_IDLE_MS, 1);
    const room = await take(full, 'a', 'k', 'c1');
    let gone!: () => void;
    room.server.close = () => new Promise((r) => (gone = r));
    full.release(room);
    let started = false;
    const next = take(full, 'b', 'k', 'c2').then(() => (started = true));
    await settle();
    expect(started).toBe(false);
    gone();
    await next;
  });

  it('closeChats waits for one already closing', async () => {
    const pool = new ProcessPool();
    const held = await take(pool, 'a');
    let finish!: () => void;
    held.server.close = () => new Promise((r) => (finish = r));
    void pool.closeChats(() => true);
    let done = false;
    const second = pool.closeChats((id) => id === 'a').then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    finish();
    await second;
  });

  it('dispose ends everything, one still starting too, and nothing starts after', async () => {
    const fake = new FakeCodex();
    try {
      const pool = new ProcessPool();
      const idle = await take(pool, 'a');
      pool.release(idle);
      const busy = await take(pool, 'b');
      const starting = pool.take({ chatId: 'c', lane: 'c', connectionId: 'c1', key: 'k', start: (signal) => startAppServer(fake.input({ silent: true, pidFile: fake.pidFile }, { signal })) });
      const queued = vi.fn(async () => new StubServer());
      const waiting = pool.take({ chatId: 'd', lane: 'd', connectionId: 'c1', key: 'k', start: queued });
      const failed = Promise.all([expect(starting).rejects.toThrow(), expect(waiting).rejects.toThrow()]);
      const pid = await vi.waitFor(() => {
        const found = fake.pid();
        expect(found).toBeGreaterThan(0);
        return found;
      }, 15_000);
      await pool.dispose();
      expect(isRunning(pid)).toBe(false);
      await failed;
      expect([stub(idle).closed, stub(busy).closed]).toEqual([1, 1]);
      expect(queued).not.toHaveBeenCalled();
      await expect(take(pool, 'e')).rejects.toThrow(/shut down/);
      // A reply that ends afterwards hands back a process that is gone.
      pool.release(busy);
    } finally {
      await fake.clean();
    }
  });
});
