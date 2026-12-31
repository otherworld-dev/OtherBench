import { getHeapSpaceStatistics, getHeapStatistics } from 'node:v8';
import type { Container } from './container.js';

/** A line this often, whatever happens. */
export const MEMORY_LOG_EVERY_MS = 5 * 60_000;
/** How often memory is looked at in between. */
export const MEMORY_SAMPLE_MS = 5_000;
/** Growth since the last line that gets one straight away. */
export const MEMORY_JUMP_BYTES = 250 * 1024 * 1024;

export interface MemoryReading {
  heapUsed: number;
  heapLimit: number;
  /** The part of the heap in large objects (over about 128 KB each): big strings and arrays. */
  large: number;
  external: number;
  rss: number;
}

export interface MemoryLogOptions {
  /** What the server is doing, for the end of each line. */
  running: () => string;
  read?: () => MemoryReading;
  log?: (line: string) => void;
}

function readMemory(): MemoryReading {
  const { heapUsed, external, rss } = process.memoryUsage();
  const large = getHeapSpaceStatistics().find((s) => s.space_name === 'large_object_space')?.space_used_size ?? 0;
  return { heapUsed, heapLimit: getHeapStatistics().heap_size_limit, large, external, rss };
}

const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);

/**
 * Writes the server's memory use to its log every few minutes, with what was running, and at once when the heap
 * jumps. On 2026-12-27 a server that had run for most of a day died at its 4 GB heap limit, and its log said nothing
 * of how it got there: a slow climb and a sudden one have different causes, and look the same afterwards. Returns
 * the stop function.
 */
export function startMemoryLog({ running, read = readMemory, log = (line) => console.error(line) }: MemoryLogOptions): () => void {
  let lastHeap = 0;
  let sinceLine = 0;
  const line = (now: MemoryReading, jumped: boolean): void => {
    let doing: string;
    try {
      doing = running();
    } catch (err) {
      doing = `couldn't tell what is running: ${String(err)}`;
    }
    const grew = jumped ? ` (up ${mb(now.heapUsed - lastHeap)} MB)` : '';
    log(
      `[otherbench-server] memory: heap ${mb(now.heapUsed)} of ${mb(now.heapLimit)} MB${grew}, large objects ${mb(now.large)}, external ${mb(now.external)}, process ${mb(now.rss)}; ${doing}`
    );
    lastHeap = now.heapUsed;
    sinceLine = 0;
  };
  line(read(), false);
  const timer = setInterval(() => {
    sinceLine += MEMORY_SAMPLE_MS;
    const now = read();
    const jumped = now.heapUsed - lastHeap >= MEMORY_JUMP_BYTES;
    if (jumped || sinceLine >= MEMORY_LOG_EVERY_MS) line(now, jumped);
  }, MEMORY_SAMPLE_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** Counts only, and the ids of the chats at work: the log never carries what a chat says. */
export function whatIsRunning(container: Pick<Container, 'events' | 'streamRegistry' | 'terminals' | 'claudeCounts' | 'codexCounts'>): string {
  const turns = container.events?.runningTurns() ?? [];
  const background = container.events?.backgroundChats() ?? [];
  const chats = [...new Set([...turns, ...background].map((c) => c.chatId.slice(0, 8)))];
  const kept = container.streamRegistry.counts();
  const claude = container.claudeCounts?.();
  const codex = container.codexCounts?.();
  return [
    `replies ${turns.length}`,
    ...(claude ? [`Claude processes ${claude.processes} (${claude.idle} idle)`, `background tasks ${claude.tasks}`] : []),
    ...(codex ? [`Codex processes ${codex.processes} (${codex.idle} idle)`] : []),
    `kept for replay ${kept.replies} replies, ${kept.events} events`,
    `chat streams ${kept.watching}`,
    `event listeners ${container.events?.listenerCount ?? 0}`,
    `terminals ${container.terminals?.count ?? 0}`,
    ...(chats.length > 0 ? [`chats at work ${chats.join(' ')}`] : []),
  ].join(', ');
}
