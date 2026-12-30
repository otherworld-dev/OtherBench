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
  return pool.take({ chatId, connectionId, key, start: async () => new StubServer(chatId) });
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
      chatId: 'a', connectionId: 'c1', key: 'changed',
      start: async () => {
        closedFirst = stub(first).closed > 0;
        return new StubServer();
      },
    });
    expect(second.server).not.toBe(first.server);
    expect(closedFirst).toBe(true);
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
        chatId, connectionId, key: 'k',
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
    const first = pool.take({ chatId: 'a', connectionId: 'c1', key: 'k', start: () => new Promise((r) => (finish = r)) });
    const stop = new AbortController();
    const start = vi.fn(async () => new StubServer());
    const second = pool.take({ chatId: 'b', connectionId: 'c1', key: 'k', start, signal: stop.signal });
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
    const starting = pool.take({ chatId: 'gone', connectionId: 'c1', key: 'k', start: () => new Promise((r) => (finish = () => r(late))) });
    const failed = expect(starting).rejects.toThrow(/closed/);
    await settle();
    const closing = pool.closeChats((id) => id === 'gone');
    await failed;
    finish();
    await closing;
    await vi.waitFor(() => expect(late.closed).toBe(1));
    expect(stub(busy).closed).toBeGreaterThan(0);
    expect(stub(kept).closed).toBe(0);
  });

  it('dispose ends everything, one still starting too, and nothing starts after', async () => {
    const fake = new FakeCodex();
    try {
      const pool = new ProcessPool();
      const idle = await take(pool, 'a');
      pool.release(idle);
      const busy = await take(pool, 'b');
      const starting = pool.take({ chatId: 'c', connectionId: 'c1', key: 'k', start: (signal) => startAppServer(fake.input({ silent: true, pidFile: fake.pidFile }, { signal })) });
      const queued = vi.fn(async () => new StubServer());
      const waiting = pool.take({ chatId: 'd', connectionId: 'c1', key: 'k', start: queued });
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
