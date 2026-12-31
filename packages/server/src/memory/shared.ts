import { randomUUID } from 'node:crypto';
import { memoryShortenPrompt, type NoteHeadings, type SummaryCheck } from '@otherbench/core/domain/memory.js';
import type { ChatEngine, EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import type { Store } from '@otherbench/core/ports/store.js';
import type { ResolvedProfile } from '@otherbench/core/types/config.js';
import { recordBackgroundUsage } from '../background-usage.js';
import type { Scheduler } from './scheduler.js';

// What project memory and global memory's summarisers share: the one update
// queue, the tool-less utility call to the memory model, and picking that model.

/** How long one summariser call may take before it is abandoned. */
export const MEMORY_UPDATE_TIMEOUT_MS = 120_000;

/** Finish reasons (AI SDK and Anthropic spellings) that mean the answer is incomplete or withheld. */
const TRUNCATING_FINISH_REASONS: ReadonlySet<string> = new Set(['length', 'max_tokens', 'model_context_window_exceeded', 'content-filter', 'refusal', 'error']);

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs memory updates one at a time, project and global alike, so a slow or
 * metered memory model is never hit in parallel and each update reads the
 * note the previous one wrote.
 */
export class MemoryQueue {
  private tail: Promise<void> = Promise.resolve();
  private outstanding = 0;

  /** Runs `job` after everything queued before it. */
  add<T>(job: () => Promise<T>): Promise<T> {
    this.outstanding += 1;
    const run = this.tail.then(job);
    const done = (): void => {
      this.outstanding -= 1;
    };
    this.tail = run.then(done, done);
    return run;
  }

  /** Resolves once every queued job has finished. */
  async idle(): Promise<void> {
    while (this.outstanding > 0) {
      await this.tail;
      await Promise.resolve();
    }
  }
}

export interface AskDeps {
  engine: ChatEngine;
  scheduler: Scheduler;
  now: () => number;
  timeoutMs: number;
  /** Stops for the calls in flight, so the owner's dispose() can abort them. */
  running: Set<() => void>;
  /** Where what each call used is recorded (recordBackgroundUsage); without it nothing is. */
  store?: Pick<Store, 'models' | 'usage'>;
}

/** `byEngine`: the engine said it couldn't, rather than OtherBench giving up on it or cutting it off. */
export type AskFailure = { ok: false; error: string; byEngine?: true };

/**
 * One tool-less utility call, abandoned after `timeoutMs`. The whole
 * instruction is one user message: Claude Code's utility path reads only
 * that. Every wait on the stream races the timeout, so an engine that
 * ignores the abort can't hold the queue. What the call used is recorded
 * against `aboutMessageId`, the newest reply it reads (null: a call about no
 * stored reply, such as an import's, records nothing).
 */
export async function askMemoryModel(
  deps: AskDeps,
  profile: ResolvedProfile,
  chatId: string,
  aboutMessageId: string | null,
  prompt: string
): Promise<{ ok: true; text: string } | AskFailure> {
  const startedAt = deps.now();
  const controller = new AbortController();
  let timedOut = false;
  let stopped = false;
  let wake!: () => void;
  const interrupted = new Promise<'interrupted'>((resolve) => (wake = () => resolve('interrupted')));
  const stop = (): void => {
    stopped = true;
    controller.abort();
    wake();
  };
  deps.running.add(stop);
  const timer = deps.scheduler.setTimeout(() => {
    timedOut = true;
    stop();
  }, deps.timeoutMs);
  const failure = (error: string): AskFailure => (timedOut ? timeoutFailure : { ok: false, error, ...(stopped ? {} : { byEngine: true }) });
  const timeoutFailure = { ok: false as const, error: `The model didn't answer within ${Math.round(deps.timeoutMs / 1000)} s.` };
  let text = '';
  let finished = false;
  let iterator: AsyncIterator<EngineEvent> | undefined;
  try {
    iterator = deps.engine
      .stream({
        profile,
        messages: [
          {
            id: `memory-prompt:${randomUUID()}`,
            chatId,
            parentId: null,
            role: 'user',
            parts: [{ type: 'text', text: prompt }],
            status: 'complete',
            error: null,
            producedBy: null,
            createdAt: deps.now(),
          },
        ],
        tools: [],
        signal: controller.signal,
        chatId,
        messageId: `memory-update:${randomUUID()}`,
        workspaceRoot: null,
        purpose: 'utility',
      })
      [Symbol.asyncIterator]();
    for (;;) {
      const step = await Promise.race([iterator.next(), interrupted]);
      if (step === 'interrupted' || step.done) break;
      const event = step.value;
      if (event.type === 'text-delta') text += event.text;
      else if (event.type === 'error') return failure(event.error.message);
      else if (event.type === 'finish') {
        // Billed whatever becomes of the note, so recorded first.
        if (deps.store && aboutMessageId !== null) recordBackgroundUsage(deps.store, { chatId, messageId: aboutMessageId, profile, usage: event.usage, latencyMs: deps.now() - startedAt, purpose: 'memory' });
        // A cut-off note must never be saved: it can parse as a valid, shorter note.
        if (TRUNCATING_FINISH_REASONS.has(event.finishReason)) {
          return { ok: false, error: `The model's answer was cut off (finish reason "${event.finishReason}").` };
        }
        // The note is complete; a Claude Code stream can stay open after this.
        finished = true;
        break;
      }
    }
  } catch (err) {
    return failure(errorMessage(err));
  } finally {
    deps.scheduler.clearTimeout(timer);
    deps.running.delete(stop);
    // Tear the call down (a Claude Code child, say) whether or not it finished.
    controller.abort();
    try {
      void Promise.resolve(iterator?.return?.()).catch(() => undefined);
    } catch {
      /* the engine's own problem */
    }
  }
  if (finished) return { ok: true, text };
  if (timedOut) return timeoutFailure;
  if (stopped) return { ok: false, error: 'The memory service was shut down.' };
  return { ok: true, text };
}

/**
 * Asks for an updated note and checks it with `finalise`. A note refused only
 * for being over the cap gets one more call asking the model to shorten that
 * note, instead of the update being thrown away: a note near the cap otherwise
 * fails nearly every update, so it never changes again and every chat behind
 * it is retried (and billed) at each start.
 */
export async function askForNote(
  deps: AskDeps,
  profile: ResolvedProfile,
  chatId: string,
  aboutMessageId: string | null,
  prompt: string,
  finalise: (output: string) => SummaryCheck,
  headings: NoteHeadings
): Promise<{ ok: true; check: SummaryCheck } | AskFailure> {
  const answer = await askMemoryModel(deps, profile, chatId, aboutMessageId, prompt);
  if (!answer.ok) return answer;
  const check = finalise(answer.text);
  if (check.ok || check.tooLong === undefined) return { ok: true, check };
  const shorter = await askMemoryModel(deps, profile, chatId, aboutMessageId, memoryShortenPrompt(check.tooLong, headings));
  if (!shorter.ok) return shorter;
  return { ok: true, check: finalise(shorter.text) };
}

/**
 * The first of `candidates` that exists, isn't archived and resolves. The
 * mock engine answers everything with the same canned reply, so it can never
 * write a note: it's only used when it's `chosen` (the Memory model setting).
 */
export async function pickMemoryProfile(
  store: Store,
  resolveProfile: (profileId: string) => Promise<ResolvedProfile>,
  candidates: (string | null)[],
  chosen: string | null
): Promise<ResolvedProfile | null> {
  for (const id of new Set(candidates)) {
    if (id === null) continue;
    const row = store.profiles.get(id);
    if (!row || row.archivedAt !== null) continue;
    try {
      const profile = await resolveProfile(id);
      if (profile.connection.kind === 'mock' && id !== chosen) continue;
      return profile;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Asks the profile `pickMemoryProfile` gives. When that one is Codex and Codex
 * says it can't (its plan is used up, it is signed out or not installed), the
 * next candidate stands in, once. Null when there is no profile to ask. No
 * other engine has one: a note meant for a local model must not go elsewhere
 * because that model was off.
 */
export async function askMemoryProfile<T extends { ok: true }>(
  store: Store,
  resolveProfile: (profileId: string) => Promise<ResolvedProfile>,
  candidates: (string | null)[],
  chosen: string | null,
  ask: (profile: ResolvedProfile) => Promise<T | AskFailure>
): Promise<{ profile: ResolvedProfile; answer: T | AskFailure } | null> {
  const profile = await pickMemoryProfile(store, resolveProfile, candidates, chosen);
  if (!profile) return null;
  const answer = await ask(profile);
  if (answer.ok || !answer.byEngine || profile.connection.kind !== 'codex') return { profile, answer };
  const standIn = await pickMemoryProfile(store, resolveProfile, candidates.filter((id) => id !== profile.id), chosen);
  if (!standIn) return { profile, answer };
  console.warn(`[otherbench-server] ${standIn.name} stands in for ${profile.name}, which failed: ${answer.error}`);
  const second = await ask(standIn);
  return { profile: standIn, answer: second.ok ? second : { ok: false, error: `${answer.error} Its stand-in (${standIn.name}) failed too: ${second.error}` } };
}
