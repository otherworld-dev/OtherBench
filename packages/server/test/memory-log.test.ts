import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMORY_LOG_EVERY_MS, MEMORY_SAMPLE_MS, startMemoryLog, whatIsRunning, type MemoryReading } from '../src/memory-log.js';
import { AppEventBus } from '../src/stream/events.js';
import type { StreamRegistry } from '../src/stream/registry.js';

const MB = 1024 * 1024;
let heap = 100;
const read = (): MemoryReading => ({ heapUsed: heap * MB, heapLimit: 4144 * MB, large: 10 * MB, external: 5 * MB, rss: 300 * MB });

beforeEach(() => {
  heap = 100;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('startMemoryLog', () => {
  it('logs at the start and every five minutes, and stops when told to', () => {
    const lines: string[] = [];
    const stop = startMemoryLog({ running: () => 'replies 2', read, log: (l) => lines.push(l) });
    expect(lines).toEqual(['[otherbench-server] memory: heap 100 of 4144 MB, large objects 10, external 5, process 300; replies 2']);
    vi.advanceTimersByTime(2 * MEMORY_LOG_EVERY_MS);
    expect(lines).toHaveLength(3);
    stop();
    vi.advanceTimersByTime(MEMORY_LOG_EVERY_MS);
    expect(lines).toHaveLength(3);
  });

  it('logs a jump at once, and again for each further one', () => {
    const lines: string[] = [];
    const stop = startMemoryLog({ running: () => '', read, log: (l) => lines.push(l) });
    heap = 400;
    vi.advanceTimersByTime(MEMORY_SAMPLE_MS);
    vi.advanceTimersByTime(MEMORY_SAMPLE_MS);
    heap = 1000;
    vi.advanceTimersByTime(MEMORY_SAMPLE_MS);
    expect(lines.slice(1).map((l) => /heap .*?\)/.exec(l)?.[0])).toEqual(['heap 400 of 4144 MB (up 300 MB)', 'heap 1000 of 4144 MB (up 600 MB)']);
    stop();
  });

  it('still logs the memory when what is running cannot be told', () => {
    const lines: string[] = [];
    startMemoryLog({ running: () => { throw new Error('closed'); }, read, log: (l) => lines.push(l) })();
    expect(lines[0]).toContain("heap 100 of 4144 MB, large objects 10, external 5, process 300; couldn't tell what is running: Error: closed");
  });

  it("reads this process's own memory by default", () => {
    const lines: string[] = [];
    startMemoryLog({ running: () => '', log: (l) => lines.push(l) })();
    expect(lines[0]).toMatch(/heap [1-9]\d* of [1-9]\d* MB/);
  });
});

describe('whatIsRunning', () => {
  it('gives counts and the ids of the chats at work, each once', () => {
    const events = new AppEventBus();
    events.emit({ type: 'turn-started', chatId: 'aaaaaaaa-1111', messageIds: ['m1', 'm2'] });
    events.emit({ type: 'background-tasks', chatId: 'bbbbbbbb-2222', count: 3 });
    events.subscribe(() => {});
    const streamRegistry = { counts: () => ({ replies: 2, events: 41, watching: 1 }) } as StreamRegistry;
    expect(whatIsRunning({ events, streamRegistry, claudeCounts: () => ({ processes: 4, idle: 3, tasks: 3 }), codexCounts: () => ({ processes: 2, idle: 1 }) })).toBe(
      'replies 2, Claude processes 4 (3 idle), background tasks 3, Codex processes 2 (1 idle), kept for replay 2 replies, 41 events, chat streams 1, event listeners 1, terminals 0, chats at work aaaaaaaa bbbbbbbb'
    );
  });
});
