import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { terminate } from '@otherbench/tools/shell-tool.js';
import { codexEnv } from './child-env.js';
import { LineReader } from './line-reader.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { ServerRequest } from './protocol/ServerRequest.js';
import { declinedAnswer, isKnownNotification, isKnownRequest, type Requests } from './requests.js';
import { secretValues, StderrTail, withoutTokens } from './stderr-tail.js';

/** How long a new Codex has to answer `initialize`; the trial's took about a second. */
export const START_TIMEOUT_MS = 30_000;
/**
 * The longest message read. An image or a resumed thread's whole history is one line, so this is large; past it the
 * process is ended, since the message can't be skipped safely (it may be a call to approve, or an answer waited for).
 */
export const MAX_LINE_BYTES = 128 * 1024 * 1024;
const STDERR_KEPT = 16_000;
/** How much of its stderr goes into an error's message. */
const STDERR_IN_ERROR = 2_000;
/** How long to read on after it has exited: a program it left running can hold its output open for good. */
const DRAIN_MS = 500;
/** How long close() waits for the kill, and then for the process to be gone. */
const KILL_WAIT_MS = 10_000;
/** How long one that stopped reading its input has to exit by itself before it is ended. */
const DEAF_MS = 1_000;
/** How many notifications are kept for the first listener; a start sends a handful. */
const MAX_HELD = 200;

export interface StartAppServer {
  /** codex.exe, by full path: a bare name would be looked for in the chat's folder first. */
  exe: string;
  /** The folder it starts in. Codex makes this folder writable for its commands. */
  cwd: string;
  /** This connection's CODEX_HOME, by full path; made if it isn't there. */
  home: string;
  /**
   * Codex settings, each `key=value` in TOML, given as `-c key=value`. Any program on the machine can read a
   * process's arguments, so NOTHING SECRET may go here: pass it in `env` and name the variable instead.
   */
  config: string[];
  /** Added to the few variables Codex inherits (child-env.ts). The values of secret-looking names are kept out of errors. */
  env: Record<string, string>;
  /** OtherBench's version, for `clientInfo`. */
  version: string;
  /** Gives up on a start in progress, and kills what was started. It does nothing once started. */
  signal?: AbortSignal;
  /** Defaults to START_TIMEOUT_MS. */
  startTimeoutMs?: number;
}

export interface AppServerExit {
  /** Null when it was killed. */
  code: number | null;
  /** The end of what it wrote to stderr, without anything that looks like a token. */
  stderr: string;
  /** Commands it had started may run on: it ended by itself, or could not be ended. */
  leftRunning?: true;
}

/** One running `codex app-server`. */
export interface AppServer {
  /** Rejects with CodexRequestError when Codex refuses, and with CodexExitError when the process ends first. */
  request<M extends keyof Requests>(method: M, params: Requests[M]['params']): Promise<Requests[M]['result']>;
  /**
   * Calls `cb` for each notification of a known kind, until the returned function is called. One that throws ends
   * the process. What came before the first listener is kept for it.
   */
  onNotification(cb: (n: ServerNotification) => void): () => void;
  /** Sets what answers Codex's own requests. `undefined`, a throw, or no handler at all declines the request, and logs its name. */
  onRequest(cb: (r: ServerRequest) => Promise<unknown>): void;
  /** False from the moment it has exited or is being closed. */
  readonly alive: boolean;
  readonly exited: Promise<AppServerExit>;
  /** Ends the whole process tree. Never rejects. */
  close(): Promise<void>;
}

/** Codex answered a request with an error. */
export class CodexRequestError extends Error {
  /** Codex's details, as sent. Not enumerable, so logging the error doesn't show them: they aren't checked for tokens. */
  readonly data: unknown;

  constructor(
    readonly method: string,
    readonly code: number | null,
    message: string,
    data?: unknown
  ) {
    super(withoutTokens(message));
    this.name = 'CodexRequestError';
    Object.defineProperty(this, 'data', { value: data, enumerable: false });
  }
}

/** The process ended, or was closed, before it answered. */
export class CodexExitError extends Error {
  constructor(
    reason: string,
    readonly exit: AppServerExit
  ) {
    super(exit.stderr ? `${reason}: ${exit.stderr.slice(-STDERR_IN_ERROR)}` : `${reason}.`);
    this.name = 'CodexExitError';
  }
}

/** It started, and then said nothing. */
export class CodexStartTimeout extends Error {
  constructor(ms: number) {
    super(`Codex did not answer within ${ms / 1000} s.`);
  }
}

