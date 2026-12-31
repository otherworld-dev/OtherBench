/**
 * Session rules for an engine that keeps the history in a session of its own:
 * which session a turn carries on, and which replies each one holds. The
 * engine says which it is; only `pickSession` has a rule for one of them.
 */
import type { EngineSessionStore } from '../ports/store.js';
import type { CanonMessage } from '../types/messages.js';
import type { EngineId } from './engine-traits.js';
import { catchUpBlock } from './history-block.js';

/** `catchUp`: another engine replied since the session's last reply, and this block tells the session what it missed. */
export type SessionPlan = { mode: 'continue'; sessionId: string; catchUp?: string } | { mode: 'fresh' };

/**
 * In-process claims on "continue session X in place". Compare siblings or a
 * fast double-send can both see the same message as the session tip; the
 * first claim continues it, the rest start fresh. Released when the turn ends.
 */
export class SessionClaims {
  private readonly held = new Set<string>();
  tryClaim(sessionId: string): boolean {
    if (this.held.has(sessionId)) return false;
    this.held.add(sessionId);
    return true;
  }
  release(sessionId: string): void {
    this.held.delete(sessionId);
  }
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const s = p.replace(/[\\/]+/g, '/').replace(/\/$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  return norm(a) === norm(b);
}

/** What decides whether a session can be returned to after another engine replied. Absent: it never is. */
export interface ReturnContext {
  chatId: string;
  sessions: Pick<EngineSessionStore, 'get'>;
  /** Every message from the root to the new one, not cut at a context line. */
  branchIds: () => ReadonlySet<string>;
  engineOf?: (m: CanonMessage) => EngineId | null;
  /** Whether a turn the session's Claude Code began by itself has yet to be run or declined (`SessionRecord.undecided`). */
  undecided?: (sessionId: string) => boolean;
}

export interface SessionInput {
  /** The engine whose session is being chosen. */
  engine: EngineId;
  /** The branch from its latest context line to the new user message. */
  history: CanonMessage[];
  backend: string;
  cwd: string;
  latestMessageForSession?: (sessionId: string) => string | null;
  returning?: ReturnContext;
  /** On a handover: `EngineRequest.unfinishedHandovers`. The session may hold these after the reply above. */
  unfinishedHandovers?: ReadonlySet<string>;
}

/**
 * The session to return to after another engine replied, and the messages it
 * missed, or null. It is the newest reply of the same engine, on the same backend
 * and folder, and only while nothing suggests it holds anything the branch
 * doesn't (switchable-engines design, 6.2): its row is this chat's and not
 * marked unsafe, every reply it holds is on the branch, and that reply is both
 * the last one recorded and the newest one naming the session. The last two
 * also catch a reply whose recording was lost. A turn it began by itself that
 * nobody has taken up yet, or a missed reply still being written, also rules
 * it out. An older reply of the engine is never looked at: its session would
 * miss the newer one's work.
 */
export function returnTo(input: SessionInput): { sessionId: string; missed: CanonMessage[] } | null {
  const { returning } = input;
  if (!returning || !input.latestMessageForSession) return null;
  const turns = input.history.filter((m) => m.role !== 'system');
  const at = turns.findLastIndex((m) => m.role === 'assistant' && m.engineMeta?.engine === input.engine);
  const reply = turns[at];
  const meta = reply?.engineMeta;
  if (!reply || !meta || reply.status === 'streaming') return null;
  if (meta.backend !== input.backend || !samePath(meta.cwd, input.cwd)) return null;
  const missed = turns.slice(at + 1, -1);
  // With no other engine's reply in between this isn't a switch: such a chat starts fresh, as it always has.
  if (!missed.some((m) => m.role === 'assistant' && returning.engineOf?.(m) !== input.engine)) return null;
  if (missed.some((m) => m.status === 'streaming') || returning.undecided?.(meta.sessionId)) return null;
  const row = returning.sessions.get(input.engine, meta.sessionId);
  if (!row || row.unsafe || row.chatId !== returning.chatId || row.messageIds.at(-1) !== reply.id) return null;
  if (input.latestMessageForSession(meta.sessionId) !== reply.id) return null;
  const branch = returning.branchIds();
  return row.messageIds.every((id) => branch.has(id)) ? { sessionId: meta.sessionId, missed } : null;
}

/**
 * Chooses how this turn's session starts (spec §2, as amended by R12):
 *  - the message directly above the new user message is a reply of this engine:
 *    same backend + workspace, and that reply is the session's tip and not
 *    claimed by an in-flight turn -> continue in place, unless the session was
 *    sent a catch-up and its last recorded reply is another one: a reply
 *    stopped before its init names no session, but its message, and the other
 *    engine's work told with it, are in there. For Codex that holds with no
 *    catch-up too: its reply names the session only once Codex has said it
 *    took the message, so one stopped or lost just before may be in there.
 *    Unfinished summaries don't count when it is asked for another one: they
 *    say nothing of the chat that isn't in it;
 *  - another engine replied since this engine's last reply -> continue that
 *    reply's session with a catch-up block, when it is safe to (`returnTo`),
 *    unclaimed, and the block fits;
 *  - anything else -> a fresh session seeded with OtherBench's history.
 *
 * There is deliberately no "resume with fork" mode. Sessions are continued in
 * place, so once a message stops being its session's tip the session also
 * holds turns from other branches (a retried errored reply, the reply an edit
 * replaced, a compare sibling's turn). `forkSession` copies the WHOLE session,
 * so a fork would hand the model that other branch's history. A fresh session
 * seeded from OtherBench's own branch history is always correct.
 */
export function pickSession(input: SessionInput & { claims: SessionClaims }): SessionPlan {
  const turns = input.history.filter((m) => m.role !== 'system');
  const previous = turns.length >= 2 ? turns[turns.length - 2] : undefined;
  const meta = previous?.role === 'assistant' ? previous.engineMeta : undefined;
  if (!previous || !input.latestMessageForSession) return { mode: 'fresh' };
  if (!meta || meta.engine !== input.engine) {
    const back = returnTo(input);
    const engineOf = input.returning?.engineOf ?? (() => null);
    const catchUp = back ? catchUpBlock({ messages: back.missed, reader: input.engine, engineOf }) : null;
    return back && catchUp !== null && input.claims.tryClaim(back.sessionId) ? { mode: 'continue', sessionId: back.sessionId, catchUp } : { mode: 'fresh' };
  }
  if (meta.backend !== input.backend || !samePath(meta.cwd, input.cwd)) return { mode: 'fresh' };
  const passes = (id: string | null): boolean => id !== null && input.unfinishedHandovers?.has(id) === true;
  const latest = input.latestMessageForSession(meta.sessionId);
  const isTip = latest === previous.id || passes(latest);
  const row = input.returning?.sessions.get(input.engine, meta.sessionId);
  if (row && (row.caughtUp || input.engine === 'codex') && !row.messageIds.slice(row.messageIds.lastIndexOf(previous.id) + 1).every(passes)) return { mode: 'fresh' };
  if (isTip && input.claims.tryClaim(meta.sessionId)) return { mode: 'continue', sessionId: meta.sessionId };
  return { mode: 'fresh' };
}

/**
 * The reply being recorded. `told`: the messages its prompt gives the session
 * as text; `toldChanged`: whether a failed one was rewritten since they were read.
 */
export interface RecordedReply {
  chatId: string;
  messageId: string;
  told?: CanonMessage[];
  toldChanged?: (() => boolean) | undefined;
}

/**
 * Records which replies each session holds, for `returnTo`. Never throws: a
 * reply doesn't fail because this did. A session that couldn't be recorded is
 * marked unsafe instead, so it is never returned to after a switch.
 */
export class SessionRecord {
  /** Turns the engine began by itself that are neither run nor declined yet, and their session. */
  private readonly selfStarts = new Map<string, string>();

