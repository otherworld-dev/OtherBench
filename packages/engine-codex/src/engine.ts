import { existsSync } from 'node:fs';
import { CLEAR_ON_ITS_OWN } from '@otherbench/core/domain/context-lines.js';
import { pickSession, returnTo, SessionClaims, SessionRecord, type SessionInput, type SessionPlan } from '@otherbench/core/domain/engine-session.js';
import { compactFocus, sendsClear } from '@otherbench/core/domain/new-message.js';
import { HANDOVER_PROMPT } from '@otherbench/core/domain/handover.js';
import { toolContextFor } from '@otherbench/core/domain/tool-context.js';
import type { ChatEngine, ConnectionTestResult, DiscoveredModel, EngineBackgroundEvent, EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { Connection, ToolPolicy } from '@otherbench/core/types/config.js';
import type { EngineMeta } from '@otherbench/core/types/messages.js';
import type { PlanUsage } from '@otherbench/core/types/usage.js';
import { WAITS, type CodexEngineDeps, type Waits } from './deps.js';
import { classifyThrown, isRefusedThread, SignInUnavailable } from './errors.js';
import { HookServer } from './hook-server.js';
import { answered, LiveCodex } from './live-codex.js';
import { discovered, effortFor, modelsOf } from './models.js';
import { attachmentsOf, ReplyNotes, type Note } from './notes.js';
import { CARRY_OUT, NotCarriedOut, notCarriedOut, whilePlanning } from './plan-switch.js';
import { mergeRateLimits, stillOpen } from './plan-usage.js';
import { ProcessPool, startKey, type PooledProcess } from './process-pool.js';
import type { UserInput } from './protocol/v2/UserInput.js';
import { auditViolation, CodexReply, replyLife, type ReplyInput } from './reply.js';
import { startConfig } from './start-config.js';
import { redactor, secretValues, type Redact } from './stderr-tail.js';
import { resumeThread, startThread, type ThreadInput } from './threads.js';
import { toolsSignature } from './tools-server.js';
import { asText, instructionsFor, userInput } from './user-input.js';
import { untilAborted } from './within.js';

export type { CodexEngineDeps } from './deps.js';

const NOTHING_TO_COMPACT = "There's no Codex thread here to compact. Send a message first, or use /clear to start fresh.";
const NOTHING_TO_HAND_OVER = "There's no Codex thread here to hand over. Send a message first, then start the fresh chat.";
const NOT_UP_TO_DATE = "Codex hasn't been told yet what another AI did in this chat. Send a message first, then try again.";
const STARTS_ANEW = "Your next message starts a new Codex thread with this chat's history, so there's nothing to compact yet.";
/** What side calls and model lists run as: no chat's, so no chat's end closes it. */
const UTILITY = 'utility';
const UTILITY_POLICY: ToolPolicy = { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask', agentWeb: false };
const PROBE_MS = 60_000;

/** What decides which process a reply can use. */
interface Wanted {
  connectionId: string;
  /** What its replies' contexts name as their chat. */
  chatId: string;
  lane: string;
  policy: ToolPolicy;
  workspaceRoot: string | null;
  folders: NonNullable<EngineRequest['folders']>;
  /** Folders of notes an incognito chat keeps closed. */
  closedFolders: readonly string[];
  tools: readonly ToolSpec[];
  signal: AbortSignal;
}

interface Taken {
  process: PooledProcess;
  live: LiveCodex;
  cwd: string;
}

/** Cleans what a request's errors say. Before a process is taken for it, only what every process is given is known. */
interface Words {
  redact: Redact;
}

/** A refusal in words of its own. */
class Refused extends Error {}

/**
 * Runs OtherBench turns through Codex's app-server, on a ChatGPT sign-in. Codex owns the agent loop, its shell and its
 * patches, in its own sandbox; OtherBench owns permission (hook-gate.ts, tools-server.ts), what is held against it
 * (call-watch.ts) and the transcript. One process works on one reply at a time.
 */
export class CodexChatEngine implements ChatEngine {
  private readonly pool: ProcessPool;
  private readonly claims = new SessionClaims();
  private readonly record: SessionRecord;
  private readonly lives = new Set<LiveCodex>();
  /** What each chat's ended replies still have to clear up. */
  private readonly clearing = new Map<string, Set<Promise<void>>>();
  /** Threads OpenAI refused, for the notice when a reply is tried again: the failed one that says so is then gone. */
  private readonly refused = new Set<string>();
  /** What was sent to each reply that runs, by its message. */
  private readonly notes = new Map<string, ReplyNotes>();
  /** What was last said of each connection's plan, and for which account. */
  private readonly usage = new Map<string, { account: string; usage: PlanUsage }>();
  private background: (event: EngineBackgroundEvent) => void = () => {};
  private hooks: Promise<HookServer> | null = null;
  private disposed = false;

  constructor(private readonly deps: CodexEngineDeps) {
    this.pool = new ProcessPool(deps.idleMs, deps.maxLive);
    this.record = new SessionRecord('codex', deps.sessions);
  }

  async *stream(req: EngineRequest): AsyncIterable<EngineEvent> {
    const words = this.words();
    try {
      yield* req.purpose === 'utility' ? this.sideCall(req, words) : this.turn(req, words);
    } catch (err) {
      // TurnRunner marks a stopped reply itself.
      if (req.signal.aborted) return;
      if (err instanceof Refused) yield { type: 'error', error: { kind: 'unknown', retryable: false, message: err.message } };
      else if (err instanceof NotCarriedOut) {
        const why = classifyThrown(err.cause, words.redact);
        yield { type: 'error', error: { ...why, message: notCarriedOut(why.message) } };
      } else yield { type: 'error', error: classifyThrown(err, words.redact) };
    }
  }

  private async *turn(req: EngineRequest, words: Words): AsyncGenerator<EngineEvent> {
    const { profile, signal, chatId, messageId } = req;
    const compacting = compactFocus(req) !== null;
    const handover = req.handover === true;
    if (sendsClear(req)) throw new Refused(CLEAR_ON_ITS_OWN);
    if (req.job === true || req.guided !== undefined) throw new Refused("Codex can't be used in this chat.");
    if (req.workspaceRoot && !existsSync(req.workspaceRoot)) throw new Refused(`Workspace folder ${req.workspaceRoot} doesn't exist.`);
    // First of all, so that a missing install or sign-in says so and starts nothing.
    await this.usable(profile.connection.id, signal);
    // What a stopped reply left running could still write in the chat's folder.
    await this.cleared(chatId, signal);

    const context = toolContextFor(req);
    const wanted: Wanted = { connectionId: profile.connection.id, chatId, lane: `${chatId} ${profile.id}`, policy: profile.toolPolicy, workspaceRoot: req.workspaceRoot, folders: context.folders ?? [], closedFolders: context.closedNotes ?? [], tools: req.tools, signal };
    // With a plan to make too: a folder Codex can't be held to is said before it, not after.
    const { cwd, shell, config } = this.settings(wanted);
    const plansIn: Wanted = { ...wanted, policy: whilePlanning(wanted.policy) };
    const plansOnly = req.plan?.approved === false && this.settings(plansIn).config.join() !== config.join();
    const backend = `codex:${profile.connection.id}`;
    const sessionInput = this.sessionInput(req, backend, cwd);
    const picked = pickSession({ ...sessionInput, claims: this.claims });
    const last = req.messages.findLast((m) => m.engineMeta?.engine === 'codex');
    const refused = isRefusedThread(last?.error) || this.refused.has(last?.engineMeta?.sessionId ?? '');
    const life = replyLife(signal);
    // One sent while Codex summarises would have nowhere to land, or land in the fresh chat's summary.
    const notes = compacting || handover ? null : new ReplyNotes(req, this.deps.waits?.resultsMs ?? WAITS.resultsMs);
    if (notes) this.notes.set(messageId, notes);
    let threadId: string | null = null;
    /** A new thread, held while a reply is between two processes. */
    let held: string | null = null;
    try {
      if (compacting && (refused || !(picked.mode === 'continue' && picked.catchUp === undefined))) throw new Refused(!last ? NOTHING_TO_COMPACT : refused || picked.mode === 'fresh' ? STARTS_ANEW : NOT_UP_TO_DATE);
      // As for Claude Code: a new thread would see only a clipped history, and one that has yet to hear of another AI's work
      // knows nothing of that, so the summary would lack the rest.
      if (handover && (refused || picked.mode === 'fresh')) throw new Refused(NOTHING_TO_HAND_OVER);
      if (handover && picked.mode === 'continue' && picked.catchUp !== undefined) throw new Refused(NOT_UP_TO_DATE);
      const compactNotice = compactFocus(req) ? 'Codex decides itself what a summary keeps, so the words after /compact were not used.' : null;
      const { images, notices } = await attachmentsOf(req);
      if (compactNotice !== null) notices.push(compactNotice);
      const instructions = instructionsFor(profile.systemPrompt, { shell, patches: shell && profile.toolPolicy.fs === 'readwrite', tools: req.tools });
      const model = profile.modelId;

      const taken = await this.take(plansOnly ? plansIn : wanted);
      const { live } = taken;
      words.redact = live.redact;
      let first: { reply: CodexReply; input: ReplyInput; effort: string | null } | undefined;
      yield* this.using(taken, chatId, async () => {
        const thread = { live, cwd, model, instructions };
        let plan: SessionPlan = refused ? { mode: 'fresh' } : picked;
        if (refused) notices.unshift("OpenAI didn't accept the earlier Codex thread, so OtherBench started a new one with this chat's history.");
        // Another branch may have used it since it was picked.
        if (plan.mode === 'continue' && plan.catchUp !== undefined && returnTo(sessionInput)?.sessionId !== plan.sessionId) plan = { mode: 'fresh' };
        if (plan.mode === 'continue') {
          const told = req.messages.findLast((m) => m.engineMeta?.engine === 'codex' && m.engineMeta.sessionId === (picked as { sessionId: string }).sessionId)?.engineMeta?.instructions;
          if (!(await this.leaveOthers(live, plan.sessionId)) || !(await resumeThread(thread, plan.sessionId, told, this.waits, signal))) {
            if (compacting) throw new Refused(STARTS_ANEW);
            if (handover) throw new Refused(NOTHING_TO_HAND_OVER);
            // Nothing is lost by it after another engine's reply: the new thread is given the whole history.
            if (plan.catchUp === undefined) notices.unshift("The earlier Codex thread couldn't be used, so OtherBench started a new one with this chat's history.");
            plan = { mode: 'fresh' };
          }
        }
        const id = plan.mode === 'continue' ? plan.sessionId : await answered(startThread(thread), this.answerMs, signal);
        threadId = id;
        const effort = effortFor((await untilAborted(live.models(), signal)).find((one) => one.model === model), req.effort);

        // Before the message is sent: a crash after it must not leave a thread holding a reply its list doesn't name.
        const told = { told: req.messages.slice(0, -1), toldChanged: req.failedRepliesChanged };
        if (plan.mode === 'fresh') this.record.began(id, { chatId, messageId, ...told });
        else this.record.continued(id, { chatId, messageId, ...(plan.catchUp !== undefined ? told : {}) });
        const meta: EngineMeta = { engine: 'codex', sessionId: id, backend, cwd, instructions: instructions.hash };
        if (plansOnly && plan.mode === 'fresh' && this.claims.tryClaim(id)) held = id;
        const replyInput: ReplyInput = { req, live, life, ...(notes ? { notes } : {}), plansOnly, meta, fresh: plan.mode === 'fresh', deps: this.deps, secretFolders: this.secretFolders(wanted), onRefusedThread: () => {
          this.refused.add(id);
          this.record.unsafe(id);
        } };
        const reply = new CodexReply(replyInput);
        first = { reply, input: replyInput, effort };
        reply.events.push(...notices.map((text): EngineEvent => ({ type: 'notice', text })));
        const input = handover ? [asText(HANDOVER_PROMPT)] : userInput(req, plan, images);
        return { reply, begin: compacting ? () => this.compact(live, id) : () => this.send(live, id, model, effort, input) };
      }, signal);
      if (first?.reply.goesOn) yield* this.carryOut(first.reply, first.input, wanted, { cwd, model, instructions }, first.effort, words);
    } finally {
      life.end();
      if (notes) this.endNotes(notes, req, threadId);
      if (held !== null) this.claims.release(held);
      if (picked.mode === 'continue') this.claims.release(picked.sessionId);
    }
  }

  /** Gives back what Codex took and never read. It may be in the thread all the same, so the chat then goes on in a new one. */
  private endNotes(notes: ReplyNotes, { chatId, messageId }: EngineRequest, threadId: string | null): void {
    this.notes.delete(messageId);
    const noteIds = notes.end();
    if (noteIds.length > 0) this.background({ type: 'notes-dropped', chatId, noteIds });
    if (threadId === null) return;
    const record = async (): Promise<void> => {
      // Held as a reply is, so that the thread's last one is none of the chat's (`pickSession`).
      for (const id of await notes.leftOver()) this.record.continued(threadId, { chatId, messageId: id });
    };
    this.clearUp(chatId, record());
  }

  onBackground(handler: (event: EngineBackgroundEvent) => void): void {
    this.background = handler;
  }

  async sendToReply(messageId: string, note: Note): Promise<boolean> {
    return (await this.notes.get(messageId)?.send(note)) ?? false;
  }

  async withdrawNote(noteId: string): Promise<boolean> {
    return [...this.notes.values()].some((notes) => notes.withdraw(noteId));
  }

  knowsNote(noteId: string): boolean {
    return [...this.notes.values()].some((notes) => notes.knows(noteId));
  }

  /** The rest of a reply whose plan was approved: the same thread, in a process with the profile's own limits. */
  private async *carryOut(first: CodexReply, input: ReplyInput, wanted: Wanted, thread: Omit<ThreadInput, 'live'>, effort: string | null, words: Words): AsyncGenerator<EngineEvent> {
    const { chatId, connectionId, signal } = wanted;
    const { threadId } = first;
    const attempt = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (err) {
        throw new NotCarriedOut(err);
      }
    };
    const taken = await attempt(async () => {
      await this.cleared(chatId, signal);
      await this.usable(connectionId, signal);
      return this.take(wanted);
    });
    const { live } = taken;
    words.redact = live.redact;
    const open = async () => {
      const told = first.forgot ? undefined : thread.instructions.hash;
      if (!(await this.leaveOthers(live, threadId)) || !(await resumeThread({ ...thread, live }, threadId, told, this.waits, signal))) throw new Error('its Codex thread could not be opened again.');
      const reply = new CodexReply({ ...input, live, plansOnly: false, after: first });
      return { reply, begin: () => this.send(live, threadId, thread.model, effort, [asText(CARRY_OUT)]) };
    };
    yield* this.using(taken, chatId, () => attempt(open), signal);
  }

  /** A title or a summary: no tools, no folder, nobody to ask, and Codex keeps nothing of it. */
  private async *sideCall(req: EngineRequest, words: Words): AsyncGenerator<EngineEvent> {
    const { signal, profile } = req;
    await this.usable(profile.connection.id, signal);
    const taken = await this.take(this.utility(profile.connection.id, signal));
    const { live, cwd } = taken;
    words.redact = live.redact;
    const events = this.using(taken, UTILITY, async () => {
      const model = profile.modelId;
      const threadId = await answered(startThread({ live, cwd, model, instructions: { text: 'Reply with only the requested text.', hash: '' } }, true), this.answerMs, signal);
      const effort = effortFor((await untilAborted(live.models(), signal)).find((one) => one.model === model), 'low');
      const meta: EngineMeta = { engine: 'codex', sessionId: threadId, backend: `codex:${profile.connection.id}`, cwd };
      const { setupWatch: _, ...deps } = this.deps;
      const reply = new CodexReply({ life: replyLife(signal), req: { ...req, unattended: true, autoMode: false, tools: [], workspaceRoot: null, folders: [], profile: { ...profile, toolPolicy: UTILITY_POLICY } }, live, meta, fresh: true, deps, secretFolders: this.deps.secretFolders, chatId: UTILITY });
      const input = userInput({ ...req, messages: req.messages.slice(-1) }, { mode: 'fresh' }, []);
      return { reply, begin: () => this.send(live, threadId, model, effort, input) };
    }, signal);
    for await (const event of events) if (event.type === 'text-delta' || event.type === 'finish' || event.type === 'error') yield event;
  }

  /**
   * One reply on a process that was taken for it, which goes back once nothing of the reply runs any more. Stopped or
   * failed before the reply began, the process is ended: Codex may still be busy with what it was asked.
   */
  private async *using({ process, live }: Taken, chatId: string, open: () => Promise<{ reply: CodexReply; begin: () => Promise<string | null> }>, signal: AbortSignal): AsyncGenerator<EngineEvent> {
    let over: Promise<void> | null = null;
    try {
      const { reply, begin } = await open();
      signal.throwIfAborted();
      const onStop = (): void => reply.stop();
      signal.addEventListener('abort', onStop, { once: true });
      over = reply.over;
      try {
        reply.begin(begin);
        yield* reply.events;
      } finally {
        signal.removeEventListener('abort', onStop);
        // Whoever read it may simply have gone.
        reply.stop();
      }
    } finally {
      this.clearUp(chatId, (over ?? live.server.close()).then(() => this.pool.release(process)));
    }
  }

  private async cleared(chatId: string, signal: AbortSignal): Promise<void> {
    await untilAborted(Promise.all([...(this.clearing.get(chatId) ?? [])]), signal);
  }

  private clearUp(chatId: string, work: Promise<void>): void {
    const all = this.clearing.get(chatId) ?? new Set();
    this.clearing.set(chatId, all.add(work));
    void work.finally(() => {
      all.delete(work);
      if (all.size === 0 && this.clearing.get(chatId) === all) this.clearing.delete(chatId);
    });
  }

  private async send(live: LiveCodex, threadId: string, model: string, effort: string | null, input: UserInput[]): Promise<string> {
    // Not with the reply's signal: Stop ends the turn by its id, so it waits for that.
    const { turn } = await answered(live.server.request('turn/start', { threadId, input, model, summary: 'auto', ...(effort === null ? {} : { effort }) }), this.answerMs);
    return turn.id;
  }

  /** Codex tells of the turn it does it in, but doesn't answer with it. */
  private async compact(live: LiveCodex, threadId: string): Promise<null> {
    await answered(live.server.request('thread/compact/start', { threadId }), this.answerMs);
    return null;
  }

  /**
   * Ends any other process that has the thread: two would write in one file. False when that one is a reply's, one that
   * has yet to begin included, so the thread can't be had.
   */
  private async leaveOthers(live: LiveCodex, threadId: string): Promise<boolean> {
    const others = [...this.lives].filter((other) => other !== live && other.server.alive && other.loaded.has(threadId));
    if (others.some((other) => !this.pool.isIdle(other.server))) return false;
    await Promise.all(others.map((other) => other.server.close()));
    return true;
  }

  /** Throws unless Codex is installed and signed in to. The install first: without it a sign-in is no use. */
  private async usable(connectionId: string, signal: AbortSignal): Promise<void> {
    await untilAborted(this.deps.exe(), signal);
    await this.signedIn(connectionId, signal);
  }

  private async signedIn(connectionId: string, signal: AbortSignal): Promise<void> {
    try {
      await untilAborted(this.deps.tokens.current(connectionId), signal);
    } catch (err) {
      if (signal.aborted || (err instanceof Error && err.name === 'CodexSignedOut')) throw err;
      throw new SignInUnavailable(`Codex's sign-in could not be renewed. Try again in a moment. ${err instanceof Error ? err.message : ''}`.trim());
    }
  }

  private sessionInput(req: EngineRequest, backend: string, cwd: string): SessionInput {
    const { sessions } = this.deps;
    return {
      engine: 'codex',
      history: req.messages,
      backend,
      cwd,
      ...(req.latestMessageForSession ? { latestMessageForSession: req.latestMessageForSession } : {}),
      ...(req.unfinishedHandovers ? { unfinishedHandovers: req.unfinishedHandovers() } : {}),
      ...(sessions && req.branchIds ? { returning: { chatId: req.chatId, sessions, branchIds: req.branchIds, ...(req.engineOf ? { engineOf: req.engineOf } : {}) } } : {}),
    };
  }

  /** A process for these limits, live or new. */
  private async take(wanted: Wanted): Promise<Taken> {
    const { connectionId, chatId, lane, signal } = wanted;
    const { deps } = this;
    const [exe, hooks] = await untilAborted(Promise.all([deps.exe(), this.hookServer()]), signal);
    const { cwd, config } = this.settings(wanted);
    const { tools } = wanted;
    const env = deps.env?.() ?? {};
    const account = deps.account(connectionId);
    // Only a hash comes of it: a proxy's address can hold a password.
    const key = startKey({ folder: cwd, permissions: JSON.stringify([exe, config]), tools: [toolsSignature(tools)], connectionId: JSON.stringify([connectionId, account, Object.entries(env).sort()]) });
    let started: LiveCodex | undefined;
    const process = await this.pool.take({
      chatId,
      lane,
      connectionId,
      key,
      signal,
      start: async (startSignal) => {
        started = await LiveCodex.start({
          hooks,
          exe,
          home: deps.home(connectionId),
          env,
          version: deps.version,
          connectionId,
          chatId,
          limits: this.limits(wanted),
          tools,
          signal: startSignal,
          answerMs: this.answerMs,
          ...(deps.startServer ? { startServer: deps.startServer } : {}),
          onStray: (violation) => {
            console.error(`[engine-codex] Codex ${violation.why}; closed it.`);
            const { last } = started ?? {};
            if (last) auditViolation(deps.audit, last, violation);
          },
          onRateLimits: (limits) => {
            // A reply can outlast its account: another one may be signed in to by now.
            if (deps.account(connectionId) !== account) return;
            const known = this.usage.get(connectionId);
            const usage = mergeRateLimits(known?.account === account ? known.usage : null, limits, Date.now());
            if (usage) this.usage.set(connectionId, { account, usage });
          },
        });
        const live = started;
        this.lives.add(live);
        void live.server.exited.then(() => this.lives.delete(live));
        return live.server;
      },
    });
    const live = started ?? [...this.lives].find((one) => one.server === process.server);
    if (!live) throw new Error('Codex stopped before the reply began.');
    return { process, live, cwd };
  }

  private limits({ policy, workspaceRoot, folders, closedFolders, chatId, connectionId }: Wanted) {
    return { policy, workspaceRoot, folders, closedFolders, scratch: this.deps.scratchFolder(chatId), secretFolders: this.secretFolders({ connectionId }), web: policy.agentWeb !== false && this.deps.usesKey?.(connectionId) === true };
  }

  private secretFolders({ connectionId }: Pick<Wanted, 'connectionId'>): string[] {
    return [...this.deps.secretFolders, this.deps.home(connectionId)];
  }

  /** How a process for these limits is started, as far as that is the same for each. Throws when Codex can't be held to them. */
  private settings(wanted: Wanted) {
    const helper = (mode: string) => ({ command: process.execPath, args: [this.deps.hookProgram, mode] });
    return startConfig({ ...this.limits(wanted), hook: helper('hook'), token: helper('token'), toolsUrl: 'http://127.0.0.1/mcp' });
  }

  private hookServer(): Promise<HookServer> {
    if (this.disposed) return Promise.reject(new Error('OtherBench is shutting down.'));
    return (this.hooks ??= HookServer.start({ program: this.deps.hookProgram, tokens: this.deps.tokens }).catch((err: unknown) => {
      this.hooks = null;
      throw err;
    }));
  }

  private get waits(): Waits {
    return { ...WAITS, ...this.deps.waits };
  }

  private get answerMs(): number {
    return this.waits.answerMs;
  }

  private utility(connectionId: string, signal: AbortSignal): Wanted {
    return { connectionId, chatId: UTILITY, lane: `${UTILITY} ${connectionId}`, policy: UTILITY_POLICY, workspaceRoot: null, folders: [], closedFolders: [], tools: [], signal };
  }

  private words(): Words {
    return { redact: redactor(secretValues(this.deps.env?.() ?? {})) };
  }

  /** What Codex last told in a reply. No process is started to ask, and on a ChatGPT-plan sign-in it never tells. */
  async planUsage(conn: Connection): Promise<PlanUsage | null> {
    const known = this.usage.get(conn.id);
    return known?.account === this.deps.account(conn.id) ? stillOpen(known.usage, Date.now()) : null;
  }

  async listModels(conn: Connection, _apiKey: string | null): Promise<DiscoveredModel[]> {
    const words = this.words();
    try {
      return await this.modelsFor(conn, words);
    } catch (err) {
      // Shown as it is, so it is cleaned here; its name says what kind it was.
      if (err instanceof Error) err.message = words.redact(err.message);
      throw err;
    }
  }

  private async modelsFor(conn: Connection, words: Words): Promise<DiscoveredModel[]> {
    const signal = AbortSignal.timeout(PROBE_MS);
    await this.usable(conn.id, signal);
    const { process, live } = await this.take(this.utility(conn.id, signal));
    words.redact = live.redact;
    try {
      return (await untilAborted(modelsOf(live.server), signal)).map(discovered);
    } catch (err) {
      await live.server.close();
      throw err;
    } finally {
      this.pool.release(process);
    }
  }

  async testConnection(conn: Connection, apiKey: string | null): Promise<ConnectionTestResult> {
    const start = Date.now();
    try {
      const models = await this.listModels(conn, apiKey);
      return { ok: models.length > 0, message: models.length > 0 ? `Connected; ${models.length} model(s) available.` : 'Codex gave no models for this sign-in.', latencyMs: Date.now() - start };
    } catch (err) {
      return { ok: false, message: classifyThrown(err, this.words().redact).message, latencyMs: Date.now() - start };
    }
  }

  /** How many Codex processes are up, and how many of them wait for a message (the server's memory log). */
  counts(): { processes: number; idle: number } {
    const up = [...this.lives].filter((live) => live.server.alive);
    return { processes: up.length, idle: up.filter((live) => live.reply === null).length };
  }

  closeChats(gone: (chatId: string) => boolean): void {
    void this.pool.closeChats((chatId) => chatId !== UTILITY && gone(chatId));
  }

  /** Ends every process. Whatever is answering says that Codex was closed. */
  dispose(): void {
    this.disposed = true;
    const { hooks } = this;
    void this.pool.dispose().then(async () => (await hooks)?.close()).catch((err: unknown) => console.error('[engine-codex] could not shut down cleanly:', this.words().redact(err instanceof Error ? err.message : String(err))));
  }
}
