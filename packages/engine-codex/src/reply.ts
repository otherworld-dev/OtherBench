import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OUTSIDE_SANDBOX_TOOL } from '@otherbench/core/domain/agent-tools.js';
import { compactFocus } from '@otherbench/core/domain/new-message.js';
import { HANDOVER_NO_TOOLS } from '@otherbench/core/domain/handover.js';
import { UNATTENDED_QUESTION } from '@otherbench/core/domain/thread-tools.js';
import { toolContextFor } from '@otherbench/core/domain/tool-context.js';
import type { EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolContext, ToolProvider } from '@otherbench/core/ports/tool-provider.js';
import type { EngineMeta, SerializedError } from '@otherbench/core/types/messages.js';
import { redact } from '@otherbench/tools/provider/audit.js';
import { CodexExitError, CodexStartTimeout, type AppServerExit } from './app-server.js';
import { CallWatch, callIn, Checks, type Violation } from './call-watch.js';
import { WAITS, type CodexEngineDeps, type Waits } from './deps.js';
import { classifyThrown, classifyTurnError, isRefusedThread } from './errors.js';
import { EventQueue } from './event-queue.js';
import { CodexEventMapper, type AskedCall } from './events.js';
import { decideEscalation, type RunningReply } from './hook-gate.js';
import type { LiveCodex } from './live-codex.js';
import type { ReplyNotes } from './notes.js';
import { notCarriedOut, planAnswer } from './plan-switch.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { ServerRequest } from './protocol/ServerRequest.js';
import type { CommandExecutionRequestApprovalParams } from './protocol/v2/CommandExecutionRequestApprovalParams.js';
import type { ToolRequestUserInputResponse } from './protocol/v2/ToolRequestUserInputResponse.js';
import type { Turn } from './protocol/v2/Turn.js';
import type { ToolsReply } from './tools-server.js';
import { deferred, within } from './within.js';

/** A tool of OtherBench's can be called a moment before Codex has told of the call. */
const PAIR_WITHIN_MS = 2_000;

/**
 * Codex's own tools for a message or a question on the side, and for its checklist. They only make text, so they pass
 * the hook like OtherBench's own: refused, what the model said with one would be lost.
 */
const MESSAGE_TOOLS = ['send_message_to_user_async', 'request_user_input_async', 'request_user_input', 'update_plan'];

const SETUP_WATCHED = ['PowerShell', 'Bash'];

export interface ReplyInput {
  req: EngineRequest;
  live: LiveCodex;
  meta: EngineMeta;
  /** The thread began with this reply. */
  fresh: boolean;
  /** OpenAI doesn't take the thread any more. */
  onRefusedThread?: () => void;
  secretFolders: readonly string[];
  deps: Pick<CodexEngineDeps, 'approvals' | 'audit' | 'chatSettings' | 'setupWatch' | 'waits'>;
  /** The chat the process is registered for, when that isn't the request's. */
  chatId?: string;
  life: ReplyLife;
  /** What is sent to it while it runs. Without it, it takes nothing. */
  notes?: ReplyNotes;
  /** It plans in this process, which can write nothing: once its plan is approved it goes on in another. */
  plansOnly?: boolean;
  /** The reply's turn before this one, in the process it planned in. */
  after?: CodexReply;
}

/** How long a reply lasts, whichever processes it runs in. */
export interface ReplyLife {
  /** One object for the whole reply: its images are counted by it, and its browser page is kept by it. */
  signal: AbortSignal;
  end(): void;
}

export function replyLife(stop: AbortSignal): ReplyLife {
  const end = new AbortController();
  return { signal: AbortSignal.any([stop, end.signal]), end: () => end.abort() };
}

/** The row that says a reply was stopped for something nobody had allowed. Never throws. */
export function auditViolation(audit: CodexEngineDeps['audit'], at: { chatId: string; messageId: string }, { toolName, args, why }: Violation): void {
  auditDenial(audit, at, toolName === 'Bash' && process.platform === 'win32' ? 'PowerShell' : toolName, args, `Codex ${why}`, 'deny:unchecked');
}

function auditDenial(audit: CodexEngineDeps['audit'], { chatId, messageId }: { chatId: string; messageId: string }, toolName: string, args: unknown, resultSummary: string, grantedBy: string): void {
  try {
    audit.create({ id: randomUUID(), chatId, messageId, toolName, argsRedacted: redact(args), resultSummary, durationMs: 0, grantedBy });
  } catch (err) {
    console.error('[engine-codex] could not write an audit row:', err instanceof Error ? err.message : err);
  }
}

