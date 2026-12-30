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
  /** What `closeChats` goes by. */
  chatId: string;
  /**
   * Whose process it is: a process is only ever reused in the lane it was started for. One per chat and profile, so
   * profiles compared in one chat neither share a process nor end each other's.
   */
  lane: string;
  connectionId: string;
  /** `startKey(...)` of what this reply needs. */
  key: string;
  /**
   * Starts one. Called only when none can be reused; it must give up when `signal` aborts (startAppServer does), and
   * must not wait for `closeChats` or `dispose`, which wait for it.
   */
  start(signal: AbortSignal): Promise<AppServer>;
  /** The reply's Stop: gives up on the start. It does nothing once the process has been handed over. */
  signal?: AbortSignal;
}

/** A process in use by one reply, until it is released. */
export interface PooledProcess {
  readonly chatId: string;
  readonly server: AppServer;
  /** Whether this is a live process an earlier reply had. It says nothing of which threads are loaded in it. */
  readonly reused: boolean;
}

/** A process the pool knows of, from before it starts. It is idle only while it has a timer. */
interface Entry {
  chatId: string;
  lane: string;
  connectionId: string;
  key: string;
  /** Null until it has started, and for good if it was called off before that. */
  server: AppServer | null;
  /** Once `start` was called: settles when that is over, and what it started is in `server` or closed. */
  starting: Promise<void> | null;
  idle: { since: number; timer: NodeJS.Timeout } | null;
  calledOff: AbortController;
}

/** The live Codex processes, one for each lane replying or lately replied. */
export class ProcessPool {
  private readonly entries = new Set<Entry>();
  private readonly inUse = new WeakMap<PooledProcess, Entry>();
  /** Per connection, when its last start asked for so far is over. */
  private readonly starts = new Map<string, Promise<void>>();
  /** What is being ended, until it is gone. */
  private readonly closings = new Map<Promise<void>, Entry>();
  private disposed = false;

  constructor(
    private readonly idleMs = LIVE_IDLE_MS,
    private readonly max = MAX_LIVE
  ) {}

  /**
   * The lane's idle process if it is alive and was started with `key`, else a new one. An idle one started with
   * another key is closed first. One still answering is left alone, and the lane gets a second.
   */
  async take(input: TakeProcess): Promise<PooledProcess> {
    if (this.disposed) throw shutDown();
    input.signal?.throwIfAborted();

    const closingBefore = new Set(this.closings.keys());
    let match: Entry | null = null;
    for (const entry of [...this.entries]) {
      if (entry.lane !== input.lane || !entry.idle) continue;
      if (!match && entry.key === input.key && entry.server?.alive) match = entry;
      else void this.end(entry);
    }
    if (match) {
      clearTimeout(match.idle?.timer);
      match.idle = null;
      return this.handOver(match, match.server!, true);
    }

    // In the set from now on, so it counts towards the maximum and closeChats and dispose find it.
    const entry: Entry = { chatId: input.chatId, lane: input.lane, connectionId: input.connectionId, key: input.key, server: null, starting: null, idle: null, calledOff: new AbortController() };
    this.entries.add(entry);
    this.makeRoom();
    try {
      const server = await this.startInTurn(entry, input, (closing) => !closingBefore.has(closing));
      // Ended in the moment since it started: `end` had it, and closes it.
      entry.calledOff.signal.throwIfAborted();
      void server.exited.then(() => this.end(entry));
      return this.handOver(entry, server, false);
    } catch (err) {
      void this.end(entry);
      throw err;
    }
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
    this.makeRoom();
  }

  /** Whether no reply has it, from the moment `take` picks it for one until it is released. */
  isIdle(server: AppServer): boolean {
    return [...this.entries].some((entry) => entry.server === server && entry.idle !== null);
  }

  /** Ends the processes of the chats `gone` picks, whatever they are doing. Resolves once they are gone. */
  async closeChats(gone: (chatId: string) => boolean): Promise<void> {
    for (const entry of [...this.entries]) if (gone(entry.chatId)) void this.end(entry);
    await this.ended((entry) => gone(entry.chatId));
  }

  /** Ends every process, those still starting too; none starts after. Resolves once they are gone. */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const entry of [...this.entries]) void this.end(entry);
    await this.ended(() => true);
  }

  /** Resolves when the processes being ended now that `which` picks are gone. */
  private async ended(which: (entry: Entry, closing: Promise<void>) => boolean): Promise<void> {
    await Promise.all([...this.closings].filter(([closing, entry]) => which(entry, closing)).map(([closing]) => closing));
  }

  private handOver(entry: Entry, server: AppServer, reused: boolean): PooledProcess {
    const process: PooledProcess = { chatId: entry.chatId, server, reused };
    this.inUse.set(process, entry);
    return process;
  }

  /**
   * Starts a process once the connection's earlier starts are over, however they went (the trial lost a sign-in when
   * four processes started together on one home), and those of the connection being closed now, or that `makesRoom`
   * says are closed for this one, are gone. Rejects as soon as the start is called off, but the connection's next start
   * still waits for what this one started to be closed.
   */
  private startInTurn(entry: Entry, { connectionId, start, signal: stop }: TakeProcess, makesRoom: (closing: Promise<void>) => boolean): Promise<AppServer> {
    const signal = stop ? AbortSignal.any([entry.calledOff.signal, stop]) : entry.calledOff.signal;
    const started = Promise.all([this.starts.get(connectionId), this.ended((other, closing) => other.connectionId === connectionId || makesRoom(closing))]).then(() => {
      signal.throwIfAborted();
      const starting = start(signal);
      entry.starting = over;
      return starting;
    });

    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => (onAbort = () => reject(signal.reason)));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    const result = Promise.race([started, aborted]).then((server) => {
      signal.removeEventListener('abort', onAbort);
      signal.throwIfAborted();
      // From here `end` closes it.
      entry.server = server;
      return server;
    });
    // Given up on, what it started has no owner but this.
    const over: Promise<void> = result.then(
      () => {},
      async () => {
        const server = await started.catch(() => null);
        await server?.close();
      }
    );
    this.starts.set(connectionId, over);
    void over.then(() => {
      if (this.starts.get(connectionId) === over) this.starts.delete(connectionId);
    });
    return result;
  }

  /** Closes the longest-idle processes past the maximum. One that is starting or replying never is, so there can be more. */
  private makeRoom(): void {
    const idle = [...this.entries].filter((entry) => entry.idle).sort((a, b) => a.idle!.since - b.idle!.since);
    for (const entry of idle.slice(0, Math.max(0, this.entries.size - this.max))) void this.end(entry);
  }

  /** Forgets a process and closes it, or calls off its start. Once ended it is in `closings` until it is gone. */
  private async end(entry: Entry): Promise<void> {
    if (!this.entries.delete(entry)) return;
    clearTimeout(entry.idle?.timer);
    entry.idle = null;
    entry.calledOff.abort(this.disposed ? shutDown() : new Error('Codex was closed.'));
    const closing = entry.server ? entry.server.close() : entry.starting;
    if (!closing) return;
    this.closings.set(closing, entry);
    await closing;
    this.closings.delete(closing);
  }
}

function shutDown(): Error {
  return new Error('OtherBench has shut down its Codex processes.');
}
