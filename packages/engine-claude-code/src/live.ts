import { createHash } from 'node:crypto';
import type { HookCallback, Options, SDKMessage, SDKUserMessage, PermissionMode, SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { ClaudeAccountRef } from '@otherbench/core/types/claude-accounts.js';
import type { Gate } from './approval.js';
import type { BackgroundTasks } from './background.js';
import type { ApprovalTickets } from './tickets.js';
import type { RelayedCall } from './relay.js';

/** How long a Claude Code process with no reply in progress stays alive for the next message. */
export const LIVE_IDLE_MS = 30 * 60_000;

/** At most this many live processes; starting another closes the longest-idle one with no work running. Each runs its own MCP servers. */
export const MAX_LIVE = 3;

/**
 * How long a process whose background task finished between replies counts
 * as in a turn while Claude Code starts the turn that carries on after it.
 * That turn's first frame can take a while on a big context (13s at 642k
 * tokens); one that hasn't begun by then isn't waited for any longer.
 */
export const SELF_START_WAIT_MS = 2 * 60_000;

/** An input stream that stays open: each message pushed is the next user turn of the same process. */
export class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly queued: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(message: SDKUserMessage): void {
    this.queued.push(message);
    this.wake?.();
  }

  /** Ends the input; the process finishes what it's doing and exits. */
  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.queued.length > 0) yield this.queued.shift()!;
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

/** What a live process reads from: Claude Code's output, and the controls of the query that produces it. */
export type LiveQuery = AsyncIterable<SDKMessage> & {
  interrupt(): Promise<unknown>;
  /** Drops one queued message by uuid; true when it was still queued (untyped in SDK 0.3.287). */
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
  stopTask?(taskId: string): Promise<unknown>;
  /** Switches the running Claude Code's permission mode (what VS Code does when its mode changes). */
  setPermissionMode?(mode: PermissionMode): Promise<unknown>;
  /** The slash commands this Claude Code offers. */
  supportedCommands?(): Promise<SlashCommand[]>;
};

/**
 * One turn's share of a process's output: the messages from when a reply
 * attaches to its own result. Read once.
 */