/**
 * One reply on one thread: what Codex asks and says of it, held against what was allowed, until it has ended and
 * nothing of it runs any more. However it ends, its signal is aborted. One whose plan was approved can take two of
 * these, one after the other: the first then ends with `goesOn`, and leaves the signal and the last word to the second.
 */
export class CodexReply {
  readonly threadId: string;
  readonly events = new EventQueue<EngineEvent>();
  /** For OtherBench's own tools. */
  readonly tools: ToolsReply;
  /** Settles once nothing of it runs any more: its process may then be used again, if it is alive. */
  readonly over: Promise<void>;
  private readonly running: RunningReply;
  private readonly checks = new Checks();
  private readonly watch = new CallWatch(this.checks);
  private readonly mapper: CodexEventMapper;
  private readonly waits: Waits;
  private readonly asked = new Map<string, AskedCall>();
  private readonly refusals = new Map<string, string>();
  private readonly results = new Map<string, unknown>();
  /** The commands the setup watch waits for. */
  private readonly shells = new Map<string, ToolContext>();
  private readonly toolCalls: { id: string; name: string; args: unknown; taken: boolean }[] = [];
  private readonly turnId = deferred<string>();
  /** The first turn Codex tells of. */
  private readonly turnBegan = deferred<string>();
  private readonly turnOver = deferred<void>();
  private readonly settled = deferred<void>();
  /** Wakes whoever waits for a call to begin or end. */
  private onCall = new Set<() => void>();
  /** `ending`: Codex is done and is being cleared up after. `stopping`: nobody reads the events any more. */
  private state: 'running' | 'ending' | 'stopping' = 'running';
  private failure: SerializedError | null = null;
  /** Codex summarised the thread, so it may lack the instructions it was given. */
  forgot = false;
  /** Its plan was approved, and its turn here is over: the reply goes on in another process. */
  goesOn = false;
  /** Ends with the approval of the plan it made in this process. */
  private readonly planOver = new AbortController();
  /** OtherBench ended the turn it planned in. */
  private cutShort = false;
  private planTimer: NodeJS.Timeout | undefined;
  /** Codex ended by itself, so nobody ended its commands. */
  private leftRunning: true | undefined;
  /** Codex has the message, so the thread may be named as this reply's. */
  private taken = false;

  constructor(private readonly input: ReplyInput) {
    const { req, live, meta, deps, chatId = req.chatId } = input;
    this.threadId = meta.sessionId;
    this.over = this.settled.promise;
    this.waits = { ...WAITS, ...deps.waits };
    this.turnId.promise.then(
      (turnId) => {
        this.taken = true;
        this.nameThread();
        if (this.state === 'running') input.notes?.into((noteId, given) => live.server.request('turn/steer', { threadId: this.threadId, expectedTurnId: turnId, clientUserMessageId: noteId, input: given }));
      },
      () => {}
    );
    const { signal } = input.life;
    // The chat's switch as it is when a call is decided. A run nobody watches goes by its own, never the chat's.
    const codexAuto = (): boolean => (req.unattended === true ? undefined : deps.chatSettings?.(req.chatId)?.autoMode) ?? req.autoMode === true;
    // Read anew each time: loading a skill adds its folder.
    const context = (): ToolContext => ({ ...toolContextFor(req, signal), chatId, closedFolders: input.secretFolders, codexAuto });
    this.tools = {
      tools: req.handover === true ? [] : req.tools,
      get ctx() {
        return context();
      },
      pair: (name, args, given) => this.pair(name, args, given),
      keep: (id, result) => void this.results.set(id, result),
      answer: (tool, result) => (this.planApproved() ? planAnswer(tool, result) : result),
    };
    this.running = {
      turnId: this.turnId.promise,
      approvals: { requestApproval: (...call) => this.approve(...call) },
      policy: req.profile.toolPolicy,
      get ctx() {
        return context();
      },
      // A summary has no use for a checklist, and would come with its card.
      ownTools: new Set([...live.tools.toolNames, ...MESSAGE_TOOLS.filter((name) => req.handover !== true || name !== 'update_plan')]),
      secretFolders: input.secretFolders,
      checks: this.checks,
      held: () => this.isHeld(),
      planOver: this.planOver.signal,
      ...(req.handover === true ? { noTools: HANDOVER_NO_TOOLS } : {}),
    };
    this.mapper = new CodexEventMapper(this.threadId, {
      redact: live.redact,
      toolName: (full) => live.tools.toolName(full),
      asked: (id) => this.asked.get(id),
      checked: (id) => this.checks.get(id),
      result: (id) => this.results.get(id),
      refusal: (id) => this.refusals.get(id),
    });
    if (input.after) this.mapper.follow(input.after.mapper);
  }