/** Starts Codex and has it answer `initialize`. A start that fails, takes too long or is called off leaves no process. */
export async function startAppServer(input: StartAppServer): Promise<AppServer> {
  for (const path of [input.exe, input.home, input.cwd]) if (!isAbsolute(path)) throw new Error(`Codex needs a full path, not "${path}".`);
  input.signal?.throwIfAborted();
  // Windows reports a missing start folder as the program not being found.
  const folder = await stat(input.cwd).catch(() => null);
  if (!folder?.isDirectory()) throw new Error(`Codex can't start: the folder ${input.cwd} isn't there.`);
  await mkdir(input.home, { recursive: true });
  input.signal?.throwIfAborted();

  const server = new AppServerProcess(input);
  const timeoutMs = input.startTimeoutMs ?? START_TIMEOUT_MS;
  let giveUp!: (reason: unknown) => void;
  const givenUp = new Promise<never>((_, reject) => (giveUp = reject));
  const timer = setTimeout(() => giveUp(new CodexStartTimeout(timeoutMs)), timeoutMs);
  const onAbort = (): void => giveUp(input.signal?.reason);
  input.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const initialized = server.request('initialize', {
      clientInfo: { name: 'OtherBench', title: 'OtherBench', version: input.version },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    await Promise.race([initialized, givenUp]);
    server.notify('initialized');
    return server;
  } catch (err) {
    await server.close();
    throw err;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
  }
}

interface Waiting {
  method: string;
  resolve(result: unknown): void;
  reject(err: Error): void;
}

/** A message as it came: nothing about it is trusted yet. */
interface Incoming {
  id?: string | number;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: unknown } | null;
}

class AppServerProcess implements AppServer {
  readonly exited: Promise<AppServerExit>;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly secrets: string[];
  private readonly stderr: StderrTail;
  private readonly waiting = new Map<number, Waiting>();
  private readonly listeners = new Set<(n: ServerNotification) => void>();
  /** Notifications kept for the first listener; null once it has them. */
  private held: ServerNotification[] | null = [];
  private handler: ((r: ServerRequest) => Promise<unknown>) | null = null;
  private nextId = 1;
  private running = true;
  private leftRunning = false;
  private closing: Promise<void> | null = null;
  /** Why it ended, when that isn't simply that it exited. */
  private reason: string | null = null;
  private ended: CodexExitError | null = null;
  private deafTimer: NodeJS.Timeout | undefined;
  private settleExited!: (exit: AppServerExit) => void;

