import { readFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CodexExitError, CodexRequestError, type AppServer, type AppServerExit, type StartAppServer } from '../src/app-server.js';
import { HELPER_FILE_ENV } from '../src/hook-server.js';
import type { ServerNotification } from '../src/protocol/ServerNotification.js';
import type { ServerRequest } from '../src/protocol/ServerRequest.js';
import { TOOLS_SERVER_NAME, TOOLS_TOKEN_ENV } from '../src/start-config.js';
import { readToml } from './read-toml.js';

type Answer = (params: any, server: ScriptedServer) => unknown;

/** What one turn of the scripted Codex does. */
export type Script = (turn: ScriptedTurn) => Promise<void> | void;

/** Stands in for startAppServer: a Codex without a process, that asks OtherBench's real hook and tools servers. */
export class ScriptedCodex {
  readonly servers: ScriptedServer[] = [];
  /** Kept between processes, as in a Codex home. */
  readonly threads = new Set<string>();
  /** One for each turn; the last is used again. */
  scripts: Script[] = [(turn) => turn.done()];
  /** Used instead of the usual answer. */
  answers: Record<string, Answer> = {};
  turns = 0;

  readonly start = async (input: StartAppServer): Promise<AppServer> => {
    input.signal?.throwIfAborted();
    const server = new ScriptedServer(this, input);
    this.servers.push(server);
    return server;
  };

  get last(): ScriptedServer {
    return this.servers.at(-1)!;
  }

  /** Every request made, over all processes. */
  asked(method: string): any[] {
    return this.servers.flatMap((server) => server.requests.filter((r) => r.method === method).map((r) => r.params));
  }
}

export class ScriptedServer implements AppServer {
  readonly requests: { method: string; params: any }[] = [];
  readonly exited: Promise<AppServerExit>;
  alive = true;
  interrupted: () => void = () => {};
  /** The turn that runs. */
  active: ScriptedTurn | null = null;
  private exit!: (exit: AppServerExit) => void;
  private listener: (n: ServerNotification) => void = () => {};
  private handler: (r: ServerRequest) => Promise<unknown> = async () => undefined;

  constructor(
    readonly codex: ScriptedCodex,
    readonly input: StartAppServer
  ) {
    this.exited = new Promise((resolve) => (this.exit = resolve));
  }

  async request(method: string, params: any): Promise<any> {
    if (!this.alive) throw new CodexExitError('Codex was closed', { code: null, stderr: '' });
    this.requests.push({ method, params });
    const answer = this.codex.answers[method] ?? ANSWERS[method];
    if (!answer) throw new Error(`The scripted Codex has no answer to ${method}.`);
    const ended = this.exited.then((exit) => {
      throw new CodexExitError('Codex was closed', exit);
    });
    ended.catch(() => {});
    return Promise.race([Promise.resolve(answer(params, this)), ended]);
  }

  onNotification(cb: (n: ServerNotification) => void): () => void {
    this.listener = cb;
    return () => {};
  }

  onRequest(cb: (r: ServerRequest) => Promise<unknown>): void {
    this.handler = cb;
  }

  async close(): Promise<void> {
    this.alive = false;
    this.exit({ code: null, stderr: '' });
  }

  crash(code: number | null, stderr = ''): void {
    this.alive = false;
    this.exit({ code, stderr, leftRunning: true });
  }

  say(method: string, params: object): void {
    if (this.alive) this.listener({ method, params } as ServerNotification);
  }

  ask(method: string, params: object): Promise<any> {
    return this.handler({ id: 1, method, params } as unknown as ServerRequest);
  }

  /** As hook-program.ts asks. */
  async hook(call: object): Promise<{ allow?: true; deny?: string }> {
    const { port, secret } = JSON.parse(readFileSync(this.input.env[HELPER_FILE_ENV]!, 'utf8')) as { port: number; secret: string };
    const answer = await fetch(`http://127.0.0.1:${port}/hook`, { method: 'POST', headers: { 'x-otherbench-secret': secret }, body: JSON.stringify({ hook_event_name: 'PreToolUse', ...call }) });
    return (await answer.json()) as { allow?: true; deny?: string };
  }

  tool(name: string, args: Record<string, unknown>): Promise<any> {
    return this.withTools((client) => client.callTool({ name, arguments: args }));
  }

