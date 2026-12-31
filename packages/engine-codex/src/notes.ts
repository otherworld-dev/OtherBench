import { notesToParts } from '@otherbench/core/domain/notes.js';
import { newImages, omittedImagesNotice, skippedFiles, type NewImage } from '@otherbench/core/domain/new-message.js';
import type { ChatEngine, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import { CodexRequestError } from './app-server.js';
import type { UserInput } from './protocol/v2/UserInput.js';
import { userInput } from './user-input.js';
import { deferred, within } from './within.js';

/** A message sent while a reply runs. */
export type Note = Parameters<NonNullable<ChatEngine['sendToReply']>>[1];

/** Gives a note to the turn that runs. Throws a CodexRequestError when Codex says no. */
export type Steer = (noteId: string, input: UserInput[]) => Promise<unknown>;

/** How long one waits for a turn. Whoever sent it waits too, a paired machine for a minute at most. */
const HOLD_MS = 30_000;

interface Given {
  /** `send` said yes, so whoever sent it leaves it to us. */
  taken: boolean;
  /** What to tell the user once Codex has read it: the attachments left out. */
  notices: string[];
}

/** The new message's images, and what the user is told of the attachments that don't go with it. */
export async function attachmentsOf(req: EngineRequest): Promise<{ images: NewImage[]; notices: string[] }> {
  const { images, omitted } = await newImages(req);
  const skipped = skippedFiles(req.messages.at(-1));
  return { images, notices: [skipped.length > 0 ? `Not sent to Codex (only images are): ${skipped.join(', ')}.` : null, omittedImagesNotice(omitted, 'Codex')].filter((text) => text !== null) };
}

/**
 * The notes of one reply, over all its turns. Each ends once: read by Codex, refused (`send` says false), or given back
 * by `end`. Codex can't be told to drop one it has, so only one it hasn't can be taken back.
 */
export class ReplyNotes {
  private readonly held = new Set<string>();
  /** Codex has these, or may have, and hasn't said that it read them. */
  private readonly given = new Map<string, Given>();
  private readonly read = new Map<string, Given>();
  private readonly asking = new Set<Promise<unknown>>();
  /** Null while no turn can take one. */
  private steer: Steer | null = null;
  private changed = deferred<void>();
  private over = false;
  private readonly ended = deferred<void>();
  /** The note before, so that they arrive in order. */
  private last: Promise<'sent' | 'refused' | 'withdrawn'> = Promise.resolve('sent');

  constructor(
    private readonly req: EngineRequest,
    /** How long Codex's answer to a note is still waited for once the reply is over. */
    private readonly answerMs: number,
    private readonly holdMs = HOLD_MS
  ) {}

  /** Whether the reply took it. Waits while its turn starts, and between two turns. */
  async send(note: Note): Promise<boolean> {
    if (this.over) return false;
    this.held.add(note.id);
    const pass = this.pass(note, this.last).finally(() => this.held.delete(note.id));
    const mine = (this.last = pass.catch(() => 'refused' as const));
    try {
      return (await pass) === 'sent';
    } finally {
      // Only those that already waited behind a refused one are refused with it: they would overtake it.
      if (this.last === mine) this.last = Promise.resolve('sent');
    }
  }

  private async pass(note: Note, before: Promise<unknown>): Promise<'sent' | 'refused' | 'withdrawn'> {
    const until = Date.now() + this.holdMs;
    // It goes as a message does, so its attachments are held to the same rules.
    const message = { ...this.req, messages: [{ ...this.req.messages.at(-1)!, parts: notesToParts([note]) }] };
    const { images, notices } = await attachmentsOf(message);
    const refused = (await before) === 'refused';
    while (!refused && !this.steer && !this.over && (await within(this.changed.promise, until - Date.now())));
    if (!this.held.delete(note.id)) return 'withdrawn';
    if (refused || !this.steer) return 'refused';
    const given: Given = { taken: false, notices };
    this.given.set(note.id, given);
    const answer = this.steer(note.id, userInput(message, { mode: 'continue', sessionId: '' }, images));
    const asked = Promise.race([answer, this.ended.promise.then(() => within(answer, this.answerMs))]);
    this.asking.add(asked);
    try {
      await asked;
    } catch (err) {
      // Without an answer from Codex it may have it all the same.
      if (err instanceof CodexRequestError) this.given.delete(note.id);
      return 'refused';
    } finally {
      this.asking.delete(asked);
    }
    // The reply ended meanwhile, answered or not, so nobody would give it back.
    if (this.over && !this.read.has(note.id)) return 'refused';
    given.taken = true;
    return 'sent';
  }

  /** The turn that takes notes from now on; null for none. */
  into(steer: Steer | null): void {
    this.steer = steer;
    this.changed.resolve();
    this.changed = deferred();
  }

  withdraw(id: string): boolean {
    return this.held.delete(id);
  }

  knows(id: string): boolean {
    return this.held.has(id) || this.given.has(id) || this.read.has(id);
  }

  /** Codex read it: what to tell the user of it, or null when it is no note, or known already. */
  picked(id: string): string[] | null {
    const given = this.given.get(id);
    if (!given) return null;
    this.given.delete(id);
    this.read.set(id, given);
    return given.notices;
  }

  /** Codex read it, but nobody got to hear of it. */
  unseen(id: string): void {
    const given = this.read.get(id);
    if (!given) return;
    this.read.delete(id);
    this.given.set(id, given);
  }

  /** The reply is over. Gives the notes it took that no reply shows. */
  end(): string[] {
    this.over = true;
    this.ended.resolve();
    this.into(null);
    return [...this.given].filter(([, { taken }]) => taken).map(([id]) => id);
  }

  /** The notes the thread may hold though no reply shows them, once Codex has answered for each or the wait is over. */
  async leftOver(): Promise<string[]> {
    await Promise.allSettled(this.asking);
    return [...this.given.keys()];
  }
}