  private isHeld(): boolean {
    return this.input.plansOnly === true && this.input.req.plan?.approved === true;
  }

  /** Whether the reply is to go on in another process. If so, Codex gets a while to end this turn by itself. */
  private planApproved(): boolean {
    const held = this.isHeld();
    if (held) {
      this.planOver.abort();
      // The turn that carries the plan out takes them.
      this.input.notes?.into(null);
    }
    if (held && this.state === 'running') this.planTimer ??= setTimeout(() => void this.cutTurnShort(), this.waits.planMs);
    return held;
  }

  private async cutTurnShort(): Promise<void> {
    if (this.state !== 'running') return;
    this.cutShort = true;
    if (!(await within(this.endTurn(), this.waits.cleanMs))) await this.input.live.server.close();
  }

  /** Starts it with `start`, which gives the turn's id, or null when Codex only tells of that. Its events are on `events`. */
  begin(start: () => Promise<string | null>): void {
    const { live } = this.input;
    live.reply = this;
    live.last = { chatId: this.input.req.chatId, messageId: this.input.req.messageId };
    live.hook.reply = this.running;
    start().then(
      (id) => {
        if (id !== null) this.turnId.resolve(id);
        else void this.turnBegan.promise.then((began) => this.turnId.resolve(began));
      },
      (err: unknown) => {
        this.noTurn(err);
        // It may have begun the turn all the same.
        if (err instanceof CodexStartTimeout) void live.server.close();
      }
    );
  }

  /** The process has ended. */
  onExit(exit: AppServerExit): void {
    this.leftRunning = exit.leftRunning;
    this.noTurn(new CodexExitError(`Codex stopped${exit.code === null ? '' : ` (code ${exit.code})`}`, exit));
  }

  /** There is no turn to wait for, or not any more. */
  private noTurn(err: unknown): void {
    this.turnId.reject(err);
    this.turnOver.resolve();
    if (this.cutShort) return void this.finish(null);
    const failed = classifyThrown(err, this.input.live.redact);
    // The turn that was to carry out the plan never began.
    void this.finish(this.input.after && !this.taken ? { ...failed, message: notCarriedOut(failed.message) } : failed);
  }

  onNotification(n: ServerNotification): void {
    const violation = this.watch.look(n);
    if (violation) return this.refuse(violation);
    this.events.push(...this.mapper.map(this.watch.byCheck(n)));
    if ((n.method === 'item/started' || n.method === 'item/completed') && n.params.item.type === 'userMessage') this.noteRead(n.params.item.clientId);
    if (this.mapper.compacted && !this.forgot) {
      // What was added to the thread later may be gone with the rest, so the next turn gives it again.
      this.forgot = true;
      this.nameThread();
    }
    switch (n.method) {
      case 'turn/started':
        this.turnBegan.resolve(n.params.turn.id);
        return;
      case 'item/started':
      case 'item/completed': {
        const { item } = n.params;
        const call = callIn(item);
        if (call) this.input.live.passed.add(`${call.tool} ${item.id}`);
        if (n.method === 'item/completed') {
          // Not a patch with the command's id: one inside a command ends before it does. A command that is only a patch never
          // becomes an item (seen with 0.180.0), so that one counts as running until the reply is over.
          if (item.type === 'commandExecution') this.commandEnded(item.id);
        } else if (item.type === 'mcpToolCall') this.toolCalls.push({ id: item.id, name: `mcp__${item.server}__${item.tool}`, args: item.arguments ?? {}, taken: false });
        for (const wake of this.onCall) wake();
        return;
      }
      case 'turn/completed':
        void this.turnEnded(n.params.turn);
        return;
      default:
        return;
    }
  }

  /** Codex begins one of the user's messages. A note's has the note's id. */
  private noteRead(id: string | null): void {
    const notices = id !== null && this.events.open ? this.input.notes?.picked(id) : null;
    if (id !== null && notices) this.events.push({ type: 'note-picked', noteId: id }, ...notices.map((text): EngineEvent => ({ type: 'notice', text })));
  }

  /**
   * Says which thread the reply is in, for the next message to carry it on. Not before Codex has taken the message: the
   * thread would lack it, and the history given with it. A reply that names none has the next one start with all of it.
   */
  private nameThread(): void {
    if (!this.taken) return;
    const { instructions, ...meta } = this.input.meta;
    this.events.push({ type: 'engine-meta', meta: { ...meta, ...(instructions === undefined || this.forgot ? {} : { instructions }) } });
  }