  /** OtherBench's tools as Codex is told of them. */
  async listedTools(): Promise<{ name: string; description?: string }[]> {
    return (await this.withTools((client) => client.listTools())).tools;
  }

  private async withTools<T>(use: (client: Client) => Promise<T>): Promise<T> {
    const { url } = (readToml(this.input.config).mcp_servers as any)[TOOLS_SERVER_NAME] as { url: string };
    const client = new Client({ name: 'codex', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${this.input.env[TOOLS_TOKEN_ENV]}` } } }));
    try {
      return await use(client);
    } finally {
      await client.close().catch(() => {});
    }
  }
}

const limits = (threadId: string, cwd: string) => ({ thread: { id: threadId }, cwd, activePermissionProfile: { id: 'otherbench', extends: ':read-only' }, approvalPolicy: 'on-request', approvalsReviewer: 'user', instructionSources: [] });

export const MODEL = { id: 'gpt-x', model: 'gpt-x', displayName: 'GPT X', hidden: false, inputModalities: ['text', 'image'], supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort, description: '' })), defaultReasoningEffort: 'medium' };

const ANSWERS: Record<string, Answer> = {
  'windowsSandbox/readiness': () => ({ status: 'ready' }),
  'hooks/list': (_params, server) => {
    const command = (readToml(server.input.config).hooks as any).PreToolUse[0].hooks[0].command as string;
    return { data: [{ errors: [], hooks: [{ key: 'k', currentHash: 'h', handlerType: 'command', eventName: 'preToolUse', matcher: '*', async: false, command, enabled: true, timeoutSec: 3600, trustStatus: 'trusted' }] }] };
  },
  'model/list': () => ({ data: [MODEL, { ...MODEL, id: 'secret', model: 'secret', hidden: true }], nextCursor: null }),
  'thread/start': ({ cwd }, { codex }) => {
    const id = `th-${codex.threads.size + 1}`;
    codex.threads.add(id);
    return limits(id, cwd);
  },
  'thread/resume': ({ threadId, cwd }, { codex }) => {
    if (!codex.threads.has(threadId)) throw new CodexRequestError('thread/resume', -32600, `no rollout found for thread id ${threadId}`, { secret: 'DETAILS' });
    return limits(threadId, cwd);
  },
  'thread/inject_items': () => ({}),
  'thread/backgroundTerminals/clean': () => ({}),
  'turn/interrupt': (_params, server) => {
    server.interrupted();
    return {};
  },
  'turn/steer': ({ expectedTurnId, clientUserMessageId, input }, { active }) => {
    if (active?.id !== expectedTurnId) throw new CodexRequestError('turn/steer', -32600, 'no active turn to steer');
    active!.steered.push({ id: clientUserMessageId, input });
    return { turnId: expectedTurnId };
  },
  /** Codex tells of the turn it does it in, and answers before. */
  'thread/compact/start': ({ threadId }, server) => {
    const turn = new ScriptedTurn(server, threadId as string, `turn-${++server.codex.turns}`);
    server.interrupted = () => turn.complete('interrupted');
    setTimeout(() => {
      turn.say('turn/started', { turn: { id: turn.id } });
      turn.compacted();
      turn.done();
    });
    return {};
  },
  'turn/start': ({ threadId }, server) => {
    const { codex } = server;
    const turn = new ScriptedTurn(server, threadId as string, `turn-${++codex.turns}`);
    server.interrupted = () => turn.complete('interrupted');
    server.active = turn;
    const script = codex.scripts.length > 1 ? codex.scripts.shift()! : codex.scripts[0]!;
    setTimeout(() => {
      turn.say('turn/started', { turn: { id: turn.id } });
      void Promise.resolve(script(turn));
    });
    return { turn: { id: turn.id } };
  },
};

export class ScriptedTurn {
  /** The folder commands run in. */
  readonly cwd: string;
  /** The messages it was given while it ran and hasn't read. */
  readonly steered: { id: string; input: object[] }[] = [];
  private ended = false;

  constructor(
    readonly server: ScriptedServer,
    readonly threadId: string,
    readonly id: string
  ) {
    this.cwd = realpathSync.native(server.input.cwd);
  }

  say(method: string, params: object): void {
    this.server.say(method, { threadId: this.threadId, turnId: this.id, ...params });
  }

  item(method: 'started' | 'completed', item: object): void {
    this.say(`item/${method}`, { item });
  }

  /** Waits until it was given a message, then reads all it was given, as Codex does before it next asks the model. */
  async read(): Promise<void> {
    while (this.steered.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    for (const { id, input } of this.steered.splice(0)) {
      const item = { type: 'userMessage', id: randomUUID(), clientId: id, content: input };
      this.item('started', item);
      this.item('completed', item);
    }
  }

  compacted(): void {
    const item = { type: 'contextCompaction', id: randomUUID() };
    this.item('started', item);
    this.item('completed', item);
  }

  text(text: string, over: object = {}): void {
    this.item('completed', { type: 'agentMessage', id: randomUUID(), text, delivery: null, questions: null, ...over });
  }

  /** Asks the hook, and says how that went, as Codex does. */
  async check(id: string, tool: string, input: object, over: object = {}): Promise<{ allow?: true; deny?: string }> {
    const answer = await this.server.hook({ turn_id: this.id, tool_use_id: id, tool_name: tool, tool_input: input, cwd: this.cwd, ...over });
    this.hookRan(id, answer.allow ? 'completed' : 'blocked', answer.deny);
    return answer;
  }

  hookRan(id: string, status: string, deny?: string): void {
    this.say('hook/completed', { run: { id: `pre-tool-use:0:config.toml:${id}`, eventName: 'preToolUse', status, entries: deny ? [{ kind: 'feedback', text: deny }] : [] } });
  }

  running(id: string, command: string): object {
    const item = { type: 'commandExecution', id, command: `"C:\\\\x\\\\powershell.exe" -NoProfile -Command '${command}'`, cwd: this.cwd, status: 'inProgress', aggregatedOutput: null, exitCode: null };
    this.item('started', item);
    return item;
  }

  /** A whole command, checked first. */
  async command(id: string, command: string, output = 'out\n'): Promise<void> {
    if (!(await this.check(id, 'Bash', { command })).allow) return;
    this.item('completed', { ...this.running(id, command), status: 'completed', aggregatedOutput: output, exitCode: 0 });
  }

  /** What a patch that adds this file is told of as. */
  change(id: string, file: string): object {
    return { type: 'fileChange', id, changes: [{ path: join(this.cwd, file), kind: { type: 'add' }, diff: '+x' }], status: 'inProgress' };
  }

  /** A whole patch, checked first. Inside a command its item has that command's id. */
  async patch(id: string, file: string, parent?: string): Promise<void> {
    const command = `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch`;
    if (!(await this.check(id, 'apply_patch', { command }, parent === undefined ? {} : { parent_tool_use_id: parent })).allow) return;
    const item = this.change(parent ?? id, file);
    this.item('started', item);
    this.item('completed', { ...item, status: 'completed' });
  }

  /** One of OtherBench's own tools. */
  async ownTool(id: string, name: string, args: Record<string, unknown>): Promise<any> {
    await this.check(id, `mcp__${TOOLS_SERVER_NAME}__${name}`, args);
    const item = { type: 'mcpToolCall', id, server: TOOLS_SERVER_NAME, tool: name, arguments: args, status: 'inProgress', result: null, error: null };
    this.item('started', item);
    const result = await this.server.tool(name, args);
    this.item('completed', { ...item, status: result.isError ? 'failed' : 'completed', result });
    return result;
  }

  escalate(id: string, command: string, over: object = {}): Promise<{ decision: string }> {
    return this.server.ask('item/commandExecution/requestApproval', { kind: 'command', threadId: this.threadId, turnId: this.id, itemId: id, reason: 'It needs the network.', command: `"C:\\\\x\\\\powershell.exe" -NoProfile -Command '${command}'`, ...over });
  }

  usage(input: number, output: number, lastInput = input): void {
    const count = (inputTokens: number, outputTokens: number) => ({ totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens: 0 });
    this.say('thread/tokenUsage/updated', { tokenUsage: { total: count(input, output), last: count(lastInput, output), modelContextWindow: null } });
  }

  done(): void {
    this.complete('completed');
  }

  complete(status: string, error: object | null = null): void {
    if (this.ended) return;
    this.ended = true;
    if (this.server.active === this) this.server.active = null;
    this.say('turn/completed', { turn: { id: this.id, status, error } });
  }
}