  constructor(input: StartAppServer) {
    this.exited = new Promise((resolve) => (this.settleExited = resolve));
    this.secrets = secretValues(input.env);
    this.stderr = new StderrTail(STDERR_KEPT, this.secrets);
    this.child = spawn(input.exe, ['app-server', ...input.config.flatMap((entry) => ['-c', entry])], {
      cwd: input.cwd,
      env: codexEnv(process.env, input.env, input.home),
      shell: false,
      windowsHide: true,
      // POSIX: its own process group, which `terminate` kills whole.
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Before anything else is touched: one refused for want of handles has no streams, only this.
    this.child.on('error', (err) => {
      // Also emitted when a kill fails; only one that never started ends here.
      if (this.child.pid !== undefined) return;
      this.reason = `Codex could not be started (${err.message})`;
      this.finish(null);
    });
    if (!this.hasStreams()) return;
    const lines = new LineReader(
      (line) => this.onLine(line),
      () => this.fail('Codex sent a message too long to read'),
      MAX_LINE_BYTES
    );
    this.child.stdout.on('data', (chunk: Buffer) => lines.push(chunk));
    this.child.stderr.on('data', (chunk: Buffer) => this.stderr.push(chunk));
    // Writing to one that has just exited fails here, and its exit says why. One that runs on can never answer.
    this.child.stdin.on('error', () => {
      this.deafTimer ??= setTimeout(() => {
        if (this.alive) this.fail('Codex stopped reading its input');
      }, DEAF_MS);
    });
    this.child.on('exit', (code) => {
      this.running = false;
      this.leftRunning = this.closing === null;
      // 'close' comes once its output has been read to the end.
      const timer = setTimeout(() => this.finish(code), DRAIN_MS);
      this.child.once('close', () => {
        clearTimeout(timer);
        this.finish(code);
      });
    });
  }

  get alive(): boolean {
    return this.running && this.closing === null;
  }

  request<M extends keyof Requests>(method: M, params: Requests[M]['params']): Promise<Requests[M]['result']> {
    if (this.ended) return Promise.reject(this.ended);
    if (this.closing) return Promise.reject(new CodexExitError(this.reason ?? 'Codex was closed', { code: null, stderr: '' }));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.waiting.set(id, { method, resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: 'initialized'): void {
    this.send({ method });
  }

  onNotification(cb: (n: ServerNotification) => void): () => void {
    this.listeners.add(cb);
    // Once the caller has its way to unsubscribe, and before anything more is read.
    if (this.held) queueMicrotask(() => this.releaseHeld());
    return () => void this.listeners.delete(cb);
  }

  onRequest(cb: (r: ServerRequest) => Promise<unknown>): void {
    this.handler = cb;
  }

  private releaseHeld(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const notification of held) if (!this.closing) this.announce(notification);
  }

  /** Whether it got as far as having its streams, whatever Node's types say. */
  private hasStreams(): boolean {
    return (this.child.stdin as unknown) !== undefined;
  }

  close(): Promise<void> {
    return (this.closing ??= this.end());
  }

  /**
   * Killed outright rather than asked by ending its input: it would exit first, and Windows can't find the commands
   * it leaves behind once their parent is gone.
   */
  private async end(): Promise<void> {
    if (this.running && this.child.pid !== undefined) {
      await within(terminate(this.child, 0), KILL_WAIT_MS);
      if (this.running) this.child.kill('SIGKILL');
    }
    await within(this.exited, KILL_WAIT_MS);
    if (this.running && this.child.pid !== undefined) {
      this.leftRunning = true;
      console.error(`[engine-codex] Codex (process ${this.child.pid}) could not be ended and may still be running.`);
    }
    this.finish(null);
  }

  /** Ends it because it can no longer be followed safely. */
  private fail(reason: string): void {
    this.reason ??= withoutTokens(reason, this.secrets);
    console.error(`[engine-codex] ${this.reason}; closing it.`);
    void this.close();
  }

  private finish(code: number | null): void {
    if (this.ended) return;
    this.running = false;
    clearTimeout(this.deafTimer);
    const exit: AppServerExit = { code, stderr: this.stderr.text(), ...(this.leftRunning ? { leftRunning: true } : {}) };
    this.ended = new CodexExitError(this.reason ?? (this.closing ? 'Codex was closed' : `Codex stopped (code ${code ?? 'unknown'})`), exit);
    if (this.hasStreams()) for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) stream.destroy();
    for (const waiting of this.waiting.values()) waiting.reject(this.ended);
    this.waiting.clear();
    this.settleExited(exit);
  }

  private send(message: object): void {
    if (this.running && this.hasStreams() && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private onLine(line: string): void {
    // Nothing it says while it is being ended may reach a reply or be approved.
    if (this.closing || line.trim() === '') return;
    let message: Incoming | null;
    try {
      message = JSON.parse(line) as Incoming | null;
    } catch {
      console.error('[engine-codex] Codex wrote a line that is not JSON; ignored.');
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    if (typeof message.method === 'string') {
      if (message.id !== undefined) void this.answer(message.id, message.method, message.params);
      else if (isKnownNotification(message.method)) this.announce({ method: message.method, params: message.params } as ServerNotification);
      return;
    }
    const waiting = typeof message.id === 'number' ? this.waiting.get(message.id) : undefined;
    if (!waiting) return;
    this.waiting.delete(message.id as number);
    const { error } = message;
    if (error) waiting.reject(new CodexRequestError(waiting.method, typeof error.code === 'number' ? error.code : null, withoutTokens(String(error.message ?? 'Codex refused the request.'), this.secrets), error.data));
    else waiting.resolve(message.result);
  }

  private announce(notification: ServerNotification): void {
    if (this.held) {
      if (this.held.length < MAX_HELD) this.held.push(notification);
      return;
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(notification);
      } catch (err) {
        // The listener is what checks that every call was approved: one that broke may have missed something.
        this.fail(`A ${notification.method} message from Codex could not be handled (${err instanceof Error ? err.message : String(err)})`);
        return;
      }
    }
  }

  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    let result: unknown;
    if (this.handler && isKnownRequest(method)) {
      try {
        result = await this.handler({ id, method, params } as ServerRequest);
      } catch (err) {
        console.error(`[engine-codex] answering Codex's ${method} failed:`, withoutTokens(err instanceof Error ? err.message : String(err), this.secrets));
      }
    }
    if (this.closing) return;
    if (result !== undefined) {
      this.send({ id, result });
      return;
    }
    console.error(`[engine-codex] declined a request from Codex: ${method}`);
    const declined = declinedAnswer(method);
    this.send(declined ? { id, result: declined } : { id, error: { code: -32601, message: 'OtherBench does not answer this request.' } });
  }
}

/** Resolves when `work` settles, or after `ms` if it hasn't. */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
  await Promise.race([work.catch(() => {}), late]);
  clearTimeout(timer);
}