export class TurnFeed implements AsyncIterable<SDKMessage> {
  private readonly queued: SDKMessage[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(message: SDKMessage): void {
    this.queued.push(message);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
    for (;;) {
      while (this.queued.length > 0) yield this.queued.shift()!;
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

/** The prefix of the id a turn Claude Code started by itself is attached under (it answers no message of ours). */
export const SELF_TURN_PREFIX = 'self-';

/**
 * Whether `msg` is the result of the turn that answered the message `uuid`.
 * A result naming no message (an older Claude Code) counts, except one of a
 * turn Claude Code ran by itself (`origin.kind` 'task-notification'), which
 * ends only a self-started turn: a user's reply that caught the start of such
 * a turn carries on to its own result.
 */
function resultFor(msg: SDKMessage, uuid: string): boolean {
  const m = msg as unknown as { type?: unknown; origin?: { kind?: unknown } };
  if (m.type !== 'result') return false;
  if (m.origin?.kind === 'task-notification') return uuid.startsWith(SELF_TURN_PREFIX);
  const named = messagesNamed(msg);
  return named.length === 0 || named.includes(uuid);
}

/** The messages of ours a frame says its turn answers (`user_message_uuid(s)`, on results and on a turn's frames). */
function messagesNamed(msg: SDKMessage): string[] {
  const m = msg as unknown as { user_message_uuid?: unknown; user_message_uuids?: unknown };
  return [...(typeof m.user_message_uuid === 'string' ? [m.user_message_uuid] : []), ...(Array.isArray(m.user_message_uuids) ? m.user_message_uuids.filter((u): u is string => typeof u === 'string') : [])];
}

/** The synthetic message the pump puts in a reply's feed when Claude Code starts reading a note mid-turn. */
export const NOTE_PICKED = 'otherbench_note_picked';
export type NotePickedMessage = { type: typeof NOTE_PICKED; noteId: string };

/** A `command_lifecycle` frame's uuid and state, or null for anything else (the SDK doesn't type these). */
export function lifecycleOf(message: SDKMessage): { uuid: string; state: string } | null {
  const m = message as unknown as { type?: unknown; command_uuid?: unknown; state?: unknown };
  if (m.type !== 'command_lifecycle' || typeof m.command_uuid !== 'string' || typeof m.state !== 'string') return null;
  return { uuid: m.command_uuid, state: m.state };
}

/**
 * Whether a frame says a background task (a helper, a backgrounded shell)
 * finished in a way Claude Code carries on after. One kept out of the
 * transcript, or ambient (a watcher), starts no turn.
 */
function isTaskFinished(message: SDKMessage): boolean {
  const m = message as unknown as { type?: unknown; subtype?: unknown; skip_transcript?: unknown; ambient?: unknown };
  return m.type === 'system' && m.subtype === 'task_notification' && m.skip_transcript !== true && m.ambient !== true;
}

/** What one reply binds a live process's hooks to while it runs. */
export interface TurnBinding {
  gate: Gate;
  /** Audits auto-mode classifier blocks (only set when the process runs in auto mode). */
  permissionDenied?: HookCallback;
  /** Runs an `artifact` call for this reply (Deck #896); absent when the profile turns artifacts off. */
  artifact?: (args: unknown) => Promise<unknown>;
  /** Runs a `recall` call for this reply (spec 2026-10-09-recall-design); absent when the profile turns recall off. */
  recall?: (args: unknown) => Promise<unknown>;
  /** Runs a propose_plan call for this reply (spec 2026-10-12-thread-cards-design); absent when the reply isn't planning. */
  plan?: (args: unknown) => Promise<unknown>;
  /** Runs a set_chat_agenda call for this reply; absent when the reply isn't offered it. */
  agenda?: (args: unknown) => Promise<unknown>;
  /** Runs a set_chat_status call for this reply; absent when the engine has no status tool. */
  status?: (args: unknown) => Promise<unknown>;
  /** Runs a relayed MCP tool's (already approved) call for this reply, with the reply's tool context. */
  relay?: (spec: ToolSpec, args: unknown, call?: RelayedCall) => Promise<unknown>;
  /** This reply's approval tickets for relayed calls with `describeCall` (tickets.ts); cleared when the reply ends. */
  tickets?: ApprovalTickets;
  /**
   * What each relayed generator call returned, by its tool-use id, until the
   * reply's mapper takes it for that call's result: Claude Code's transcript
   * keeps only its text, and the reply needs the image or video itself. One
   * holds up to a video's 64 MB of base64, so each is taken once and the map
   * is cleared when the reply ends.
   */
  results: Map<string, unknown>;
  /** Keeps the summary of a /compact this reply sent (the PostCompact hook, manual trigger); absent when the reply isn't one. */
  compacted?: (summary: string) => void;
}

/** Which of OtherBench's own tools a process's server carries; fixed when it starts. */
export interface OtherBenchServerSwitches {
  artifacts: boolean;
  recall: boolean;
  /** propose_plan, for a reply in Plan mode. */
  plan: boolean;
  /** set_chat_status (spec 2026-11-15-chat-done-status-design): on whenever the engine has it. */
  status: boolean;
  /** set_chat_agenda (spec 2026-12-07-chat-agenda-design): while Settings has it on, in chats not made by another chat. */
  agenda: boolean;
  /** `buildRelay(...).hash` of the relayed MCP tools; '' for none (relay.ts). */
  relay: string;
}

/**
 * One Claude Code process kept alive between replies (spec amendment:
 * live sessions). Its options -- and so its hooks -- are fixed when it
 * starts, so the hooks call through `binding`, which each reply sets for its
 * own approvals context and clears when it ends.
 *
 * Its output is read for its whole life, by one reader (spec
 * 2026-10-17-claude-background-helpers-design): a reply that `attach`es gets
 * its turn up to its own result, and anything else -- what Claude Code does
 * between replies -- goes to `onIdle`. So output from a turn a reply didn't
 * start never reaches it.
 */
export class LiveProcess {
  sessionId: string | null = null;
  busy = true;
  lastUsed = Date.now();
  binding: TurnBinding | null = null;
  /** Claude Code's name for this process's artifact tool (Deck #896), or null when its OtherBench server has none. */
  artifactTool: string | null = null;
  /** Claude Code's name for this process's recall tool, or null when its OtherBench server has none. */
  recallTool: string | null = null;
  /** Claude Code's name for this process's plan tool, or null when its server has none. */
  planTool: string | null = null;
  /** Claude Code's name for this process's set_chat_status tool, or null when its OtherBench server has none. */
  statusTool: string | null = null;
  /** Claude Code's name for this process's set_chat_agenda tool, or null when its OtherBench server has none. */
  agendaTool: string | null = null;
  /** Claude Code's name for each relayed MCP tool on this process's OtherBench server -> the API model's name for it. */
  relayNames = new Map<string, string>();
  readonly stderr: string[] = [];
  private closed = false;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where output goes while no reply is attached (the engine's background handling). */
  onIdle: (message: SDKMessage) => void = () => {};
  /** Why the output ended, when it ended with an error. */
  failure: unknown = null;
  /**
   * The permission mode Claude Code is running in, as it last said (each
   * turn's init and its status messages), or as it was started or last
   * switched. A reply's gate hands calls to the classifier only while this is 'auto'.
   */
  permissionMode: string | null = null;
  /** Whether this process can run in auto mode at all (it runs on the Claude login). */
  canAuto = false;
  /** The backend this process was started on: an endpoint's URL, `claude`, or `claude:<slug>`. */
  backend = 'claude';
  /**
   * The Claude account it runs on (none for main's inherited folder, or an
   * endpoint). A turn Claude Code starts by itself runs here, whatever the
   * chat's account is now.
   */
  account: ClaudeAccountRef | undefined = undefined;
  /**
   * The chat's Auto as last set for this process, recorded the moment it
   * changes: calls go to the classifier only while this is on AND Claude Code
   * is in auto mode, so switching Auto off holds even before (or if never)
   * Claude Code confirms the switch.
   */
  wantsAuto = false;
  /** The background tasks this process is running for its chat (set by its first reply). */
  background: BackgroundTasks | null = null;
  /**
   * The reply that ran last (a user's or a self-started one): what its
   * helpers' calls between replies are gated with, and what a turn Claude
   * Code starts by itself follows.
   */
  last: { chatId: string; messageId: string; profileId: string; policy: ToolPolicy; ctx: ToolContext; autoMode: boolean; unattended: boolean } | null = null;
  /** Notes pushed into this process -> the reply message each was sent to; only those Claude Code hasn't started. */
  readonly notes = new Map<string, string>();
  /** Notes Claude Code started while no turn was attached: a follow-on turn is beginning for them. */
  readonly starting: string[] = [];
  /** Notes Claude Code started in this process (read mid-reply, or run as a follow-on). */
  readonly read = new Set<string>();
  /**
   * Notes the engine is asking Claude Code to cancel: their `cancelled` frame
   * is accounted for by whoever asked, so it isn't reported dropped.
   */
  readonly cancelling = new Set<string>();
  /** What this Claude Code says it can do (the init message's capabilities). */
  capabilities: string[] = [];
  /** Called once when the process closes or its output ends, with the notes that never got read. */
  onClosed: (dropped: string[]) => void = () => {};
  /**
   * Called with notes nobody will show: started ones whose turn ended before
   * it showed anything (an early error), and queued ones Claude Code
   * cancelled or completed without being asked. The engine also calls it for
   * notes picked in a turn nobody reads.
   */
  onDropped: (dropped: string[]) => void = () => {};
  private reportedClosed = false;
  private attached: { uuid: string; feed: TurnFeed } | null = null;
  private freeWaiters: (() => void)[] = [];
  private outputEnded = false;
  /** Set while a turn is due: a background task finished with no reply attached, and Claude Code's turn after it hasn't begun or ended yet. */
  private turnDue: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly key: string,
    readonly input: PromptQueue,
    readonly abortController: AbortController,
    readonly query: LiveQuery
  ) {
    void this.pump(query[Symbol.asyncIterator]());
  }

  /** The one reader of this process's output. */
  private async pump(iterator: AsyncIterator<SDKMessage>): Promise<void> {
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        // The background tasks see everything, in the order it came.
        this.background?.handle(next.value);
        this.noteMode(next.value);
        const turn = this.attached;
        // Claude Code carries on by itself after a task that finished between replies; until that turn's
        // first frame attaches it (or its result), the process is in a turn, so the pool keeps it.
        if (!turn && isTaskFinished(next.value)) this.expectTurn();
        else if (!turn && (next.value as { type?: unknown }).type === 'result') this.clearTurnDue();
        const life = lifecycleOf(next.value);
        if (life && this.notes.has(life.uuid)) {
          if (life.state === 'started') {
            this.notes.delete(life.uuid);
            this.read.add(life.uuid);
            if (turn) {
              turn.feed.push({ type: NOTE_PICKED, noteId: life.uuid } as unknown as SDKMessage);
              continue;
            }
            this.starting.push(life.uuid);
          } else if (life.state === 'cancelled' || life.state === 'completed') {
            this.notes.delete(life.uuid);
            // Dropped unasked (one we asked to cancel is accounted for by the asker): nothing else would say it never ran.
            if (!this.cancelling.has(life.uuid)) this.onDropped([life.uuid]);
          }
        } else if (life && (life.state === 'cancelled' || life.state === 'completed')) {
          // A started note whose turn never began here (it ended at once): nothing waits for it now.
          this.forgetStarting([life.uuid]);
        }
        // Likewise a result naming a started note whose turn showed nothing before it (an early error).
        if ((next.value as { type?: unknown }).type === 'result') this.forgetStarting(messagesNamed(next.value));
        if (turn && (next.value as { type?: unknown }).type === 'result' && !resultFor(next.value, turn.uuid)) {
          // Another turn's result (one Claude Code ran by itself) never ends this reply.
          this.onIdle(next.value);
        } else if (turn) {
          turn.feed.push(next.value);
          if (resultFor(next.value, turn.uuid)) this.detach();
        } else {
          this.onIdle(next.value);
        }
      }
    } catch (err) {
      this.failure = err;
    } finally {
      this.outputEnded = true;
      this.detach();
      this.clearTurnDue();
      // Its tasks ended with its output, and the pool never closes a process still running one.
      try {
        this.background?.closeAll();
      } catch (err) {
        console.error('[engine-claude-code] could not report the background tasks of a process that ended:', err);
      }
      this.reportClosed();
    }
  }

  /** Keeps the mode Claude Code reports: at the start of each turn (init) and when it changes (status). */
  private noteMode(message: SDKMessage): void {
    const m = message as unknown as { type?: unknown; subtype?: unknown; permissionMode?: unknown };
    if (m.type === 'system' && (m.subtype === 'init' || m.subtype === 'status') && typeof m.permissionMode === 'string') this.permissionMode = m.permissionMode;
    const caps = (message as unknown as { capabilities?: unknown }).capabilities;
    if (m.type === 'system' && m.subtype === 'init' && Array.isArray(caps)) this.capabilities = caps.filter((c): c is string => typeof c === 'string');
  }

  /** Tells `onClosed` which notes were never read, once. */
  private reportClosed(): void {
    if (this.reportedClosed) return;
    this.reportedClosed = true;
    const dropped = [...this.notes.keys(), ...this.starting];
    this.notes.clear();
    this.starting.length = 0;
    this.wakeIfFree();
    this.onClosed(dropped);
  }

  /**
   * Takes `ids` out of `starting`: Claude Code ended their turns before
   * showing anything, so no follow-on ran them and `onDropped` is told.
   */
  private forgetStarting(ids: string[]): void {
    const gone = this.starting.filter((id) => ids.includes(id));
    if (gone.length === 0) return;
    this.starting.splice(0, this.starting.length, ...this.starting.filter((id) => !ids.includes(id)));
    this.wakeIfFree();
    this.onDropped(gone);
  }

  /** Whether Claude Code in this process still has note `noteId`: queued, starting, or read. */
  knows(noteId: string): boolean {
    return this.notes.has(noteId) || this.starting.includes(noteId) || this.read.has(noteId);
  }

  /**
   * The started notes whose turn begins with `message` (a main-agent frame
   * read while nothing is attached), taken out of `starting`; [] when it isn't
   * theirs. A turn Claude Code runs for a background task (origin
   * 'task-notification') isn't, nor one whose frame names only other
   * messages. A frame naming none is taken to be theirs: Claude Code runs a
   * note it started next. The caller attaches the turn at once.
   */
  takeStarting(message: SDKMessage): string[] {
    if (this.starting.length === 0) return [];
    if ((message as unknown as { origin?: { kind?: unknown } }).origin?.kind === 'task-notification') return [];
    const named = messagesNamed(message);
    if (named.length === 0) return this.starting.splice(0);
    const theirs = this.starting.filter((id) => named.includes(id));
    if (theirs.length > 0) this.starting.splice(0, this.starting.length, ...this.starting.filter((id) => !named.includes(id)));
    return theirs;
  }

  /**
   * Switches the running Claude Code to `mode`. False when this Claude Code
   * can't be switched (it has no setPermissionMode), or the switch failed.
   */
  async switchMode(mode: PermissionMode): Promise<boolean> {
    if (!this.query.setPermissionMode || this.closed) return false;
    try {
      await this.query.setPermissionMode(mode);
    } catch (err) {
      console.error('[engine-claude-code] could not switch Claude Code to ' + mode + ' mode:', err);
      return false;
    }
    this.permissionMode = mode;
    return true;
  }

  /** The output of the turn answering the message `uuid`, up to its result. Attach before sending that message. */
  attach(uuid: string): TurnFeed {
    const feed = new TurnFeed();
    if (this.outputEnded) {
      feed.end();
      return feed;
    }
    this.attached?.feed.end();
    this.attached = { uuid, feed };
    this.clearTurnDue();
    return feed;
  }

  /**
   * Whether a turn is running in this process or about to: one is attached,
   * Claude Code started a note whose turn hasn't begun (its frames would
   * reach any reply that attached meanwhile), or a background task finished
   * between replies and the turn Claude Code carries on with hasn't begun.
   */
  get inTurn(): boolean {
    return this.attached !== null || this.starting.length > 0 || this.turnDue !== null;
  }

  /** A turn is due (see `turnDue`), for at most SELF_START_WAIT_MS. */
  private expectTurn(): void {
    if (this.turnDue !== null) clearTimeout(this.turnDue);
    this.turnDue = setTimeout(() => this.clearTurnDue(), SELF_START_WAIT_MS);
    this.turnDue.unref?.();
  }

  private clearTurnDue(): void {
    if (this.turnDue === null) return;
    clearTimeout(this.turnDue);
    this.turnDue = null;
    this.wakeIfFree();
  }

  /** Resolves once no turn is running or about to (see `inTurn`). */
  whenFree(): Promise<void> {
    if (!this.inTurn) return Promise.resolve();
    return new Promise((resolve) => this.freeWaiters.push(resolve));
  }

  private wakeIfFree(): void {
    if (this.inTurn) return;
    const waiters = this.freeWaiters;
    this.freeWaiters = [];
    for (const wake of waiters) wake();
  }

  private detach(): void {
    if (!this.attached) return;
    this.attached.feed.end();
    this.attached = null;
    if (this.background) this.background.current = null;
    this.wakeIfFree();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Stops the process for good: input ended, child killed. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.clearTurnDue();
    this.binding = null;
    // Whatever was reading this process's turn learns it's over, and its background tasks end with it.
    this.detach();
    this.background?.closeAll();
    this.input.end();
    this.abortController.abort();
    this.reportClosed();
  }
}

/**
 * The options that fix a process's behaviour for its whole life. A reply can
 * reuse a live process only when these are identical; anything else -- a
 * different model, folder, tool policy, Plan mode, system prompt (which
 * carries project memory), extra folders, thinking budget, effort, backend or credentials -- starts
 * a fresh process. `connection` stands in for the child environment (with the
 * account's config folder, so a slug re-added at another folder never takes a
 * process signed in from the old one), which
 * can't be compared whole: the Agent SDK itself changes the server's
 * environment (`CLAUDE_AGENT_SDK_VERSION`) each time it starts a process.
 * Hashed, so no second plaintext copy of a credential is kept.
 */
export function liveKey(options: Options, connection: { backend: string; token: string | null; configDir?: string | null }, own: OtherBenchServerSwitches): string {
  // The permission mode is left out: Auto is switched on a live process (LiveProcess.switchMode), as VS Code does.
  const { cwd, additionalDirectories, model, tools, disallowedTools, systemPrompt, strictMcpConfig, thinking, effort, settingSources, settings } = options;
  return createHash('sha256')
    .update(JSON.stringify({ connection, artifacts: own.artifacts, recall: own.recall, plan: own.plan, agenda: own.agenda, relay: own.relay, cwd, additionalDirectories, model, tools, disallowedTools, systemPrompt, strictMcpConfig, thinking, effort, settingSources, settings }))
    .digest('hex');
}

/** Resolves when `signal` aborts (never, without one). */
function abortedPromise(signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/**
 * The idle live processes, by Claude Code session id. A reply that continues
 * session S (the session planner already checked S's tip is the message being
 * answered) takes S's process if its options match; otherwise it starts a new
 * one, which joins the pool when its reply finishes. Idle processes close
 * after `idleMs`, and the longest-idle goes first when more than `max` exist.
 */
export class LivePool {
  private readonly idle = new Map<string, LiveProcess>();

  constructor(
    private readonly idleMs = LIVE_IDLE_MS,
    private readonly max = MAX_LIVE
  ) {}

  /**
   * The pooled process on `sessionId`, if its options match `key`; it's now
   * busy. One running a turn it didn't start for this reply (Claude Code's
   * own, or a note's follow-on, also while that is about to begin: `inTurn`)
   * is waited for first, unless `signal` (the reply's) aborts meanwhile:
   * then nothing is taken and the process stays for the next message. A
   * mismatched one is closed.
   */
  async takeWhenFree(sessionId: string, key: string, signal?: AbortSignal): Promise<LiveProcess | null> {
    const waiting = this.idle.get(sessionId);
    if (waiting?.inTurn) {
      await Promise.race([waiting.whenFree(), abortedPromise(signal)]);
      if (signal?.aborted) return null;
    }
    const live = this.idle.get(sessionId);
    if (!live) return null;
    this.idle.delete(sessionId);
    clearTimeout(live.idleTimer);
    if (live.isClosed || live.key !== key) {
      live.close();
      return null;
    }
    live.busy = true;
    return live;
  }

  /**
   * Makes room for one more process: closes the longest-idle ones past the
   * cap. One running a turn (a stopped reply's, one Claude Code started by
   * itself, or a note's follow-on, also about to begin) or a background task
   * is never closed: closing it would end that work, so the cap is exceeded
   * until it ends.
   */
  makeRoom(): void {
    while (this.idle.size >= this.max) {
      let oldest: [string, LiveProcess] | null = null;
      for (const entry of this.idle) {
        if (entry[1].inTurn || entry[1].background?.running) continue;
        if (!oldest || entry[1].lastUsed < oldest[1].lastUsed) oldest = entry;
      }
      if (!oldest) return;
      this.idle.delete(oldest[0]);
      oldest[1].close();
    }
  }

  /** A finished reply hands its process back, ready for the session's next message. */
  release(live: LiveProcess): void {
    live.busy = false;
    live.binding = null;
    live.lastUsed = Date.now();
    if (live.isClosed || !live.sessionId) {
      live.close();
      return;
    }
    const previous = this.idle.get(live.sessionId);
    if (previous && previous !== live) {
      this.idle.delete(live.sessionId);
      previous.close();
    }
    this.makeRoom();
    if (this.max <= 0) {
      live.close();
      return;
    }
    this.idle.set(live.sessionId, live);
    this.armIdleTimer(live);
  }

  /** Closes an idle process after idleMs, unless it has background tasks running (then it looks again later). */
  private armIdleTimer(live: LiveProcess): void {
    live.idleTimer = setTimeout(() => {
      if (live.background?.running || live.inTurn) {
        this.armIdleTimer(live);
        return;
      }
      if (this.idle.get(live.sessionId!) === live) this.idle.delete(live.sessionId!);
      live.close();
    }, this.idleMs);
    live.idleTimer.unref?.();
  }

  /** How many processes are waiting for their next message. */
  get size(): number {
    return this.idle.size;
  }

  /** Closes every idle process (server shutdown). */
  closeAll(): void {
    for (const live of this.idle.values()) live.close();
    this.idle.clear();
  }
}
