import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { CodexStartTimeout, startAppServer, type AppServer } from './app-server.js';
import { callIn, type Violation } from './call-watch.js';
import type { HookProcess, HookServer } from './hook-server.js';
import { modelsOf } from './models.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { Model } from './protocol/v2/Model.js';
import type { RateLimitSnapshot } from './protocol/v2/RateLimitSnapshot.js';
import type { CodexReply } from './reply.js';
import { redactor, secretValues, type Redact } from './stderr-tail.js';
import { checkSandbox, startConfig, TOOLS_TOKEN_ENV, type StartConfigInput } from './start-config.js';
import { startToolsServer, type ToolsServer } from './tools-server.js';
import { untilAborted } from './within.js';

export interface StartLive {
  hooks: HookServer;
  exe: string;
  home: string;
  env: Record<string, string>;
  version: string;
  connectionId: string;
  /** What its replies' contexts name as their chat. */
  chatId: string;
  limits: Omit<StartConfigInput, 'token' | 'hook' | 'toolsUrl'>;
  tools: readonly ToolSpec[];
  signal: AbortSignal;
  /** How long it has to say whether its sandbox works. */
  answerMs: number;
  startServer?: typeof startAppServer;
  /** Something ran while no reply did. */
  onStray(violation: Violation): void;
  /** Codex told how much of the plan is used. */
  onRateLimits(limits: RateLimitSnapshot): void;
}

/** A reply only needs them to choose an effort. */
const MODELS_MS = 10_000;

/** What Codex answers, or a failure once `signal` ends or `ms` is up. Its process is then no use any more, and is the caller's to close. */
export async function answered<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new CodexStartTimeout(ms)), ms);
  try {
    return await untilAborted(work, signal ? AbortSignal.any([signal, late.signal]) : late.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** A running Codex with OtherBench's hook and tools, and what is known of it from one reply to the next. */
export class LiveCodex {
  /** The threads it has loaded. A process that is used again doesn't have to have the one a reply needs. */
  readonly loaded = new Set<string>();
  /** The calls that were held against their checks and passed, by tool and id: one may end after its reply. */
  readonly passed = new Set<string>();
  /** The reply it is working on. */
  reply: CodexReply | null = null;
  /** The last reply it worked on. */
  last: { chatId: string; messageId: string } | null = null;
  private listed: Promise<Model[]> | null = null;

  private constructor(
    readonly server: AppServer,
    readonly hook: HookProcess,
    readonly tools: ToolsServer,
    /** For everything Codex says that a person or the log gets to see. */
    readonly redact: Redact,
    private readonly onStray: StartLive['onStray'],
    private readonly onRateLimits: StartLive['onRateLimits']
  ) {
    // Before anything is asked of Codex: a request nobody answers is declined, but one it makes must find this.
    server.onRequest(async (request) => this.reply?.onRequest(request));
    server.onNotification((n) => this.onNotification(n));
  }

  static async start(input: StartLive): Promise<LiveCodex> {
    const { limits, connectionId, chatId, home } = input;
    const hook = await input.hooks.register({ home, connectionId, chatId });
    let tools: ToolsServer | undefined;
    let server: AppServer | undefined;
    try {
      let live: LiveCodex | undefined;
      tools = await startToolsServer(input.tools, () => live?.reply?.tools ?? null);
      const { cwd, config } = startConfig({ ...limits, hook: hook.hook, token: hook.token, toolsUrl: tools.url });
      const env = { ...input.env, ...hook.env, [TOOLS_TOKEN_ENV]: tools.token };
      const redact = redactor([...secretValues(env), hook.secret]);
      server = await (input.startServer ?? startAppServer)({ exe: input.exe, home, cwd, config, env, version: input.version, signal: input.signal });
      live = new LiveCodex(server, hook, tools, redact, input.onStray, input.onRateLimits);
      await answered(checkSandbox(server), input.answerMs, input.signal);
      const { close } = tools;
      const started = live;
      void server.exited
        .then((exit) => {
          // Here and not in each reply, which this would keep for as long as the process lives.
          started.reply?.onExit(exit);
          return Promise.all([hook.close(), close()]);
        })
        .catch((err: unknown) => console.error('[engine-codex] could not clear up after Codex:', redact(err instanceof Error ? err.message : String(err))));
      return live;
    } catch (err) {
      await Promise.all([server?.close(), tools?.close(), hook.close()]);
      throw err;
    }
  }

  /** The models it can use, asked once; none when it can't say, or not soon. */
  models(): Promise<Model[]> {
    return (this.listed ??= untilAborted(modelsOf(this.server), AbortSignal.timeout(MODELS_MS)).catch(() => {
      this.listed = null;
      return [];
    }));
  }

  private onNotification(n: ServerNotification): void {
    const { threadId } = n.params as { threadId?: string | null };
    if (n.method === 'account/rateLimits/updated') return this.onRateLimits(n.params.rateLimits);
    if (n.method === 'thread/closed') this.loaded.delete(n.params.threadId);
    if (this.reply && threadId === this.reply.threadId) return this.reply.onNotification(n);
    const stray = this.strayCall(n);
    if (!stray) return;
    if (this.reply) return this.reply.refuse(stray);
    void this.server.close();
    this.onStray(stray);
  }

  /** A call in no reply's thread. */
  private strayCall(n: ServerNotification): Violation | null {
    if (n.method === 'item/commandExecution/terminalInteraction' && n.params.stdin !== '') return { kind: 'item', id: n.params.itemId, toolName: 'Bash', args: {}, why: 'typed into a program when no reply was running' };
    if (n.method !== 'item/started' && n.method !== 'item/completed') return null;
    const { item } = n.params;
    const call = callIn(item);
    return call === null || this.passed.has(`${call.tool} ${item.id}`) ? null : { kind: 'item', id: item.id, toolName: call.tool, args: call.args, why: `ran something outside the reply (${call.tool})` };
  }
}