  constructor(
    private readonly engine: EngineId,
    private readonly sessions: EngineSessionStore | undefined
  ) {}

  /** The engine began turn `turnId` by itself in the session: it holds something no reply shows, until `decided`. */
  selfStarted(turnId: string, sessionId: string | null): void {
    if (sessionId !== null) this.selfStarts.set(turnId, sessionId);
  }

  /** The turn is being run as a reply (held as one) or was declined (which makes the session unsafe). */
  decided(turnId: string): void {
    this.selfStarts.delete(turnId);
  }

  undecided(sessionId: string): boolean {
    return [...this.selfStarts.values()].includes(sessionId);
  }

  /** The reply starts the new session `sessionId`. */
  began(sessionId: string, reply: RecordedReply): void {
    this.attempt(sessionId, (sessions) => this.hold(sessions, sessionId, reply));
  }

  /**
   * The reply carries on the existing session `sessionId`; with `told`, after
   * a catch-up, which the row then says (`pickSession`). One with no row
   * began before sessions were recorded: what else it holds isn't known, so
   * its new row is unsafe from the start.
   */
  continued(sessionId: string, reply: RecordedReply): void {
    this.attempt(sessionId, (sessions) => {
      const known = sessions.get(this.engine, sessionId) !== null;
      this.hold(sessions, sessionId, reply, reply.told !== undefined);
      if (!known) sessions.markUnsafe(this.engine, sessionId);
    });
  }

  /** The session holds, or may hold, something the stored messages don't. */
  unsafe(sessionId: string | null): void {
    if (sessionId === null) return;
    try {
      this.sessions?.markUnsafe(this.engine, sessionId);
    } catch (err) {
      console.error(`${this.tag()} could not mark session ${sessionId} unsafe:`, err);
    }
  }

  /**
   * The failed replies it was told about are held too: a retry rewrites one in
   * place, and the session would keep the old one. One already rewritten, or a
   * reply told while it was still being written, makes the session unsafe now.
   */
  private hold(sessions: EngineSessionStore, sessionId: string, { chatId, messageId, told = [], toldChanged }: RecordedReply, caughtUp = false): void {
    const failed = told.filter((m) => m.role === 'assistant' && m.status === 'error').map((m) => m.id);
    for (const id of [...failed, messageId]) sessions.hold({ chatId, engine: this.engine, sessionId, messageId: id, caughtUp });
    if (told.some((m) => m.status === 'streaming') || (failed.length > 0 && toldChanged?.())) sessions.markUnsafe(this.engine, sessionId);
  }

  private tag(): string {
    return `[engine-${this.engine.replace('_', '-')}]`;
  }

  private attempt(sessionId: string, write: (sessions: EngineSessionStore) => void): void {
    if (!this.sessions) return;
    try {
      write(this.sessions);
    } catch (err) {
      console.error(`${this.tag()} could not record a reply of session ${sessionId}:`, err);
      this.unsafe(sessionId);
    }
  }
}
