import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { terminate } from '@otherbench/tools/shell-tool.js';
import { codexEnv } from './child-env.js';
import { LineReader } from './line-reader.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { ServerRequest } from './protocol/ServerRequest.js';
import { declinedAnswer, isKnownNotification, isKnownRequest, type Requests } from './requests.js';
import { StderrTail, withoutTokens } from './stderr-tail.js';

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
  /** Added to the few variables Codex inherits (child-env.ts). */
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
}

/** One running `codex app-server`. */
export interface AppServer {
  /** Rejects with CodexRequestError when Codex refuses, and with CodexExitError when the process ends first. */
  request<M extends keyof Requests>(method: M, params: Requests[M]['params']): Promise<Requests[M]['result']>;
  /** Calls `cb` for each notification of a known kind, until the returned function is called. One that throws ends the process. */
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
  constructor(
    readonly method: string,
    readonly code: number | null,
    message: string,
    readonly data?: unknown
  ) {
    super(withoutTokens(message));
    this.name = 'CodexRequestError';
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

/** Starts Codex and has it answer `initialize`. A start that fails, takes too long or is called off leaves no process. */
export async function startAppServer(input: StartAppServer): Promise<AppServer> {
  for (const path of [input.exe, input.home, input.cwd]) if (!isAbsolute(path)) throw new Error(`Codex needs a full path, not "${path}".`);
  input.signal?.throwIfAborted();
  await mkdir(input.home, { recursive: true });
  input.signal?.throwIfAborted();

  const server = new AppServerProcess(input);
  const timeoutMs = input.startTimeoutMs ?? START_TIMEOUT_MS;
  let giveUp!: (reason: unknown) => void;
  const givenUp = new Promise<never>((_, reject) => (giveUp = reject));
  const timer = setTimeout(() => giveUp(new Error(`Codex did not answer within ${timeoutMs / 1000} s.`)), timeoutMs);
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
  private readonly stderr = new StderrTail(STDERR_KEPT);
  private readonly waiting = new Map<number, Waiting>();
  private readonly listeners = new Set<(n: ServerNotification) => void>();
  private handler: ((r: ServerRequest) => Promise<unknown>) | null = null;
  private nextId = 1;
  private running = true;
  private closing: Promise<void> | null = null;
  /** Why it ended, when that isn't simply that it exited. */
  private reason: string | null = null;
  private ended: CodexExitError | null = null;
  private settleExited!: (exit: AppServerExit) => void;

  constructor(input: StartAppServer) {
    this.exited = new Promise((resolve) => (this.settleExited = resolve));
    this.child = spawn(input.exe, ['app-server', ...input.config.flatMap((entry) => ['-c', entry])], {
      cwd: input.cwd,
      env: codexEnv(process.env, input.env, input.home),
      shell: false,
      windowsHide: true,
      // POSIX: its own process group, which `terminate` kills whole.
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const lines = new LineReader(
      (line) => this.onLine(line),
      () => this.fail('Codex sent a message too long to read'),
      MAX_LINE_BYTES
    );
    this.child.stdout.on('data', (chunk: Buffer) => lines.push(chunk));
    this.child.stderr.on('data', (chunk: Buffer) => this.stderr.push(chunk));
    // Writing to one that has just exited fails here; its exit says why.
    this.child.stdin.on('error', () => {});
    this.child.on('error', (err) => {
      // Also emitted when a kill fails; only one that never started ends here.
      if (this.child.pid !== undefined) return;
      this.reason = `Codex could not be started (${err.message})`;
      this.finish(null);
    });
    this.child.on('exit', (code) => {
      this.running = false;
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
    return () => void this.listeners.delete(cb);
  }

  onRequest(cb: (r: ServerRequest) => Promise<unknown>): void {
    this.handler = cb;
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
    this.finish(null);
  }

  /** Ends it because it can no longer be followed safely. */
  private fail(reason: string): void {
    this.reason ??= withoutTokens(reason);
    console.error(`[engine-codex] ${this.reason}; closing it.`);
    void this.close();
  }

  private finish(code: number | null): void {
    if (this.ended) return;
    this.running = false;
    const exit = { code, stderr: this.stderr.text() };
    this.ended = new CodexExitError(this.reason ?? (this.closing ? 'Codex was closed' : `Codex stopped (code ${code ?? 'unknown'})`), exit);
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    for (const waiting of this.waiting.values()) waiting.reject(this.ended);
    this.waiting.clear();
    this.settleExited(exit);
  }

  private send(message: object): void {
    if (this.running && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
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
    if (error) waiting.reject(new CodexRequestError(waiting.method, typeof error.code === 'number' ? error.code : null, String(error.message ?? 'Codex refused the request.'), error.data));
    else waiting.resolve(message.result);
  }

  private announce(notification: ServerNotification): void {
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
        console.error(`[engine-codex] answering Codex's ${method} failed:`, withoutTokens(err instanceof Error ? err.message : String(err)));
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
