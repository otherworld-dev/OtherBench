import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { codexEnv } from './child-env.js';
import { decideHook, endReply, type HookAnswer, type HookCall, type RunningReply } from './hook-gate.js';
import { writePrivateFile } from './private-file.js';
import type { HelperCommand } from './start-config.js';

/** Names the file that tells hook-program.ts where to ask. The path is no secret; what is in the file is. */
export const HELPER_FILE_ENV = 'OTHERBENCH_HELPER_FILE';

/** Codex gives the hook an hour and lets the call through when that runs out, so OtherBench refuses first (hook-gate.ts), then the program. */
const PROGRAM_HOOK_MS = 3_550_000;
/** Codex gives the token program 10 s. */
const PROGRAM_TOKEN_MS = 9_000;
/** How long the program may take to refuse when it is tried. */
const PROGRAM_START_MS = 10_000;
const MAX_BODY_BYTES = 20 * 1024 * 1024;
/** A folder for each process, with its one file in it. */
const FOLDER_NAME = /^otherbench-helper-(\d+)-[\w-]+$/;

/** Where a connection's sign-in comes from. The server's CodexTokens is one. */
export interface TokenSource {
  /** Throws when it is signed out. */
  current(connectionId: string): Promise<{ token: string; expiresAt: number | null }>;
}

/** One Codex process's way to ask OtherBench. */
export interface HookProcess {
  /** For startConfig. The same for every process of a home, see `HookServer`. */
  readonly hook: HelperCommand;
  readonly token: HelperCommand;
  /** To add to the process's environment. */
  readonly env: Record<string, string>;
  /** What the program proves itself with. Only here so that it can be taken out of what Codex says. */
  readonly secret: string;
  /** The reply the process is working on; every call is refused while it is null. Set it before `turn/start`. */
  reply: RunningReply | null;
  /** Refuses what it is still asking, and takes its secret away. Call it when the process has ended. */
  close(): Promise<void>;
}

export interface HookServerOptions {
  /** hook-program.js, by full path. */
  program: string;
  tokens: TokenSource;
  /** Tests only: shorter waits for the program. */
  programWaits?: { hookMs?: number; tokenMs?: number; startMs?: number };
}

interface Registered {
  /** Holds its secret. */
  file: string;
  digest: Buffer;
  connectionId: string;
  chatId: string;
  ended: AbortController;
  reply: RunningReply | null;
}

/**
 * Answers hook-program.ts, for every Codex process of this OtherBench: whether a call may run, and the sign-in token.
 * It listens on 127.0.0.1 alone. Each process has a secret of its own, which says whose call it is.
 *
 * The program's command line names no process: Codex keeps one record of trust per home for "the first hook", by a
 * hash of its command line. With a different line for each process, trusting one made every other's hook untrusted,
 * and Codex skips an untrusted hook without a word (seen with 0.180.0: a new thread's command ran unchecked). So what
 * differs is in the environment.
 *
 * One is only made once its program has been tried (`tryProgram`). A failure isn't kept: the next start tries again.
 */
export class HookServer {
  private readonly processes = new Set<Registered>();
  private host = '';

  private constructor(
    private readonly server: Server,
    private readonly options: HookServerOptions
  ) {}

