import { createHash } from 'node:crypto';
import type { AppServer } from './app-server.js';

/** How long a Codex with no reply in progress stays alive for its chat's next message, as Claude Code's do. */
export const LIVE_IDLE_MS = 30 * 60_000;

/** At most this many live processes; starting another closes the longest-idle one. */
export const MAX_LIVE = 3;

/** What fixes a process's behaviour when it starts. A reply can use a live one only if all of it is unchanged. */
export interface StartKeyParts {
  folder: string;
  /** The permission profile, as given to Codex. */
  permissions: string;
  /** OtherBench's tools it is offered; their order doesn't matter. */
  tools: string[];
  connectionId: string;
}

export function startKey({ folder, permissions, tools, connectionId }: StartKeyParts): string {
  return createHash('sha256').update(JSON.stringify([folder, permissions, [...tools].sort(), connectionId])).digest('hex');
}

export interface TakeProcess {
  chatId: string;
  connectionId: string;
  /** `startKey(...)` of what this reply needs. */
  key: string;
  /** Starts one. Called only when none can be reused; it must give up when `signal` aborts (startAppServer does). */
  start(signal: AbortSignal): Promise<AppServer>;
  /** The reply's Stop: gives up on the start. It does nothing once the process has been handed over. */
  signal?: AbortSignal;
}

/** A process in use by one reply, until it is released. */
export interface PooledProcess {
  readonly chatId: string;
  readonly server: AppServer;
  /** Whether it ran an earlier reply of this chat, so its thread is loaded. */
  readonly reused: boolean;
}

/** A process the pool knows of, from before it starts. It is idle only while it has a timer. */
interface Entry {
  chatId: string;
  key: string;
  server: AppServer | null;
  idle: { since: number; timer: NodeJS.Timeout } | null;
  calledOff: AbortController;
}

/** The live Codex processes, one for each chat replying or lately replied. */
export class ProcessPool {
  private readonly entries = new Set<Entry>();
  private readonly inUse = new WeakMap<PooledProcess, Entry>();
  /** Per connection, when its last start asked for so far is over. */
  private readonly starts = new Map<string, Promise<void>>();
  private readonly closings = new Set<Promise<void>>();
  private disposed = false;

  constructor(
    private readonly idleMs = LIVE_IDLE_MS,
    private readonly max = MAX_LIVE
  ) {}

  /**
   * The chat's idle process if it is alive and was started with `key`, else a new one. An idle one started with
   * another key is closed first. One still answering is left alone, and the chat gets a second (a chat can compare
   * profiles side by side).
   */
  async take(input: TakeProcess): Promise<PooledProcess> {
    if (this.disposed) throw shutDown();
    input.signal?.throwIfAborted();

    let match: Entry | null = null;
    const stale: Promise<void>[] = [];
    for (const entry of [...this.entries]) {
      if (entry.chatId !== input.chatId || !entry.idle) continue;
      if (!match && entry.key === input.key && entry.server?.alive) match = entry;
      else stale.push(this.end(entry));
    }
    if (match) {
      clearTimeout(match.idle?.timer);
      match.idle = null;
      return this.handOver(match, true);
    }

    // In the set from now on, so it counts towards the maximum and closeChats and dispose find it.
    const entry: Entry = { chatId: input.chatId, key: input.key, server: null, idle: null, calledOff: new AbortController() };
    this.entries.add(entry);
    const signal = input.signal ? AbortSignal.any([entry.calledOff.signal, input.signal]) : entry.calledOff.signal;
    try {
      const server = await this.startInTurn(input, signal, [...stale, ...this.makeRoom()]);
      if (entry.calledOff.signal.aborted) {
        // Closed in the moment between the start's own check and here, when `end` had no process to close.
        await server.close();
        throw entry.calledOff.signal.reason;
      }
      entry.server = server;
    } catch (err) {
      this.entries.delete(entry);
      throw err;
    }
    void entry.server.exited.then(() => this.end(entry));
    return this.handOver(entry, false);
  }

  /** The reply is over: its process waits for the chat's next message, unless it has ended or there are too many. */
  release(process: PooledProcess): void {
    const entry = this.inUse.get(process);
    if (!entry || !this.inUse.delete(process) || !this.entries.has(entry)) return;
    if (!process.server.alive) {
      void this.end(entry);
      return;
    }
    const timer = setTimeout(() => void this.end(entry), this.idleMs);
    timer.unref();
    entry.idle = { since: Date.now(), timer };
    void this.makeRoom();
  }

  /** Ends the processes of the chats `gone` picks, whatever they are doing. */
  async closeChats(gone: (chatId: string) => boolean): Promise<void> {
    await Promise.all([...this.entries].filter((entry) => gone(entry.chatId)).map((entry) => this.end(entry)));
  }

  /** Ends every process, those still starting too; none starts after. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of [...this.entries]) void this.end(entry);
    await Promise.all([...this.closings, ...this.starts.values()]);
  }

  private handOver(entry: Entry, reused: boolean): PooledProcess {
    const process: PooledProcess = { chatId: entry.chatId, server: entry.server!, reused };
    this.inUse.set(process, entry);
    return process;
  }

  /**
   * Starts a process once the connection's earlier starts are over, however they went: the trial lost a sign-in when
   * four processes started together on one home. Rejects as soon as `signal` aborts, but the connection's next start
   * still waits for this one to be gone.
   */
  private async startInTurn({ connectionId, start }: TakeProcess, signal: AbortSignal, before: Promise<void>[]): Promise<AppServer> {
    const starting = Promise.all([this.starts.get(connectionId), ...before]).then(async () => {
      signal.throwIfAborted();
      const server = await start(signal);
      if (signal.aborted) {
        await server.close();
        throw signal.reason;
      }
      return server;
    });
    const over = starting.then(() => {}, () => {});
    this.starts.set(connectionId, over);
    void over.then(() => {
      if (this.starts.get(connectionId) === over) this.starts.delete(connectionId);
    });

    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => (onAbort = () => reject(signal.reason)));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      return await Promise.race([starting, aborted]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Closes the longest-idle processes past the maximum. One that is starting or replying never is, so there can be more. */
  private makeRoom(): Promise<void>[] {
    const idle = [...this.entries].filter((entry) => entry.idle).sort((a, b) => a.idle!.since - b.idle!.since);
    return idle.slice(0, Math.max(0, this.entries.size - this.max)).map((entry) => this.end(entry));
  }

  /** Forgets a process and closes it, or calls off its start. */
  private end(entry: Entry): Promise<void> {
    if (!this.entries.delete(entry)) return Promise.resolve();
    clearTimeout(entry.idle?.timer);
    entry.idle = null;
    entry.calledOff.abort(this.disposed ? shutDown() : new Error('Codex was closed.'));
    if (!entry.server) return Promise.resolve();
    const closing = entry.server.close().finally(() => this.closings.delete(closing));
    this.closings.add(closing);
    return closing;
  }
}

function shutDown(): Error {
  return new Error('OtherBench has shut down its Codex processes.');
}