  /** Answers what Codex asks. Undefined declines it. */
  async onRequest(request: ServerRequest): Promise<unknown> {
    switch (request.method) {
      case 'item/commandExecution/requestApproval':
        return { decision: (await this.mayLeaveSandbox(request.params)) ? 'accept' : 'decline' };
      case 'item/tool/requestUserInput': {
        const { questions } = request.params;
        const asked = questions.map((question) => question.question).join(' ');
        if (this.input.req.unattended === true) {
          this.events.push({ type: 'notice', text: `Codex asked: ${asked} Nobody was here to answer, so it was told to use its own judgement.` });
          return { answers: Object.fromEntries(questions.map(({ id }) => [id, { answers: [UNATTENDED_QUESTION] }])) } satisfies ToolRequestUserInputResponse;
        }
        this.events.push({ type: 'notice', text: `Codex asked something OtherBench can't ask for it, so it got no answer: ${asked} You can answer in your next message.` });
        return undefined;
      }
      case 'mcpServer/elicitation/request':
        this.events.push({ type: 'notice', text: "One of Codex's tools asked for something OtherBench can't ask for it, so it got no answer." });
        return undefined;
      default:
        return undefined;
    }
  }

  /** Something ran that nobody had allowed, or a check didn't work: nothing more may run, so its process is ended. */
  refuse(violation: Violation): void {
    // A call that is asked about once the reply is over is refused without a check. Had it run, its item would say so.
    if (this.state !== 'running' && violation.kind === 'hook') return;
    void this.input.live.server.close();
    const { req, deps } = this.input;
    auditViolation(deps.audit, req, violation);
    this.failure ??= { kind: 'unknown', retryable: false, message: `Codex ${violation.why}, so OtherBench stopped it.` };
    void this.finish(this.failure);
  }

  /** The user's Stop. Nothing more is shown; `over` says when nothing runs any more. */
  stop(): void {
    const ending = this.state !== 'running';
    if (!ending) this.state = 'stopping';
    this.letGo();
    for (const event of this.events.drop()) if (event.type === 'note-picked') this.input.notes?.unseen(event.noteId);
    if (!ending) void this.interrupt().then(() => this.settle());
  }

  private async interrupt(): Promise<void> {
    const { server } = this.input.live;
    const ended = async (): Promise<void> => {
      await this.endTurn();
      // The interrupt alone leaves its commands running.
      await server.request('thread/backgroundTerminals/clean', { threadId: this.threadId });
      await this.callsEnded();
    };
    if (!(await within(ended(), this.waits.cleanMs))) await server.close();
  }

  private async endTurn(): Promise<void> {
    const turnId = await this.turnId.promise.catch(() => null);
    if (turnId === null) return;
    // Refused when it has just ended by itself.
    await this.input.live.server.request('turn/interrupt', { threadId: this.threadId, turnId }).catch(() => {});
    await this.turnOver.promise;
  }

  /** Codex is done with it, well or not: clears up, then says how it went. */
  private async finish(error: SerializedError | null): Promise<void> {
    if (this.state !== 'running') return;
    this.state = 'ending';
    this.goesOn = error === null && this.failure === null && this.isHeld();
    this.letGo();
    const { server } = this.input.live;
    if (server.alive) {
      if (!(await within(server.request('thread/backgroundTerminals/clean', { threadId: this.threadId }), this.waits.cleanMs))) await server.close();
      else await within(this.callsEnded(), this.waits.resultsMs);
    }
    // A call that still runs must not run on into the next reply. One that goes on must have seen the last of the process
    // it planned in: until then, anything unchecked that ran there fails it.
    if (this.mapper.open.size > 0 || !server.alive || this.goesOn) await server.close();
    if (this.goesOn && (await server.exited).leftRunning) error = { kind: 'unknown', retryable: false, message: notCarriedOut('something it started while planning may still be running.') };
    this.events.push(...this.mapper.closeOpen('This call was still running when the reply ended, so it was stopped.'));
    const failed = this.failure ?? error;
    if (failed) this.goesOn = false;
    if (failed) this.events.push({ type: 'error', error: failed });
    else if (!this.goesOn) this.events.push({ type: 'finish', usage: this.mapper.usage(), finishReason: 'stop' });
    this.settle();
    this.events.end();
  }

  /** Refuses everything that is still asked, and ends OtherBench's own tools, bar what a reply that goes on still holds. */
  private letGo(): void {
    clearTimeout(this.planTimer);
    this.input.notes?.into(null);
    if (!this.goesOn) this.input.life.end();
    const { hook } = this.input.live;
    if (hook.reply === this.running) hook.reply = null;
  }

