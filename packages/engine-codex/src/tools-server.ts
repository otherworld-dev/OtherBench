import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { errorAnswer, hashedRelayName, isToolError, relayedAnswer, relayName, type RelayedAnswer } from '@otherbench/core/domain/relayed-tools.js';
import type { ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { TOOLS_NAMESPACE, TOOLS_SERVER_NAME } from './start-config.js';

/**
 * OtherBench's own tools for one Codex process, on an MCP server that only this machine reaches and only with its token.
 *
 * The tools are the reply's own (`EngineRequest.tools`), every one of them: which those are is decided in core
 * (`toolsForEngine`). They are as an API model gets them: each one's `execute` clears the broker, raises its card and is
 * audited. So nothing here decides whether a call may run, and the hook lets these through (`RunningReply.ownTools`).
 */
export interface ToolsServer {
  /** For startConfig. */
  url: string;
  /** For the process's environment, as TOOLS_TOKEN_ENV. */
  token: string;
  /** TOOLS_SERVER_NAME. */
  name: string;
  /** Each tool's full name in Codex (`mcp__<name>__read_file`), for `RunningReply.ownTools`. */
  toolNames: ReadonlySet<string>;
  /** OtherBench's own name for the tool with this full name. */
  toolName(full: string): string | undefined;
  /** Ends every call that is running, and every connection. */
  close(): Promise<void>;
}

/** The reply a Codex process is working on. */
export interface ToolsReply {
  tools: ToolSpec[];
  /**
   * Its `signal` must be the same object for the whole reply, as the reply's images are counted by it, and must abort
   * when the reply ends for ANY reason, not only Stop: it is all that ends a call left over, or lets go of a browser page.
   */
  ctx: ToolContext;
  /** The id Codex has for a call of this tool (by its full name), once Codex has told of it, so that its card and its progress show on it. */
  pair?(fullName: string, args: unknown, signal: AbortSignal): Promise<string | undefined>;
  /** Given what a call gave before it is made ready for Codex: images and videos are for the user to see. */
  keep?(toolCallId: string, result: unknown): void;
  /** What Codex is told in place of a tool's answer. */
  answer?(tool: string, result: unknown): unknown;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  /** How many of its calls are running. */
  running: number;
}

const PATH = '/mcp';
const MAX_BODY_BYTES = 20 * 1024 * 1024;
/** Codex doesn't always say when it is done with a connection. */
const MAX_SESSIONS = 20;
const STOPPED = { error: true, code: 'cancelled', message: 'This call was stopped before it finished.' };

/** Changes whenever a tool does. Codex reads the list only once, so a process started with another signature can't be used. */
export function toolsSignature(tools: readonly ToolSpec[]): string {
  const shape = [...codexNames(tools)].map(([name, tool]) => JSON.stringify([name, tool.name, tool.serverId ?? null, tool.source, tool.risk, tool.description, tool.parameters]));
  return createHash('sha256').update(JSON.stringify(shape.sort())).digest('hex');
}

/** Each tool by its name on the server. Codex may change a name with other characters in it, and the hook goes by exact names. */
function codexNames(tools: readonly ToolSpec[]): Map<string, ToolSpec> {
  const named = new Map<string, ToolSpec>();
  for (const tool of tools) {
    const plain = relayName(tool.name).replace(/\W/g, '_');
    let name = plain;
    for (let again = 0; named.has(name); again++) name = hashedRelayName(plain, `${tool.name} ${again}`);
    named.set(name, tool);
  }
  return named;
}

/**
 * Starts a process's server. `tools` is what Codex is told of, for as long as the process lives; a call runs the tool
 * of the reply `current` gives (see ToolsReply for what its signal must do), and none while that is null.
 */
export async function startToolsServer(tools: readonly ToolSpec[], current: () => ToolsReply | null): Promise<ToolsServer> {
  const listed = codexNames(tools);
  const token = randomBytes(32).toString('base64url');
  const expected = digest(`Bearer ${token}`);
  const closing = new AbortController();
  /** Ends when the connection of the request being handled does. */
  const connection = new AsyncLocalStorage<AbortSignal>();
  /** One for each time Codex connects: a thread does so anew. The longest idle first. */
  const sessions = new Map<string, Session>();
  let host = '';

  const call = async (name: string, args: unknown, given: AbortSignal[]): Promise<RelayedAnswer> => {
    const known = listed.get(name);
    if (!known) return errorAnswer(`OtherBench has no tool called "${name}".`);
    const reply = current();
    if (!reply) return errorAnswer('No reply is running in OtherBench for this call, so it was not run.');
    const tool = reply.tools.find((own) => own.name === known.name);
    if (!tool || tool.source !== known.source || tool.risk !== known.risk || tool.serverId !== known.serverId) return errorAnswer(`"${name}" isn't one of this reply's tools, so it was not run.`);
    // Codex giving up on the call, its connection going or its process ending ends this call and only while it runs: a
    // tool may hold on to the signal (the browser keeps its page by it), which afterwards ends with the reply. The reply
    // can go on in another process.
    const abandoned = new AbortController();
    const abandon = (): void => abandoned.abort();
    const signal = AbortSignal.any([reply.ctx.signal, abandoned.signal]);
    const run = async (): Promise<unknown> => {
      for (const one of given) one.addEventListener('abort', abandon);
      if (given.some((one) => one.aborted)) abandon();
      try {
        const id = await reply.pair?.(fullName(name), args, signal);
        const out = (await untilEnded(async () => tool.execute(args, { ...reply.ctx, signal, ...(id === undefined ? {} : { toolCallId: id }) }), signal)) ?? null;
        const plain = isToolError(out) ? { ...out, message: plainWords(out.message, token) } : out;
        if (id !== undefined) reply.keep?.(id, plain);
        return reply.answer ? reply.answer(tool.name, plain) : plain;
      } catch (err) {
        throw new Error(plainWords(err, token), { cause: err });
      } finally {
        for (const one of given) one.removeEventListener('abort', abandon);
      }
    };
    return relayedAnswer(tool, run, reply.ctx.signal, 'engine-codex');
  };

  const connect = async (): Promise<Session> => {
    const mcp = new McpServer({ name: TOOLS_SERVER_NAME, version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [...listed].map(([name, tool]) => ({ name, description: tool.description, inputSchema: { type: 'object' as const, ...tool.parameters } })),
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const connected = connection.getStore();
      session.running++;
      try {
        return (await call(params.name, params.arguments ?? {}, [signal, closing.signal, ...(connected ? [connected] : [])])) as CallToolResult;
      } finally {
        session.running--;
      }
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, onsessioninitialized: keep });
    const session: Session = { transport, running: 0 };
    async function keep(id: string): Promise<void> {
      const idle = [...sessions.values()].find((one) => one.running === 0);
      sessions.set(id, session);
      if (sessions.size > MAX_SESSIONS) await idle?.transport.close();
    }
    mcp.server.onclose = () => void sessions.delete(transport.sessionId ?? '');
    await mcp.connect(transport);
    return session;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // A web page can make a browser send requests here: it can't leave out Origin, nor name this address when it reached it by a name of its own.
    if (req.headers.host !== host || req.headers.origin !== undefined) return refuse(res, 403);
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return refuse(res, 401);
    const text = await readBody(req);
    if (text === null) return refuse(res, 403);
    if (req.url !== PATH) return refuse(res, 404);
    let body: unknown;
    try {
      body = req.method === 'POST' ? JSON.parse(text) : undefined;
    } catch {
      return refuse(res, 400);
    }
    const id = req.headers['mcp-session-id'];
    const session = id === undefined ? await connect() : sessions.get(String(id));
    if (!session) return refuse(res, 404);
    if (id !== undefined) {
      sessions.delete(String(id));
      sessions.set(String(id), session);
    }
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    await connection.run(gone.signal, () => session.transport.handleRequest(req, res, body));
  };

  const server = createServer({ requestTimeout: 30_000 }, (req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!closing.signal.aborted) console.error('[engine-codex] a request for a tool could not be answered:', plainWords(err, token));
      refuse(res, 500);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;

  const end = async (): Promise<void> => {
    closing.abort();
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([...sessions.values()].map(({ transport }) => transport.close()));
    server.closeAllConnections();
    await closed;
  };
  let ended: Promise<void> | undefined;
  return {
    url: `http://${host}${PATH}`,
    token,
    name: TOOLS_SERVER_NAME,
    toolNames: new Set([...listed.keys()].map(fullName)),
    toolName: (full) => [...listed].find(([name]) => fullName(name) === full)?.[1].name,
    close: () => (ended ??= end()),
  };
}

const fullName = (name: string): string => `${TOOLS_NAMESPACE}__${name}`;

/** Each tool's full name in Codex, with OtherBench's own. */
export const fullNames = (tools: readonly ToolSpec[]): [full: string, own: string][] => [...codexNames(tools)].map(([name, tool]) => [fullName(name), tool.name]);

const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

function refuse(res: ServerResponse, status: number): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { 'cache-control': 'no-store', connection: 'close' }).end();
}

/** Null when it is too long. */
async function readBody(req: IncomingMessage): Promise<string | null> {
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early would otherwise end the connection, and with it the answer.
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** What a tool answers, or that it was stopped once `signal` ends: Codex isn't kept waiting for one that takes no notice. */
async function untilEnded(run: () => Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return STOPPED;
  let onEnd = (): void => {};
  const ended = new Promise<typeof STOPPED>((resolve) => {
    onEnd = () => resolve(STOPPED);
    signal.addEventListener('abort', onEnd, { once: true });
  });
  try {
    return await Promise.race([run(), ended]);
  } finally {
    signal.removeEventListener('abort', onEnd);
  }
}

/** An error's message for the model: no stack, and no token that got into it. */
function plainWords(err: unknown, token: string): string {
  const lines = (err instanceof Error ? err.message : String(err)).split('\n').filter((line) => !/^\s+at /.test(line));
  return lines.join('\n').trim().replaceAll(token, '[hidden]').replace(/\bBearer \S+/gi, 'Bearer [hidden]') || 'The tool failed.';
}