  static async start(options: HookServerOptions): Promise<HookServer> {
    // Without its program Codex would run every call unchecked.
    if (!isAbsolute(options.program) || !(await stat(options.program).catch(() => null))?.isFile()) throw new Error(`Codex can't be used: OtherBench's program that checks its calls is missing (${options.program}).`);
    await tryProgram(options);
    const server = createServer({ maxHeaderSize: 8_192, requestTimeout: 30_000 });
    const hooks = new HookServer(server, options);
    server.on('request', (req, res) => {
      hooks.handle(req, res).catch((err: unknown) => {
        console.error('[engine-codex] a call from Codex could not be answered:', err instanceof Error ? err.message : err);
        reply(res, 500);
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    hooks.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    return hooks;
  }

  /** Gives a process that is about to start its secret, in a file in its Codex home, which the sandbox keeps from commands. */
  async register(input: { home: string; connectionId: string; chatId: string }): Promise<HookProcess> {
    await mkdir(input.home, { recursive: true });
    await removeLeftovers(input.home);
    const secret = randomBytes(32).toString('hex');
    const file = join(input.home, `otherbench-helper-${process.pid}-${randomUUID()}`, 'ask.json');
    const { hookMs = PROGRAM_HOOK_MS, tokenMs = PROGRAM_TOKEN_MS } = this.options.programWaits ?? {};
    await writePrivateFile(file, JSON.stringify({ port: Number(this.host.split(':')[1]), secret, hookMs, tokenMs }));

    const entry: Registered = { file, digest: digest(secret), connectionId: input.connectionId, chatId: input.chatId, ended: new AbortController(), reply: null };
    this.processes.add(entry);
    const command = (mode: string): HelperCommand => ({ command: process.execPath, args: [this.options.program, mode] });
    return {
      hook: command('hook'),
      token: command('token'),
      env: { [HELPER_FILE_ENV]: file },
      secret,
      get reply() {
        return entry.reply;
      },
      set reply(next) {
        setReply(entry, next);
      },
      close: async () => {
        end(entry);
        this.processes.delete(entry);
        await removeFile(entry);
      },
    };
  }

  /** Refuses whatever is still being asked, stops listening, and takes away the secret of every process that wasn't closed. */
  async close(): Promise<void> {
    const left = [...this.processes];
    left.forEach(end);
    this.processes.clear();
    const closed = new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections();
    await closed;
    for (const entry of left) await removeFile(entry).catch((err: unknown) => console.error('[engine-codex] a file of a Codex process could not be removed:', err instanceof Error ? err.message : err));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // A web page can make a browser send requests here: it can't leave out Origin, nor name this address when it reached it by a name of its own.
    if (req.headers.host !== this.host || req.headers.origin !== undefined || req.method !== 'POST') return reply(res, 403);
    const entry = this.whose(req.headers['x-otherbench-secret']);
    if (entry === null) return reply(res, 403);
    if (req.url === '/token') return this.giveToken(entry, res);
    if (req.url !== '/hook') return reply(res, 404);

    const gone = new AbortController();
    // Codex ends the program when a reply is stopped: nobody is waiting for the answer any more.
    res.on('close', () => gone.abort());
    const body = await readBody(req);
    if (body === null) return reply(res, 413);
    const call = parseCall(body);
    if (call === null) return reply(res, 400);
    const answer = await this.decide(entry, call, AbortSignal.any([gone.signal, entry.ended.signal]));
    reply(res, 200, JSON.stringify(answer), 'application/json');
  }

  private async decide(entry: Registered, call: HookCall, signal: AbortSignal): Promise<HookAnswer> {
    const running = entry.reply;
    if (entry.ended.signal.aborted || running === null || running.ctx.chatId !== entry.chatId) return { deny: 'No reply is running in OtherBench for this call.' };
    const answer = await decideHook(call, running, { signal });
    // A person may have taken their time, and the reply be over.
    if ('allow' in answer && (entry.ended.signal.aborted || entry.reply !== running)) return { deny: 'The reply this call was for has ended.' };
    return answer;
  }

  private async giveToken(entry: Registered, res: ServerResponse): Promise<void> {
    let token: string;
    try {
      ({ token } = await this.options.tokens.current(entry.connectionId));
    } catch (err) {
      // By its name alone: what a failed sign-in says could hold part of one.
      console.error(`[engine-codex] no sign-in for Codex: ${err instanceof Error ? err.name : 'unknown error'}`);
      return reply(res, 401);
    }
    if (entry.ended.signal.aborted) return reply(res, 403);
    reply(res, 200, token, 'text/plain');
  }

  /** The process with this secret. Every one is compared, each in the same time whatever was sent. */
  private whose(secret: string | string[] | undefined): Registered | null {
    if (typeof secret !== 'string') return null;
    const given = digest(secret);
    let found: Registered | null = null;
    for (const entry of this.processes) if (timingSafeEqual(entry.digest, given)) found = entry;
    return found;
  }
}

/**
 * Runs the program as Codex will, but without telling it where to ask: ours then blocks the call. Any other file that
 * runs and exits 0 would let every call through. Not by way of the shell Codex puts around it, which blocks by itself
 * when the program can't be run, and so would hide that. Throws, with what happened in the log only.
 */
async function tryProgram({ program, programWaits }: HookServerOptions): Promise<void> {
  const { [HELPER_FILE_ENV]: _, ...env } = codexEnv(process.env, {}, '');
  const what = await new Promise<string | null>((done) => {
    const child = spawn(process.execPath, [program, 'hook'], { env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    const ms = programWaits?.startMs ?? PROGRAM_START_MS;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(`it had not ended after ${ms} ms`);
    }, ms);
    let said = '';
    child.stderr.on('data', (data: Buffer) => (said = `${said}${data.toString('utf8')}`.slice(0, 2_000)));
    // It may end without reading.
    child.stdin.on('error', () => {});
    child.stdin.end('{}');
    child.on('error', (err) => {
      clearTimeout(timer);
      done(err.message);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done(code === 2 ? null : `it exited with ${code}, not 2. ${said}`.trim());
    });
  });
  if (what === null) return;
  console.error(`[engine-codex] the program that checks Codex's calls (${program}) does not work: ${what}`);
  throw new Error("Codex can't be used: OtherBench's program that checks its calls doesn't work. Try again, and reinstall OtherBench if it goes on.");
}

/** Nothing is allowed for this process from here on, a call that waits for an answer included. */
function end(entry: Registered): void {
  entry.ended.abort();
  setReply(entry, null);
}

async function removeFile({ file }: Registered): Promise<void> {
  await rm(dirname(file), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** The reply before it has ended, for whatever still holds it. */
function setReply(entry: Registered, next: RunningReply | null): void {
  const before = entry.reply;
  entry.reply = next;
  if (before !== null && before.checks !== next?.checks) endReply(before);
}

const digest = (secret: string): Buffer => createHash('sha256').update(secret).digest();

function reply(res: ServerResponse, status: number, body = '', type = 'text/plain'): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', connection: 'close' }).end(body);
}

/** Null when it is too long, or was cut off. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return null;
      chunks.push(chunk);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The hook's input as Codex sends it, or null when it isn't what this version of Codex sends. */
function parseCall(body: string): HookCall | null {
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof input !== 'object' || input === null || input.hook_event_name !== 'PreToolUse') return null;
  const { turn_id: turnId, tool_use_id: toolUseId, tool_name: toolName, cwd, parent_tool_use_id: parent } = input;
  if (![turnId, toolUseId, toolName, cwd].every((value) => typeof value === 'string' && value !== '')) return null;
  // Sub-agents are off, and there is only this machine: a call that says otherwise isn't one OtherBench can judge.
  if (input.agent_id !== undefined || input.tool_target_is_remote === true) return null;
  return {
    turnId: turnId as string,
    toolUseId: toolUseId as string,
    toolName: toolName as string,
    toolInput: input.tool_input,
    cwd: cwd as string,
    ...(typeof parent === 'string' ? { parentToolUseId: parent } : {}),
  };
}

/** Removes the folders of an OtherBench that ended without doing so. Their secrets open nothing any more. */
async function removeLeftovers(home: string): Promise<void> {
  for (const name of await readdir(home).catch(() => [])) {
    const pid = Number(FOLDER_NAME.exec(name)?.[1] ?? process.pid);
    if (pid !== process.pid && !isRunning(pid)) await rm(join(home, name), { recursive: true, force: true }).catch(() => {});
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