  private settle(): void {
    for (const id of [...this.shells.keys()]) this.commandEnded(id, this.leftRunning);
    const { live } = this.input;
    if (live.reply === this) live.reply = null;
    this.settled.resolve();
  }

  private async turnEnded(turn: Turn): Promise<void> {
    if (turn.id !== (await this.turnId.promise.catch(() => null))) return;
    this.turnOver.resolve();
    void this.finish(this.outcome(turn));
  }

  private outcome({ status, error }: Turn): SerializedError | null {
    if (status === 'completed' && compactFocus(this.input.req) !== null && !this.mapper.compacted) return { kind: 'unknown', retryable: false, message: 'Codex finished without compacting.' };
    if (status === 'completed' || (status === 'interrupted' && this.cutShort)) return null;
    if (error) {
      const { req, live, fresh, onRefusedThread } = this.input;
      const failed = classifyTurnError(error, req.profile.modelId, live.redact, fresh);
      if (isRefusedThread(failed)) onRefusedThread?.();
      return failed;
    }
    return { kind: 'unknown', retryable: true, message: status === 'interrupted' ? 'Codex broke this reply off by itself.' : 'Codex failed without an error message.' };
  }

  private async mayLeaveSandbox(params: CommandExecutionRequestApprovalParams): Promise<boolean> {
    const { itemId, threadId, turnId, kind, command, reason } = params;
    const refuse = (why: string): false => {
      this.refusals.set(itemId, why);
      return false;
    };
    const known = threadId === this.threadId && turnId === (await this.turnId.promise.catch(() => null)) && kind === 'command' && !params.networkApprovalContext && !params.additionalPermissions;
    if (this.state !== 'running') return refuse('The turn was stopped.');
    if (!known) return refuse('Codex asked for more than to run this command outside its sandbox, so OtherBench refused it.');
    const answer = await decideEscalation({ itemId, command, reason }, this.running);
    return 'allow' in answer ? true : refuse(answer.deny);
  }

  /** OtherBench's approval, noting what was asked. A command it allows waits until the files that set up AIs have been looked at. */
  private async approve(...[tool, args, policy, ctx, options]: Parameters<ToolProvider['requestApproval']>): ReturnType<ToolProvider['requestApproval']> {
    const { deps } = this.input;
    const id = ctx.toolCallId;
    if (id !== undefined && tool.name !== OUTSIDE_SANDBOX_TOOL) this.asked.set(id, { name: tool.name, args: args as Record<string, unknown> });
    const outcome = await deps.approvals.requestApproval(tool, args, policy, ctx, options);
    if (!('allowed' in outcome) || !outcome.allowed || id === undefined || !deps.setupWatch || !SETUP_WATCHED.includes(tool.name)) return outcome;
    const refusal = await deps.setupWatch.beforeShell(ctx);
    if (refusal !== null) {
      auditDenial(deps.audit, this.input.req, tool.name, args, refusal, 'deny:policy');
      return { allowed: false, reason: refusal };
    }
    this.shells.set(id, ctx);
    // The reply ended meanwhile, and with it whoever would have said that the command did.
    if (this.state !== 'running') this.commandEnded(id);
    return outcome;
  }

  private commandEnded(id: string, leftRunning?: true): void {
    const ctx = this.shells.get(id);
    if (!ctx) return;
    this.shells.delete(id);
    this.input.deps.setupWatch?.afterShell(ctx, leftRunning);
  }

  private async pair(name: string, args: unknown, signal: AbortSignal): Promise<string | undefined> {
    const find = () => this.toolCalls.find((call) => !call.taken && call.name === name && isDeepStrictEqual(call.args, args));
    await this.until(() => find() !== undefined || signal.aborted, PAIR_WITHIN_MS, signal);
    const call = find();
    if (call) call.taken = true;
    return call?.id;
  }

  private callsEnded(): Promise<void> {
    return this.until(() => this.mapper.open.size === 0, this.waits.cleanMs);
  }

  /** Resolves once `done`, looked at each time a call begins or ends, or after `ms`. */
  private async until(done: () => boolean, ms: number, signal?: AbortSignal): Promise<void> {
    if (done()) return;
    let wake = (): void => {};
    const woken = new Promise<void>((resolve) => (wake = () => void (done() && resolve())));
    this.onCall.add(wake);
    signal?.addEventListener('abort', wake, { once: true });
    await within(woken, ms);
    this.onCall.delete(wake);
    signal?.removeEventListener('abort', wake);
  }
}
