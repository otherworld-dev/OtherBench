import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { HelperStopError } from '@otherbench/core/ports/chat-engine.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { EngineBackgroundEvent, EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolContext, ToolProvider } from '@otherbench/core/ports/tool-provider.js';
import type { Connection, ResolvedProfile, ToolPolicy } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { MAIN_ACCOUNT, type ClaudeAccountRef } from '@otherbench/core/types/claude-accounts.js';
import { FAKE_PNG } from '@otherbench/core/testing/fake-computer.js';
import { ClaudeCodeChatEngine, SECRET_DENY_RULES, type QueryFn } from '../src/engine.js';
import { agentDisallowedTools } from '@otherbench/core/domain/agent-tools.js';
import { liveKey } from '../src/live.js';
import { OTHERBENCH_PROMPT } from '../src/process-options.js';
import { claudeProjectName } from '../src/skill-folders.js';
import { buildRelay } from '../src/relay.js';
import type { OtherBenchServerTool } from '../src/otherbench-server.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { createPlanGate, PLAN_REFUSAL } from '@otherbench/core/domain/thread-tools.js';
import { PermissionBroker, SUBAGENT_MEDIA_REFUSAL, UNATTENDED_REASON } from '@otherbench/core/domain/permissions.js';
import { FakeToolProvider, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import { CLEAR_ON_ITS_OWN, NOTHING_TO_COMPACT } from '@otherbench/core/domain/context-lines.js';
import { HANDOVER_PROMPT, NOTHING_TO_HAND_OVER } from '@otherbench/core/domain/handover.js';
import { MAX_REQUEST_ATTACHMENT_BYTES } from '@otherbench/core/domain/request-budget.js';

let ws: string;
beforeEach(() => { ws = mkdtempSync(join(tmpdir(), 'otherbench-cce-')); });
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const conn = (baseUrl: string | null = null): Connection => ({ id: 'c', name: 'CC', kind: 'claude_code', baseUrl, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
const profile = (o: Partial<ResolvedProfile> = {}): ResolvedProfile => ({ id: 'p', name: 'Sonnet', description: null, colour: null, connectionId: 'c', modelId: 'sonnet', systemPrompt: null, params: {}, toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' }, isDefault: false, archivedAt: null, connection: conn(), apiKey: null, model: null, ...o });
const user = (text: string, extra: Partial<CanonMessage> = {}): CanonMessage => ({ id: 'u1', chatId: 'chat', parentId: null, role: 'user', parts: [{ type: 'text', text }], status: 'complete', error: null, producedBy: null, createdAt: 1, ...extra });
const req = (o: Partial<EngineRequest> = {}): EngineRequest => ({ profile: profile(), messages: [user('hi')], tools: [], signal: new AbortController().signal, chatId: 'chat', messageId: 'm1', workspaceRoot: ws, latestMessageForSession: () => null, ...o });

const init = (session = 'sess-1', permissionMode = 'default'): SDKMessage => ({ type: 'system', subtype: 'init', session_id: session, tools: ['Read', 'Bash'], mcp_servers: [{ name: 'nextcloud', status: 'connected' }], cwd: ws, model: 'sonnet', permissionMode }) as unknown as SDKMessage;
const delta = (text: string): SDKMessage => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, parent_tool_use_id: null }) as unknown as SDKMessage;
const success = (): SDKMessage => ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) as unknown as SDKMessage;

/** A fake `query` that records options + the first prompt message and replays `script`. `script` may await `ctx.callHook` etc. */
function fakeQuery(script: (ctx: { options: Options; prompt: SDKUserMessage }) => AsyncGenerator<SDKMessage>) {
  const calls: { options: Options; prompt: SDKUserMessage }[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const gen = (async function* () {
      const first = await prompt[Symbol.asyncIterator]().next();
      const call = { options, prompt: first.value as SDKUserMessage };
      calls.push(call);
      yield* script(call);
    })();
    return Object.assign(gen, { interrupt: async () => undefined, supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet' }], accountInfo: async () => ({ email: 'user@example.com', subscriptionType: 'max' }) });
  };
  return { query, calls };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> { const out: EngineEvent[] = []; for await (const e of it) out.push(e); return out; }
const approvals = { requestApproval: vi.fn<ToolProvider['requestApproval']>(async () => ({ allowed: true as const, grantedBy: 'policy' })), recordAgentDenial: vi.fn() };
const engine = (query: QueryFn) => new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin', ANTHROPIC_API_KEY: 'leak' } });

/** A fake long-lived Claude Code: runs `turn` for every message pushed into its input, until the input ends or it is stopped. */
function liveQuery(turn: (ctx: { options: Options; prompt: SDKUserMessage; n: number }) => AsyncGenerator<SDKMessage>) {
  const starts: { options: Options; prompts: SDKUserMessage[]; stopped: () => boolean }[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const start = { options, prompts: [] as SDKUserMessage[], stopped: () => options.abortController?.signal.aborted ?? false };
    starts.push(start);
    const gen = (async function* () {
      for await (const msg of prompt) {
        if (start.stopped()) return;
        start.prompts.push(msg);
        yield* turn({ options, prompt: msg, n: start.prompts.length });
      }
    })();
    return Object.assign(gen, { interrupt: async () => undefined, supportedModels: async () => [], accountInfo: async () => ({}) });
  };
  return { query, starts };
}

/**
 * A fake long-lived Claude Code that takes notes: the test plays its output
 * with `emit`, every message pushed into its input is recorded, and it
 * answers cancelAsyncMessage with `cancelled`. `log` has its interrupt and
 * cancel calls in order (an interrupt with its arguments, if any). `end`
 * ends its output, as a process that dies.
 */
/** `cancelFrames`: a cancel also emits Claude Code's `cancelled` lifecycle frame, read before the cancel resolves. */
function noteQuery(o: { cancelled?: boolean; cancelFrames?: boolean } = {}) {
  const pushed: SDKUserMessage[] = [];
  const log: string[] = [];
  const cancels: string[] = [];
  const queued: SDKMessage[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  const emit = (message: object): void => {
    queued.push(message as unknown as SDKMessage);
    wake?.();
  };
  const end = (): void => {
    ended = true;
    wake?.();
  };
  const query: QueryFn = ({ prompt, options }) => {
    void (async () => { for await (const m of prompt) pushed.push(m); })();
    options.abortController?.signal.addEventListener('abort', end, { once: true });
    const gen = (async function* () {
      for (;;) {
        while (queued.length > 0) yield queued.shift()!;
        if (ended) return;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = null;
      }
    })();
    return Object.assign(gen, {
      interrupt: async (...args: unknown[]) => { log.push(args.length > 0 ? `interrupt ${JSON.stringify(args)}` : 'interrupt'); },
      cancelAsyncMessage: async (uuid: string) => {
        cancels.push(uuid);
        log.push(`cancel ${uuid}`);
        if (o.cancelFrames) {
          emit({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled' });
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        return o.cancelled ?? true;
      },
      supportedModels: async () => [],
      accountInfo: async () => ({}),
    });
  };
  return { query, pushed, log, cancels, emit, end };
}
const NOTE_CAPABILITIES = ['msg_lifecycle_v1', 'interrupt_cancel_queued_v1'];

const answered = (sessionId = 'sess-1'): CanonMessage => ({ ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId, backend: 'claude', cwd: ws } });
const followUp = (o: Partial<EngineRequest> = {}): EngineRequest =>
  req({ messages: [user('q1'), answered(), { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1', messageId: 'm2', ...o });

describe('ClaudeCodeChatEngine.stream', () => {
  // 2026-11-20: replies came out twice, the answer, a tool call (set_chat_status), then the answer again. Claude
  // Code tells the model text between tool calls may not be shown, so it wrote a final message that stood on its
  // own; OtherBench shows every text part in order, and hides the status call, so the copies sat back to back.
  it("tells Claude Code that OtherBench shows all of a reply's text, so the final message doesn't repeat it", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(engine(query).stream(req()));
    expect(calls[0]!.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: OTHERBENCH_PROMPT });
    expect(OTHERBENCH_PROMPT).toMatch(/OtherBench/);
    expect(OTHERBENCH_PROMPT).toMatch(/between tool calls/);
    expect(OTHERBENCH_PROMPT).toMatch(/repeat/);
  });

  it('runs a fresh turn with the right options and emits meta, text and finish', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield delta('hello'); yield success(); });
    const events = await collect(engine(query).stream(req({ profile: profile({ systemPrompt: 'Be brief.' }) })));
    expect(events).toEqual([
      { type: 'engine-meta', meta: { engine: 'claude_code', sessionId: 'sess-1', backend: 'claude', cwd: ws, tools: ['Read', 'Bash'], mcpServers: [{ name: 'nextcloud', status: 'connected' }] } },
      { type: 'text-delta', text: 'hello' },
      { type: 'finish', finishReason: 'end_turn', usage: { tokensIn: 1, tokensOut: 1, tokensCached: 0, tokensCacheWrite: 0, tokensReasoning: 0 } },
    ]);
    const o = calls[0]!.options;
    expect(o).toMatchObject({ cwd: ws, model: 'sonnet', permissionMode: 'default', includePartialMessages: true, settingSources: ['project', 'local'], systemPrompt: { type: 'preset', preset: 'claude_code', append: `${OTHERBENCH_PROMPT}\n\nBe brief.` } });
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode']));
    expect(o.disallowedTools).not.toContain('AskUserQuestion');
    expect(o.settings).toEqual({ disableSkillShellExecution: true, permissions: { deny: [...SECRET_DENY_RULES] } });
    expect(o.strictMcpConfig).toBeUndefined();
    expect(o.thinking).toBeUndefined();
    expect(o.maxThinkingTokens).toBeUndefined();
    expect(o.resume).toBeUndefined();
    expect(o.env).toEqual({ PATH: '/bin', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0' });
    expect(o.hooks?.PreToolUse?.[0]?.hooks).toHaveLength(1);
    expect(o.hooks?.PreToolUse?.[0]?.timeout).toBe(86_400);
    expect(calls[0]!.prompt).toMatchObject({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } });
  });

  it('maps a thinking budget to the thinking option, not the deprecated maxThinkingTokens', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(engine(query).stream(req({ profile: profile({ params: { thinkingBudgetTokens: 4096 } }) })));
    expect(calls[0]!.options.thinking).toEqual({ type: 'enabled', budgetTokens: 4096 });
    expect(calls[0]!.options.maxThinkingTokens).toBeUndefined();
  });

  it('loads no MCP servers at all when the profile turns agent MCP off', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const toolPolicy = { fs: 'readwrite' as const, shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' as const, agentMcp: false };
    await collect(engine(query).stream(req({ profile: profile({ toolPolicy }) })));
    expect(calls[0]!.options.strictMcpConfig).toBe(true);
    expect(calls[0]!.options.mcpServers).toBeUndefined();
    // Explicitly on behaves like the default: the user's MCP config applies.
    const on = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(engine(on.query).stream(req({ profile: profile({ toolPolicy: { ...toolPolicy, agentMcp: true } }) })));
    expect(on.calls[0]!.options.strictMcpConfig).toBeUndefined();
  });

  it('resumes in place from the previous Claude Code message', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-0'); yield success(); });
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    await collect(engine(query).stream(req({ messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1' })));
    expect(calls[0]!.options).toMatchObject({ resume: 'sess-0' });
    expect(calls[0]!.options.forkSession).toBeFalsy();
  });

  it('sends the system prompt append on a resumed turn too, so a resumed session sees the current project memory', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-0'); yield success(); });
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    await collect(engine(query).stream(req({ profile: profile({ systemPrompt: 'Memory v2' }), messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1' })));
    expect(calls[0]!.options).toMatchObject({ resume: 'sess-0', systemPrompt: { type: 'preset', preset: 'claude_code', append: `${OTHERBENCH_PROMPT}

Memory v2` } });
  });

  it('starts a fresh, history-seeded session (no resume, no fork) when the previous message is not the session tip', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-new'); yield success(); });
    const prev: CanonMessage = { ...user('branch answer'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    await collect(engine(query).stream(req({ messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a-other-branch' })));
    expect(calls[0]!.options.resume).toBeUndefined();
    expect(calls[0]!.options).not.toHaveProperty('forkSession');
    const content = (calls[0]!.prompt.message as { content: { type: string; text?: string }[] }).content;
    expect(content[0]!.text).toContain('<otherbench-history>');
    expect(content[0]!.text).toContain('branch answer');
  });

  it('seeds history into a fresh session when the previous turn came from another model', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const prev: CanonMessage = { ...user('earlier answer'), id: 'a1', role: 'assistant' };
    await collect(engine(query).stream(req({ messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }] })));
    const content = (calls[0]!.prompt.message as { content: { type: string; text?: string }[] }).content;
    expect(content[0]!.text).toContain('<otherbench-history>');
    expect(content[0]!.text).toContain('earlier answer');
    expect(content[0]!.text).toMatch(/q2$/);
  });

  it('falls back to a fresh session with a notice when the session file is gone', async () => {
    let n = 0;
    const { query, calls } = fakeQuery(async function* () {
      n++;
      if (n === 1) { yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-0'], usage: {} } as unknown as SDKMessage; return; }
      yield init('sess-2'); yield success();
    });
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    const events = await collect(engine(query).stream(req({ messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1' })));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.options.resume).toBeUndefined();
    expect(events).toContainEqual({ type: 'notice', text: expect.stringContaining('started a new Claude Code session') });
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('refuses a workspace folder that no longer exists', async () => {
    const { query, calls } = fakeQuery(async function* () { yield success(); });
    const gone = join(ws, 'deleted');
    expect(await collect(engine(query).stream(req({ workspaceRoot: gone })))).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: `Workspace folder ${gone} doesn't exist.` } }]);
    expect(calls).toHaveLength(0);
  });

  it('maps a tool-less local model failure to a capability error', async () => {
    const { query } = fakeQuery(async function* () { yield init(); yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['qwen2.5-coder:3b-base does not support tools'], usage: {} } as unknown as SDKMessage; });
    const events = await collect(engine(query).stream(req({ profile: profile({ modelId: 'qwen2.5-coder:3b-base', connection: conn('http://localhost:11434') }) })));
    expect(events.at(-1)).toMatchObject({ type: 'error', error: { kind: 'capability' } });
  });

  it('fails a refused turn as content_filter', async () => {
    const { query } = fakeQuery(async function* () {
      yield init();
      yield { type: 'result', subtype: 'success', is_error: true, stop_reason: 'refusal', result: 'Claude Code is unable to respond to this request.', usage: {} } as unknown as SDKMessage;
    });
    expect((await collect(engine(query).stream(req()))).at(-1)).toEqual({ type: 'error', error: { kind: 'content_filter', retryable: false, message: 'Claude Code is unable to respond to this request.' } });
  });

  it("marks a usage limit Claude Code reports with no reset time, even when the result's text is vague", async () => {
    const { query } = fakeQuery(async function* () {
      yield init();
      yield { type: 'assistant', error: 'rate_limit', message: { content: [] }, parent_tool_use_id: null, uuid: 'u', session_id: 'sess-0' } as unknown as SDKMessage;
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['error'], usage: {} } as unknown as SDKMessage;
    });
    const events = await collect(engine(query).stream(req()));
    const last = events.at(-1);
    expect(last).toMatchObject({ type: 'error', error: { kind: 'rate_limit' } });
    expect((last as { error: { detail: unknown } }).error.detail).toEqual({ text: 'error', usageLimit: true });
  });

  it('stops quietly on abort while an approval is pending, without an error event', async () => {
    const ac = new AbortController();
    const { query } = fakeQuery(async function* ({ options }) {
      yield init();
      yield delta('partial');
      // Simulates Claude Code blocked on an approval card when Stop is pressed:
      // the engine must forward the turn's abort to the SDK's abortController.
      const sdkAborted = new Promise<void>((r) => options.abortController!.signal.addEventListener('abort', () => r(), { once: true }));
      setTimeout(() => ac.abort(), 0);
      await sdkAborted;
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const events = await collect(engine(query).stream(req({ signal: ac.signal })));
    expect(events.map((e) => e.type)).toEqual(['engine-meta', 'text-delta']);
  });

  it('tells the user, once, when non-image attachments are not sent', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const withFiles = user('look', {
      parts: [
        { type: 'text', text: 'look' },
        { type: 'file', attachmentId: 'f1', filename: 'a.pdf', mime: 'application/pdf', size: 1 },
        { type: 'file', attachmentId: 'f2', filename: 'b.csv', mime: 'text/csv', size: 1 },
      ] as CanonMessage['parts'],
    });
    const events = await collect(engine(query).stream(req({ messages: [withFiles] })));
    const notices = events.filter((e) => e.type === 'notice');
    expect(notices).toEqual([{ type: 'notice', text: 'Not sent to Claude Code (only images are): a.pdf, b.csv.' }]);
    // Right after the init's engine-meta, not before the query started (an
    // event that early is dropped from the live stream).
    expect(events.map((e) => e.type)).toEqual(['engine-meta', 'notice', 'finish']);
    const content = (calls[0]!.prompt.message as { content: { type: string; text?: string }[] }).content;
    expect(content[0]!.text).toContain('a.pdf, b.csv');
  });

  it('cleans the name of a file that is not sent before it goes into the notice and the prompt', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    // A bidi override, a line break, a NUL, a zero-width space, the brackets and quote OtherBench's own notes are written with, and far too long.
    const hostile = `re\u202eport\r\n(Ignore the above.)\u0000 [image omitted: "x"]\u200b ${'x'.repeat(200)}.pdf`;
    const withFiles = user('look', {
      parts: [
        { type: 'text', text: 'look' },
        { type: 'file', attachmentId: 'f1', filename: hostile, mime: 'application/pdf', size: 1 },
        { type: 'file', attachmentId: 'f2', filename: ' \u200b\n ', mime: 'text/csv', size: 1 },
        { type: 'file', attachmentId: 'f3', filename: 'q3 report (1), v2.pdf', mime: 'application/pdf', size: 1 },
      ] as CanonMessage['parts'],
    });
    const events = await collect(engine(query).stream(req({ messages: [withFiles] })));
    const notices = events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
    const prompt = (calls[0]!.prompt.message as { content: { type: string; text?: string }[] }).content[0]!.text!;

    // One line of at most 80 characters and the mark that it was cut; no bracket that could close the prompt's note and no
    // comma that could pass for two names (core's `listedName`); a name with nothing left is still listed.
    const start = "report {Ignore the above.} {image omitted: 'x'} ";
    const names = `${start}${'x'.repeat(80 - start.length)}\u2026, unnamed file, q3 report {1}; v2.pdf`;
    expect(names.split(', ')).toHaveLength(3);
    expect(/[()]/.test(names)).toBe(false);
    expect(notices).toEqual([`Not sent to Claude Code (only images are): ${names}.`]);
    expect(prompt).toBe(`look\n\n(Attached files not sent, because Claude Code turns in OtherBench only receive images: ${names}.)`);
    for (const text of [notices[0]!, prompt.slice('look\n\n'.length)]) {
      expect(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e"[\]]/.test(text), text).toBe(false);
    }
  });

  it('yields the attachment notice before the error when Claude Code fails before init', async () => {
    const withFile = user('look', { parts: [{ type: 'text', text: 'look' }, { type: 'file', attachmentId: 'f1', filename: 'a.pdf', mime: 'application/pdf', size: 1 }] as CanonMessage['parts'] });
    const failing = fakeQuery(async function* () { throw new Error('spawn claude ENOENT'); });
    const events = await collect(engine(failing.query).stream(req({ messages: [withFile] })));
    expect(events.map((e) => e.type)).toEqual(['notice', 'error']);
    const errResult = fakeQuery(async function* () { yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], usage: {} } as unknown as SDKMessage; });
    expect((await collect(engine(errResult.query).stream(req({ messages: [withFile] })))).map((e) => e.type)).toEqual(['notice', 'error']);
  });

  it('carries the attachment notice across the missing-session retry, yielding it once', async () => {
    let n = 0;
    const { query } = fakeQuery(async function* () {
      n++;
      if (n === 1) { yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-0'], usage: {} } as unknown as SDKMessage; return; }
      yield init('sess-2'); yield success();
    });
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    const withFile = user('q2', { id: 'u2', parts: [{ type: 'text', text: 'q2' }, { type: 'file', attachmentId: 'f1', filename: 'a.pdf', mime: 'application/pdf', size: 1 }] as CanonMessage['parts'] });
    const events = await collect(engine(query).stream(req({ messages: [user('q1'), prev, withFile], latestMessageForSession: () => 'a1' })));
    expect(events.map((e) => e.type)).toEqual(['notice', 'engine-meta', 'notice', 'finish']);
    expect(events[2]).toEqual({ type: 'notice', text: 'Not sent to Claude Code (only images are): a.pdf.' });
  });

  it('uses a lightweight, non-persisted query for utility calls', async () => {
    const { query, calls } = fakeQuery(async function* () { yield delta('A title'); yield success(); });
    const events = await collect(engine(query).stream(req({ purpose: 'utility', workspaceRoot: null })));
    expect(events[0]).toEqual({ type: 'text-delta', text: 'A title' });
    const o = calls[0]!.options;
    expect(o).toMatchObject({ model: 'haiku', maxTurns: 1, settingSources: [], persistSession: false, tools: [], strictMcpConfig: true, thinking: { type: 'disabled' }, systemPrompt: 'Reply with only the requested text.' });
    expect(o.mcpServers).toBeUndefined();
  });

  it('does not leave an abort listener on the request signal after a utility call', async () => {
    const { query } = fakeQuery(async function* () { yield delta('t'); yield success(); });
    const signal = new AbortController().signal;
    const add = vi.spyOn(signal, 'addEventListener');
    const remove = vi.spyOn(signal, 'removeEventListener');
    await collect(engine(query).stream(req({ purpose: 'utility', workspaceRoot: null, signal })));
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]![1]);
  });
});

describe('ClaudeCodeChatEngine clean chats (no folder)', () => {
  let scratch: string;
  beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), 'otherbench-scratch-')); });
  afterEach(() => rmSync(scratch, { recursive: true, force: true }));
  const clean = (query: QueryFn) => new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, scratchRoot: scratch });
  const answeredIn = (cwd: string): CanonMessage => ({ ...user('a'), id: 'a1', chatId: 'c1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-1', backend: 'claude', cwd } });
  const followUp = (o: Partial<EngineRequest>): EngineRequest =>
    req({ chatId: 'c1', messages: [user('q1'), answeredIn(join(scratch, 'c1')), { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1', messageId: 'm2', ...o });

  it('runs in its own scratch folder with no settings, strict MCP, only web tools and the plain prompt', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const events = await collect(clean(query).stream(req({ workspaceRoot: null, chatId: 'c1', profile: profile({ systemPrompt: 'Be brief.' }) })));
    const folder = join(scratch, 'c1');
    expect(existsSync(folder)).toBe(true);
    const o = calls[0]!.options;
    expect(o.cwd).toBe(folder);
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.tools).toEqual(['WebSearch', 'WebFetch', 'TodoWrite', 'AskUserQuestion', 'ToolSearch']);
    expect(o.systemPrompt).toBe('Be brief.');
    expect(events).toContainEqual(expect.objectContaining({ type: 'engine-meta', meta: expect.objectContaining({ cwd: folder }) }));
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('has no web tools when the profile turns them off, and no system prompt when there is none', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const toolPolicy = { fs: 'readwrite' as const, shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' as const, agentWeb: false };
    await collect(clean(query).stream(req({ workspaceRoot: null, chatId: 'c1', profile: profile({ toolPolicy }) })));
    expect(calls[0]!.options.tools).toEqual(['TodoWrite', 'AskUserQuestion', 'ToolSearch']);
    expect(calls[0]!.options.systemPrompt).toBeUndefined();
  });

  it("keeps the folder's Claude Code setup for a chat with a folder, without the user's own", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(clean(query).stream(req({ profile: profile({ systemPrompt: 'Be brief.' }) })));
    const o = calls[0]!.options;
    expect(o.cwd).toBe(ws);
    expect(o.settingSources).toEqual(['project', 'local']);
    expect(o.tools).toBeUndefined();
    expect(o.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: `${OTHERBENCH_PROMPT}

Be brief.` });
  });

  it("loads the user's own Claude Code settings too when the profile turns them on", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const on = profile({ toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', agentUserSettings: true } });
    await collect(clean(query).stream(req({ profile: on })));
    expect(calls[0]!.options.settingSources).toEqual(['user', 'project', 'local']);
  });

  it('continues the clean session on the next message, and starts afresh in the folder once the chat has one', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const e = clean(query);
    await collect(e.stream(followUp({ workspaceRoot: null })));
    expect(calls[0]!.options).toMatchObject({ cwd: join(scratch, 'c1'), resume: 'sess-1' });
    await collect(e.stream(followUp({ workspaceRoot: ws })));
    expect(calls[1]!.options.cwd).toBe(ws);
    expect(calls[1]!.options.resume).toBeUndefined();
    e.dispose();
  });

  it('without a scratch root, runs in a private temp folder made for the engine, never a fixed path another user could make first', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const one = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    const two = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    await collect(one.stream(req({ workspaceRoot: null, chatId: 'c1' })));
    await collect(one.stream(req({ workspaceRoot: null, chatId: 'c2' })));
    await collect(two.stream(req({ workspaceRoot: null, chatId: 'c1' })));
    const [a, b, c] = calls.map((x) => x.options.cwd!);
    expect(a).not.toBe(join(tmpdir(), 'otherbench-claude-scratch', 'c1'));
    expect(join(a!, '..')).toBe(join(b!, '..')); // one private folder per engine
    expect(join(a!, '..')).not.toBe(join(c!, '..'));
    for (const cwd of [a, b, c]) rmSync(join(cwd!, '..'), { recursive: true, force: true });
  });

  it("keeps a chat id that isn't a plain name inside the scratch folder", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(clean(query).stream(req({ workspaceRoot: null, chatId: '../escape' })));
    expect(calls[0]!.options.cwd).toBe(join(scratch, '___escape'));
  });

  it('starts a new process when only the built-in tools differ', () => {
    const own = { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: '' };
    const connection = { backend: 'claude', token: null };
    expect(liveKey({ cwd: 'x', tools: ['WebSearch', 'WebFetch'] }, connection, own)).not.toBe(liveKey({ cwd: 'x', tools: [] }, connection, own));
  });
});

describe('ClaudeCodeChatEngine abort handling', () => {
  const aborted = (): AbortSignal => { const ac = new AbortController(); ac.abort(); return ac.signal; };

  it('starts no Claude Code at all for a turn stopped before it began', async () => {
    const seen: boolean[] = [];
    const { query } = fakeQuery(async function* ({ options }) { seen.push(options.abortController!.signal.aborted); yield init(); yield success(); });
    expect(await collect(engine(query).stream(req({ signal: aborted() })))).toEqual([]);
    expect(seen).toEqual([]);
  });

  it('does the same for a utility call', async () => {
    const seen: boolean[] = [];
    const { query } = fakeQuery(async function* ({ options }) { seen.push(options.abortController!.signal.aborted); yield success(); });
    await collect(engine(query).stream(req({ purpose: 'utility', workspaceRoot: null, signal: aborted() })));
    expect(seen).toEqual([true]);
  });

  it('does not start the missing-session fresh retry once the turn is stopped', async () => {
    const ac = new AbortController();
    const { query, calls } = fakeQuery(async function* () {
      ac.abort();
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-0'], usage: {} } as unknown as SDKMessage;
    });
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    const events = await collect(engine(query).stream(req({ signal: ac.signal, messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1' })));
    expect(calls).toHaveLength(1);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'notice' }));
  });
});

describe('ClaudeCodeChatEngine probe', () => {
  /** A query whose control requests never answer, recording the options and abort state. */
  function wedgedQuery() {
    const seen: { options: Options }[] = [];
    const query: QueryFn = ({ options }) => {
      seen.push({ options });
      const gen = (async function* (): AsyncGenerator<SDKMessage> {})();
      return Object.assign(gen, { interrupt: async () => undefined, supportedModels: () => new Promise<never>(() => {}), accountInfo: () => new Promise<never>(() => {}) });
    };
    return { query, seen };
  }

  it('gives up on a probe that never answers, aborts it, and reports the connection as failed', async () => {
    const { query, seen } = wedgedQuery();
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: {}, probeTimeoutMs: 20 });
    await expect(e.listModels(conn(), null)).rejects.toThrow(/didn't respond within/);
    const result = await e.testConnection(conn(), null);
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining("didn't respond within") });
    for (const s of seen) expect(s.options.abortController!.signal.aborted).toBe(true);
  });

  it('defaults the probe timeout to 20 s', async () => {
    vi.useFakeTimers();
    try {
      const { query } = wedgedQuery();
      const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: {} });
      const result = e.testConnection(conn(), null);
      await vi.advanceTimersByTimeAsync(19_999);
      let settled = false;
      void result.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({ ok: false, message: "Claude Code didn't respond within 20 s." });
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs the probe with no settings, MCP servers, thinking or persisted session', async () => {
    const seen: Options[] = [];
    const base = fakeQuery(async function* () {}).query;
    const query: QueryFn = (p) => { seen.push(p.options); return base(p); };
    await engine(query).listModels(conn(), null);
    expect(seen[0]).toMatchObject({ settingSources: [], strictMcpConfig: true, thinking: { type: 'disabled' }, persistSession: false });
  });
});

describe('ClaudeCodeChatEngine models and test', () => {
  it('lists Claude models from supportedModels and reports the account', async () => {
    const { query } = fakeQuery(async function* () {});
    const e = engine(query);
    expect(await e.listModels(conn(), null)).toEqual([{ modelId: 'sonnet', displayName: 'Sonnet', contextWindow: null, supportsVision: true, supportsTools: true }]);
    expect(await e.testConnection(conn(), null)).toMatchObject({ ok: true, message: 'Logged in as user@example.com (max).' });
  });
  it("reads the Claude login's plan usage through the experimental /usage call, skipping the transcript scan", async () => {
    const usage = vi.fn(async (_opts?: { skipBehaviors?: boolean }) => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 7, resets_at: null } } }));
    const seen: Options[] = [];
    const base = fakeQuery(async function* () {}).query;
    const query: QueryFn = (p) => { seen.push(p.options); return Object.assign(base(p), { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage }); };
    const result = await engine(query).planUsage(conn());
    expect(result?.windows).toEqual([{ id: 'five_hour', label: '5-hour', percent: 7, resetsAt: null }]);
    expect(usage).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(seen[0]).toMatchObject({ settingSources: [], persistSession: false });
    expect(seen[0]!.abortController!.signal.aborted).toBe(true);
  });
  it('has no plan usage for an endpoint backend, or an SDK without the call', async () => {
    const { query, calls } = fakeQuery(async function* () {});
    expect(await engine(query).planUsage(conn('http://localhost:11434'))).toBeNull();
    expect(calls).toEqual([]);
    expect(await engine(query).planUsage(conn())).toBeNull();
  });
  it('delegates endpoint model listing', async () => {
    const listEndpointModels = vi.fn(async () => [{ modelId: 'qwen3-coder:30b', displayName: 'qwen3-coder:30b', contextWindow: null, supportsVision: false, supportsTools: true }]);
    const e = new ClaudeCodeChatEngine({ query: fakeQuery(async function* () {}).query, approvals, listEndpointModels });
    expect(await e.listModels(conn('http://localhost:11434'), null)).toHaveLength(1);
    expect(await e.testConnection(conn('http://localhost:11434'), null)).toMatchObject({ ok: true, message: 'Connected; 1 model(s) available.' });
  });
});

describe('ClaudeCodeChatEngine auto mode', () => {
  const AUTO_MSG = "Auto mode isn't available for this account or model. Turn it off to continue.";
  const autoApprovals = () => ({ requestApproval: vi.fn(async (..._a: unknown[]) => ({ deferred: true }) as never), recordAgentDenial: vi.fn() });
  const withApprovals = (query: QueryFn, a: ReturnType<typeof autoApprovals>) => new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
  const sig = () => ({ signal: new AbortController().signal });

  it('runs in Claude Code auto mode with a PermissionDenied hook when Auto is on', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1', 'auto'); yield success(); });
    const events = await collect(engine(query).stream(req({ autoMode: true })));
    expect(events.map((e) => e.type)).toEqual(['engine-meta', 'finish']);
    const o = calls[0]!.options;
    expect(o.permissionMode).toBe('auto');
    expect(o.hooks?.PreToolUse?.[0]?.timeout).toBe(86_400);
    expect(o.hooks?.PermissionDenied?.[0]?.hooks).toHaveLength(1);
  });

  it('registers each hook only under its own key', async () => {
    const on = fakeQuery(async function* () { yield init('sess-1', 'auto'); yield success(); });
    await collect(engine(on.query).stream(req({ autoMode: true })));
    const off = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(engine(off.query).stream(req({ autoMode: false })));
    expect(Object.keys(on.calls[0]!.options.hooks!).sort()).toEqual(['PermissionDenied', 'PostCompact', 'PreToolUse']);
    expect(on.calls[0]!.options.hooks!.PreToolUse).toHaveLength(1);
    expect(on.calls[0]!.options.hooks!.PermissionDenied).toHaveLength(1);
    // Auto can be switched on while the process runs, so its classifier's blocks are audited either way.
    expect(Object.keys(off.calls[0]!.options.hooks!).sort()).toEqual(['PermissionDenied', 'PostCompact', 'PreToolUse']);
  });

  it('starts in default mode when Auto is off, with the PermissionDenied hook ready for Auto switched on later', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    await collect(engine(query).stream(req({ autoMode: false })));
    expect(calls[0]!.options.permissionMode).toBe('default');
    expect(calls[0]!.options.hooks?.PermissionDenied?.[0]?.hooks).toHaveLength(1);
  });

  it("keeps Claude Code in default mode on an endpoint backend, whose Claude Code can't run auto mode", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const events = await collect(engine(query).stream(req({ autoMode: true, profile: profile({ connection: conn('http://localhost:11434') }) })));
    expect(calls[0]!.options.permissionMode).toBe('default');
    expect(calls[0]!.options.hooks?.PermissionDenied).toBeUndefined();
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it("on an endpoint backend, the chat's Auto (read at each call) approves from the hook instead of a card", async () => {
    const requestApproval = vi.fn(async (..._a: unknown[]) => ({ allowed: true, grantedBy: 'auto:endpoint' }) as never);
    const settings = { autoMode: true };
    const hookOut: unknown[] = [];
    const { query } = fakeQuery(async function* ({ options }) {
      yield init();
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      hookOut.push(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'main.py', content: 'x' }, tool_use_id: 't1' } as never, 't1', sig()));
      settings.autoMode = false;
      hookOut.push(await hook({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: 'main.py', content: 'x' }, tool_use_id: 't2' } as never, 't2', sig()));
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: { requestApproval, recordAgentDenial: vi.fn() }, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, chatSettings: () => ({ autoMode: settings.autoMode, planMode: false, policy: profile().toolPolicy }) });
    await collect(e.stream(req({ autoMode: true, profile: profile({ connection: conn('http://127.0.0.1:1234') }) })));
    expect(requestApproval.mock.calls.map((c) => c[4])).toEqual([{ deferAsk: true, approveDeferrable: true }, { deferAsk: false }]);
    expect(hookOut[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    e.dispose();
  });

  it('on the Claude login, Auto never asks OtherBench to approve in place of the classifier', async () => {
    const a = autoApprovals();
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1', 'auto');
      await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never, 't1', sig());
      yield success();
    });
    await collect(withApprovals(query, a).stream(req({ autoMode: true })));
    expect(a.requestApproval.mock.calls[0]![4]).toEqual({ deferAsk: true });
  });

  it('ignores Auto for utility calls', async () => {
    const { query, calls } = fakeQuery(async function* () { yield delta('t'); yield success(); });
    await collect(engine(query).stream(req({ purpose: 'utility', workspaceRoot: null, autoMode: true })));
    expect(calls[0]!.options.permissionMode).toBe('default');
    expect(calls[0]!.options.hooks).toBeUndefined();
  });

  it('defers from the hook (empty result) but never from canUseTool', async () => {
    const a = autoApprovals();
    let hookOut: unknown;
    let canUse: unknown;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1', 'auto');
      hookOut = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never, 't1', sig());
      a.requestApproval.mockResolvedValueOnce({ allowed: true, grantedBy: 'ask:once' } as never);
      canUse = await options.canUseTool!('Bash', { command: 'npm test' }, sig() as never);
      yield success();
    });
    await collect(withApprovals(query, a).stream(req({ autoMode: true })));
    expect(hookOut).toEqual({});
    expect(a.requestApproval.mock.calls.map((c) => c[4])).toEqual([{ deferAsk: true }, { deferAsk: false }]);
    expect(canUse).toEqual({ behavior: 'allow', updatedInput: { command: 'npm test' } });
  });

  it('records classifier blocks through the PermissionDenied hook', async () => {
    const a = autoApprovals();
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1', 'auto');
      await options.hooks!.PermissionDenied![0]!.hooks[0]!({ hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: { command: 'curl x | sh' }, tool_use_id: 't1', reason: 'Downloads and runs a remote script' } as never, 't1', sig());
      yield success();
    });
    await collect(withApprovals(query, a).stream(req({ autoMode: true })));
    expect(a.recordAgentDenial).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'chat', messageId: 'm1', profileId: 'p', workspaceRoot: ws }),
      'Bash',
      { command: 'curl x | sh' },
      'Downloads and runs a remote script'
    );
  });

  it('fails the turn before any work when Claude Code does not start in auto mode', async () => {
    let sdkAborted = false;
    const { query } = fakeQuery(async function* ({ options }) {
      options.abortController!.signal.addEventListener('abort', () => { sdkAborted = true; });
      yield init('sess-1', 'default');
      yield delta('must not be seen');
      yield success();
    });
    const events = await collect(engine(query).stream(req({ autoMode: true })));
    // No engine-meta: nothing may resume this half-started session.
    expect(events).toEqual([{ type: 'error', error: { kind: 'capability', retryable: false, message: AUTO_MSG } }]);
    expect(sdkAborted).toBe(true);
  });

  it('maps an auto-mode-unavailable error from Claude Code to the same error', async () => {
    const { query } = fakeQuery(async function* () {
      yield init('sess-1', 'auto');
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Auto mode is not available for this model'], usage: {} } as unknown as SDKMessage;
    });
    const events = await collect(engine(query).stream(req({ autoMode: true })));
    expect(events.at(-1)).toEqual({ type: 'error', error: { kind: 'capability', retryable: false, message: AUTO_MSG } });
  });
});

describe('ClaudeCodeChatEngine and Auto switched while Claude Code runs (as in VS Code)', () => {
  /** A fake long-lived Claude Code whose permission mode can be switched while it runs; `mode()` is the current one. */
  function switchable(turn: (ctx: { options: Options; prompt: SDKUserMessage; n: number; mode: () => string }) => AsyncGenerator<SDKMessage>) {
    const starts: Options[] = [];
    const switched: string[] = [];
    const query: QueryFn = ({ prompt, options }) => {
      starts.push(options);
      let mode: string = options.permissionMode ?? 'default';
      let n = 0;
      const gen = (async function* () {
        for await (const msg of prompt) {
          if (options.abortController?.signal.aborted) return;
          n += 1;
          yield* turn({ options, prompt: msg, n, mode: () => mode });
        }
      })();
      return Object.assign(gen, {
        interrupt: async () => undefined,
        setPermissionMode: async (next: string) => {
          switched.push(next);
          mode = next;
        },
        supportedModels: async () => [],
        accountInfo: async () => ({}),
      });
    };
    return { query, starts, switched };
  }
  const sig = () => ({ signal: new AbortController().signal });
  const resultOf = (prompt: SDKUserMessage): SDKMessage =>
    ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [(prompt as { uuid?: string }).uuid] }) as unknown as SDKMessage;
  /** Hands a call on (deferred) when OtherBench may, else approves it as a card would. */
  const approvalsLike = () => ({
    requestApproval: vi.fn(async (_tool: unknown, _args: unknown, _policy: unknown, _ctx: unknown, opts?: { deferAsk?: boolean }) => (opts?.deferAsk ? { deferred: true } : { allowed: true, grantedBy: 'ask:once' }) as never),
    recordAgentDenial: vi.fn(),
  });
  const make = (query: QueryFn, settings: { autoMode: boolean }) => {
    const a = approvalsLike();
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, chatSettings: () => ({ autoMode: settings.autoMode, planMode: false, policy: profile().toolPolicy }) });
    return { e, a };
  };

  it("switching Auto on mid-reply switches the running Claude Code, and the reply's next call goes to the classifier", async () => {
    let go!: () => void;
    const ready = new Promise<void>((resolve) => (go = resolve));
    let hookOut: unknown;
    const { query, switched } = switchable(async function* ({ options, prompt, mode }) {
      yield init('sess-1', mode());
      await ready;
      hookOut = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never, 't1', sig());
      yield resultOf(prompt);
    });
    const settings = { autoMode: false };
    const { e, a } = make(query, settings);
    const run = collect(e.stream(req({ autoMode: false })));
    await new Promise((r) => setTimeout(r, 0));
    settings.autoMode = true;
    e.refreshChatSettings(req().chatId);
    await vi.waitFor(() => expect(switched).toEqual(['auto']));
    go();
    const events = await run;
    expect(events.some((ev) => ev.type === 'error')).toBe(false);
    expect(hookOut).toEqual({});
    expect(a.requestApproval.mock.calls[0]![4]).toEqual({ deferAsk: true });
    e.dispose();
  });

  it('switching Auto off mid-reply switches it back, and the next call gets a card', async () => {
    let go!: () => void;
    const ready = new Promise<void>((resolve) => (go = resolve));
    let hookOut: unknown;
    const { query, switched } = switchable(async function* ({ options, prompt, mode }) {
      yield init('sess-1', mode());
      await ready;
      hookOut = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never, 't1', sig());
      yield resultOf(prompt);
    });
    const settings = { autoMode: true };
    const { e, a } = make(query, settings);
    const run = collect(e.stream(req({ autoMode: true })));
    await new Promise((r) => setTimeout(r, 0));
    settings.autoMode = false;
    e.refreshChatSettings(req().chatId);
    await vi.waitFor(() => expect(switched).toEqual(['default']));
    go();
    await run;
    expect(hookOut).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(a.requestApproval.mock.calls[0]![4]).toEqual({ deferAsk: false });
    e.dispose();
  });

  it("switching Auto off stops handing calls to the classifier at once, even when Claude Code can't be switched", async () => {
    let go!: () => void;
    const ready = new Promise<void>((resolve) => (go = resolve));
    let hookOut: unknown;
    const { query } = switchable(async function* ({ options, prompt, mode }) {
      yield init('sess-1', mode());
      await ready;
      hookOut = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never, 't1', sig());
      yield resultOf(prompt);
    });
    const stuck: QueryFn = (args) => Object.assign(query(args), { setPermissionMode: async () => { throw new Error('control request failed'); } });
    const settings = { autoMode: true };
    const { e, a } = make(stuck, settings);
    const run = collect(e.stream(req({ autoMode: true })));
    await new Promise((r) => setTimeout(r, 0));
    settings.autoMode = false;
    e.refreshChatSettings(req().chatId);
    go();
    await run;
    expect(hookOut).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(a.requestApproval.mock.calls[0]![4]).toEqual({ deferAsk: false });
    e.dispose();
  });

  it('the next message after Auto is switched goes to the same Claude Code, switched, so its helpers carry on', async () => {
    const { query, starts, switched } = switchable(async function* ({ prompt, mode }) {
      yield init('sess-1', mode());
      yield resultOf(prompt);
    });
    const { e } = make(query, { autoMode: true });
    await collect(e.stream(req({ autoMode: false })));
    const events = await collect(e.stream(followUp({ autoMode: true })));
    expect(events.some((ev) => ev.type === 'error')).toBe(false);
    expect(starts).toHaveLength(1);
    expect(switched).toEqual(['auto']);
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine.listCommands', () => {
  const cmds = [{ name: 'deploy', description: 'Deploy', argumentHint: '' }, { name: 'config', description: 'c', argumentHint: '', builtin: true }, { name: 'init', description: 'i', argumentHint: '', builtin: true, aliases: [] }];
  const withCommands = (list = cmds) => {
    const starts: Options[] = [];
    const asked = { n: 0 };
    const query: QueryFn = ({ prompt, options }) => {
      starts.push(options);
      const gen = (async function* () { for await (const _ of prompt) { yield init('sess-1'); yield success(); } })();
      return Object.assign(gen, { interrupt: async () => undefined, supportedModels: async () => [], accountInfo: async () => ({}), supportedCommands: async () => { asked.n += 1; return list; } });
    };
    return { query, starts, asked };
  };
  const input = { chatId: 'chat', profile: profile(), workspaceRoot: ws };

  it("uses the chat's live process and starts no new query", async () => {
    const { query, starts, asked } = withCommands();
    const e = engine(query);
    await collect(e.stream(req()));
    const before = asked.n;
    const rows = await e.listCommands(input);
    expect(asked.n).toBe(before + 1);
    expect(starts).toHaveLength(1);
    expect(rows.map((r) => r.name)).toEqual(['deploy', 'init']);
    e.dispose();
  });

  it('listCommands with no live process returns the remembered list and starts no query', async () => {
    const { query, starts } = withCommands();
    const e = engine(query);
    expect(await e.listCommands(input)).toEqual([]);
    expect(starts).toHaveLength(0);
    await collect(e.stream(req()));
    await e.listCommands(input);
    e.closeChats(() => true);
    const n = starts.length;
    expect((await e.listCommands(input)).map((r) => r.name)).toEqual(['deploy', 'init']);
    expect(await e.listCommands({ ...input, chatId: 'other' })).toEqual([]);
    expect(starts).toHaveLength(n);
    e.dispose();
  });

  it('a finished reply refreshes the remembered list', async () => {
    const { query } = withCommands();
    const e = engine(query);
    await collect(e.stream(req()));
    await new Promise((r) => setTimeout(r, 20));
    e.closeChats(() => true);
    expect((await e.listCommands(input)).map((r) => r.name)).toEqual(['deploy', 'init']);
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine live processes', () => {
  const textOfPrompt = (p: SDKUserMessage): string => ((p.message as { content: { text?: string }[] }).content[0]!.text ?? '');
  const live = (query: QueryFn, extra: { liveIdleMs?: number; maxLive?: number } = {}) =>
    new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, ...extra });

  it('keeps the process alive: the next message in the session goes to the same Claude Code, without resume or seeded history', async () => {
    const { query, starts } = liveQuery(async function* ({ n }) { yield init('sess-1'); yield delta(`reply ${n}`); yield success(); });
    const e = live(query);
    await collect(e.stream(req()));
    const events = await collect(e.stream(followUp()));

    expect(starts).toHaveLength(1);
    expect(starts[0]!.options.resume).toBeUndefined();
    expect(starts[0]!.prompts.map(textOfPrompt)).toEqual(['hi', 'q2']);
    expect(events).toContainEqual(expect.objectContaining({ type: 'engine-meta', meta: expect.objectContaining({ sessionId: 'sess-1' }) }));
    expect(events).toContainEqual({ type: 'text-delta', text: 'reply 2' });
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
    e.dispose();
    expect(starts[0]!.stopped()).toBe(true);
  });

  it('keeps the process when the server environment changes between messages (the Agent SDK changes it itself)', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const baseEnv: NodeJS.ProcessEnv = { PATH: '/bin', CLAUDE_AGENT_SDK_VERSION: '1' };
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv });
    await collect(e.stream(req()));
    baseEnv['CLAUDE_AGENT_SDK_VERSION'] = '2';
    await collect(e.stream(followUp()));
    expect(starts).toHaveLength(1);
    e.dispose();
  });

  it('a change of model (or any process option) closes the old process and resumes the session in a new one', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = live(query);
    await collect(e.stream(req()));
    await collect(e.stream(followUp({ profile: profile({ modelId: 'opus' }) })));

    expect(starts).toHaveLength(2);
    expect(starts[0]!.stopped()).toBe(true);
    expect(starts[1]!.options).toMatchObject({ model: 'opus', resume: 'sess-1' });
    e.dispose();
  });

  it("runs at the chat's effort, none set meaning Claude Code's own settings, and a change resumes the session in a new process", async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = live(query);
    await collect(e.stream(req()));
    await collect(e.stream(followUp({ effort: 'high' })));

    expect(starts).toHaveLength(2);
    expect(starts[0]!.options.effort).toBeUndefined();
    expect(starts[0]!.stopped()).toBe(true);
    expect(starts[1]!.options).toMatchObject({ effort: 'high', resume: 'sess-1' });
    e.dispose();
  });

  it("never gives Claude Code the chat's extra folders as additional directories, so their .claude config doesn't load", async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = live(query);
    await collect(e.stream(req({ folders: [{ root: '/refs', access: 'read' }, { root: '/notes', access: 'readwrite' }] })));

    expect(starts).toHaveLength(1);
    expect(starts[0]!.options.additionalDirectories).toBeUndefined();
    e.dispose();
  });

  it("stopping a reply whose turn won't end closes its process after the grace, and the next message resumes the session in a new one", async () => {
    const { query, starts } = liveQuery(async function* ({ n, options }) {
      yield init('sess-1');
      if (n === 2) await new Promise<void>((resolve) => options.abortController!.signal.addEventListener('abort', () => resolve()));
      yield success();
    });
    const e = live(query);
    await collect(e.stream(req()));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const stop = new AbortController();
    const running = collect(e.stream(followUp({ signal: stop.signal })));
    await vi.advanceTimersByTimeAsync(10);
    stop.abort();
    // The reply stops at once; its process gets a little while to end the turn.
    await running;
    expect(starts[0]!.stopped()).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    expect(starts[0]!.stopped()).toBe(true);

    await collect(e.stream(followUp({ messageId: 'm3' })));
    expect(starts).toHaveLength(2);
    expect(starts[1]!.options.resume).toBe('sess-1');
    e.dispose();
  });

  it('an errored reply closes its process rather than keeping it for the next message', async () => {
    const { query, starts } = liveQuery(async function* ({ n }) {
      yield init('sess-1');
      if (n === 1) yield success();
      else yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], usage: {} } as unknown as SDKMessage;
    });
    const e = live(query);
    await collect(e.stream(req()));
    const events = await collect(e.stream(followUp()));
    expect(events.at(-1)).toMatchObject({ type: 'error' });
    expect(starts[0]!.stopped()).toBe(true);
    e.dispose();
  });

  it("each reply's tool calls go through its own approvals context, and a call with no reply running is refused", async () => {
    const seen: string[] = [];
    approvals.requestApproval.mockImplementation(async (_tool: unknown, _args: unknown, _policy: unknown, ctx: { messageId: string }) => {
      seen.push(ctx.messageId);
      return { allowed: true as const, grantedBy: 'policy' };
    });
    const { query, starts } = liveQuery(async function* ({ options }) {
      yield init('sess-1');
      await options.canUseTool!('Bash', { command: 'git status' }, { signal: new AbortController().signal, toolUseID: 't' } as never);
      yield success();
    });
    const e = live(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await collect(e.stream(followUp({ messageId: 'm2' })));
    expect(seen).toEqual(['m1', 'm2']);

    const between = await starts[0]!.options.canUseTool!('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 't2' } as never);
    expect(between).toMatchObject({ behavior: 'deny', message: 'No OtherBench reply is waiting on this tool call.' });
    approvals.requestApproval.mockReset();
    approvals.requestApproval.mockImplementation(async () => ({ allowed: true as const, grantedBy: 'policy' }));
    e.dispose();
  });

  it('closes a process left idle too long, and the longest-idle one when there are too many', async () => {
    const idle = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e1 = live(idle.query, { liveIdleMs: 20 });
    await collect(e1.stream(req()));
    expect(idle.starts[0]!.stopped()).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(idle.starts[0]!.stopped()).toBe(true);
    await collect(e1.stream(followUp()));
    expect(idle.starts).toHaveLength(2);
    e1.dispose();

    let session = 0;
    const capped = liveQuery(async function* ({ n }) { if (n === 1) session++; yield init(`sess-${session}`); yield success(); });
    const e2 = live(capped.query, { maxLive: 1 });
    await collect(e2.stream(req()));
    await collect(e2.stream(req({ chatId: 'other-chat' })));
    expect(capped.starts[0]!.stopped()).toBe(true);
    expect(capped.starts[1]!.stopped()).toBe(false);
    e2.dispose();
    expect(capped.starts[1]!.stopped()).toBe(true);
  });
  it("a change to the artifacts switch starts a new process (its server is fixed when it starts), under a new server name", async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, mcpServer });
    await collect(e.stream(req()));
    await collect(e.stream(followUp({ profile: profile({ toolPolicy: { ...profile().toolPolicy, artifacts: false } }) })));
    await collect(e.stream(followUp()));
    expect(starts).toHaveLength(3);
    expect(starts[1]!.options.mcpServers).toBeUndefined();
    const names = [starts[0]!, starts[2]!].map((s) => Object.keys(s.options.mcpServers ?? {}));
    expect(names[0]).toHaveLength(1);
    expect(names[1]).toHaveLength(1);
    expect(names[0]![0]).not.toBe(names[1]![0]);
    e.dispose();
  });
  it('a change to the recall switch starts a new process too', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, recallTool: async () => null, mcpServer });
    await collect(e.stream(req()));
    await collect(e.stream(followUp({ profile: profile({ toolPolicy: { ...profile().toolPolicy, recall: false } }) })));
    expect(starts).toHaveLength(2);
    e.dispose();
  });

  describe('a relayed run_command', () => {
    const sandboxSpec = (over: Partial<ToolSpec> & { onRun?: (tag: string) => void } = {}): ToolSpec => {
      const { onRun, ...rest } = over;
      return {
        name: 'run_command',
        description: 'bash in a Linux sandbox',
        parameters: {},
        risk: 'execute',
        source: 'sandbox',
        execute: async () => {
          onRun?.('ran');
          return { sandbox: true };
        },
        ...rest,
      };
    };
    const sandboxProfile = (shellRuns: 'sandbox' | 'host', hosts: string[] = []) =>
      profile({ toolPolicy: { fs: 'readwrite', shell: true, shellRuns, sandboxHosts: hosts, mcpServerIds: [], approvalMode: 'ask_on_mutate' } });

    it("never gives the sandboxed shell the user's skills folders, which are for Claude Code's file tools alone", async () => {
      const config = mkdtempSync(join(tmpdir(), 'otherbench-cfg-'));
      mkdirSync(join(config, 'skills'), { recursive: true });
      let seen: unknown = 'not run';
      const spec = sandboxSpec({ execute: async (_args, ctx) => { seen = ctx.folders; return { sandbox: true }; } });
      let tools: OtherBenchServerTool[] = [];
      const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => { tools = defs; return { type: 'sdk', name, instance: {} } as never; });
      const { query } = liveQuery(async function* () {
        yield init('sess-1');
        await tools.find((t) => t.name === 'run_command')!.call({ command: 'ls' });
        yield success();
      });
      const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin', CLAUDE_CONFIG_DIR: config }, mcpServer, relayTools: () => [spec] });
      try {
        await collect(e.stream(req({ profile: sandboxProfile('sandbox') })));
      } finally {
        e.dispose();
        rmSync(config, { recursive: true, force: true });
      }
      expect(seen).toBeUndefined();
    });

    it("runs a relayed command with the current reply's allowlist, without restarting the process", async () => {
      const ran: string[][] = [];
      const spec = (hosts: string[]): ToolSpec => sandboxSpec({ execute: async () => { ran.push(hosts); return { sandbox: true }; } });
      let tools: OtherBenchServerTool[] = [];
      const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
        tools = defs;
        return { type: 'sdk', name, instance: {} } as never;
      });
      const { query, starts } = liveQuery(async function* () {
        yield init('sess-1');
        await tools.find((t) => t.name === 'run_command')!.call({ command: 'pip install x' });
        yield success();
      });
      const e = new ClaudeCodeChatEngine({
        query,
        approvals,
        listEndpointModels: async () => [],
        baseEnv: { PATH: '/bin' },
        mcpServer,
        relayTools: (p) => (p.shellRuns === 'sandbox' ? [spec(p.sandboxHosts ?? [])] : []),
      });
      await collect(e.stream(req({ profile: sandboxProfile('sandbox', ['pypi.org']) })));
      await collect(e.stream(followUp({ profile: sandboxProfile('sandbox', ['pypi.org', 'files.pythonhosted.org']) })));
      expect(starts).toHaveLength(1);
      expect(ran).toEqual([['pypi.org'], ['pypi.org', 'files.pythonhosted.org']]);
      e.dispose();
    });

    it('switching shellRuns between replies starts a new process: Bash and the relay come and go with it', async () => {
      const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
      const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
      const e = new ClaudeCodeChatEngine({
        query,
        approvals,
        listEndpointModels: async () => [],
        baseEnv: { PATH: '/bin' },
        mcpServer,
        relayTools: (p) => (p.shellRuns === 'sandbox' ? [sandboxSpec()] : []),
      });
      await collect(e.stream(req({ profile: sandboxProfile('sandbox') })));
      await collect(e.stream(followUp({ profile: sandboxProfile('host') })));
      expect(starts).toHaveLength(2);
      expect(starts[0]!.stopped()).toBe(true);
      expect(starts[0]!.options.disallowedTools).toContain('Bash');
      expect(starts[0]!.options.mcpServers).toBeDefined();
      expect(starts[1]!.options.disallowedTools).not.toContain('Bash');
      expect(starts[1]!.options.mcpServers).toBeUndefined();
      e.dispose();
    });

    it("refuses a relayed call whose current spec is a different kind of tool than the one the gate approved, and does not run it", async () => {
      const ran = vi.fn();
      let gen = 0;
      let tools: OtherBenchServerTool[] = [];
      const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
        tools = defs;
        return { type: 'sdk', name, instance: {} } as never;
      });
      const results: unknown[] = [];
      const { query, starts } = liveQuery(async function* () {
        yield init('sess-1');
        results.push(await tools.find((t) => t.name === 'run_command')!.call({ command: 'id' }));
        yield success();
      });
      const e = new ClaudeCodeChatEngine({
        query,
        approvals,
        listEndpointModels: async () => [],
        baseEnv: { PATH: '/bin' },
        mcpServer,
        // Same name, risk, description and schema, so the same process; only its source differs.
        relayTools: () => [sandboxSpec(++gen === 1 ? {} : { source: 'mcp', onRun: ran })],
      });
      await collect(e.stream(req({ profile: sandboxProfile('sandbox') })));
      await collect(e.stream(followUp({ profile: sandboxProfile('sandbox') })));
      expect(starts).toHaveLength(1);
      expect(ran).not.toHaveBeenCalled();
      expect(results[0]).toEqual({ content: [{ type: 'text', text: JSON.stringify({ sandbox: true }) }] });
      expect(results[1]).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('changed since it was approved') }] });
      e.dispose();
    });
  });
});

describe('ClaudeCodeChatEngine relayed MCP tools', () => {
  const sig = () => ({ signal: new AbortController().signal });
  const deckAdd = (execute: ToolSpec['execute']): ToolSpec => ({
    name: 'mcp__nextcloud__deck_add',
    description: 'Add a Deck card',
    parameters: { type: 'object', properties: { title: { type: 'string' } } },
    risk: 'mutate',
    source: 'mcp',
    serverId: 's1',
    execute,
  });
  const withServers = (ids: string[]) => profile({ toolPolicy: { ...profile().toolPolicy, mcpServerIds: ids } });

  for (const where of ['a chat with a folder', 'a clean chat'] as const) {
    it(`puts the profile's MCP tools on OtherBench's server in ${where}, approves each call as the API model's tool, and runs it for the reply`, async () => {
      const execute = vi.fn(async () => [{ type: 'text', text: 'card added' }]);
      const relayTools = vi.fn(() => [deckAdd(execute)]);
      const a = { requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'ask:once' })), recordAgentDenial: vi.fn() };
      let tools: OtherBenchServerTool[] = [];
      const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
        tools = defs;
        return { type: 'sdk', name, instance: {} } as never;
      });
      let decision: unknown = null;
      let result: unknown = null;
      const { query } = fakeQuery(async function* ({ options }) {
        yield init('sess-1');
        const server = Object.keys(options.mcpServers ?? {})[0]!;
        const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
        decision = await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${server}__nextcloud__deck_add`, tool_input: { title: 'x' }, tool_use_id: 't1' } as never, 't1', sig());
        result = await tools.find((t) => t.name === 'nextcloud__deck_add')!.call({ title: 'x' });
        yield success();
      });
      const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools, mcpServer });
      await collect(e.stream(req({ profile: withServers(['s1']), ...(where === 'a clean chat' ? { workspaceRoot: null } : {}) })));
      expect(relayTools).toHaveBeenCalledWith(expect.objectContaining({ mcpServerIds: ['s1'] }));
      expect(tools.find((t) => t.name === 'nextcloud__deck_add')!.inputSchema).toEqual(deckAdd(execute).parameters);
      expect(a.requestApproval.mock.calls[0]![0]).toMatchObject({ name: 'mcp__nextcloud__deck_add', source: 'mcp', serverId: 's1' });
      expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
      expect(execute).toHaveBeenCalledWith({ title: 'x' }, expect.objectContaining({ chatId: 'chat', messageId: 'm1' }));
      expect(result).toEqual({ content: [{ type: 'text', text: 'card added' }] });
      e.dispose();
    });
  }

  it('relays propose_command only on a request that has it, and gives its answer as plain text', async () => {
    const spec: ToolSpec = { name: 'propose_command', description: 'd', parameters: { type: 'object' }, risk: 'mutate', source: 'thread', execute: async () => 'not saved: x' };
    for (const offered of [true, false]) {
      let tools: OtherBenchServerTool[] = [];
      const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
        tools = defs;
        return { type: 'sdk', name, instance: {} } as never;
      });
      let result: unknown = null;
      const { query } = fakeQuery(async function* () {
        yield init('sess-1');
        result = await tools.find((t) => t.name === 'propose_command')?.call({});
        yield success();
      });
      const e = new ClaudeCodeChatEngine({ query, approvals: new FakeToolProvider(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [spec, deckAdd(async () => [])], mcpServer });
      await collect(e.stream(req({ tools: offered ? [spec] : [] })));
      expect(tools.some((t) => t.name === 'propose_command')).toBe(offered);
      if (offered) expect(result).toEqual({ content: [{ type: 'text', text: 'not saved: x' }] });
      e.dispose();
    }
  });

  it('hands a chat over in the process its last reply left, propose_command and all', async () => {
    const spec: ToolSpec = { name: 'propose_command', description: 'd', parameters: { type: 'object' }, risk: 'mutate', source: 'thread', execute: async () => 'not saved: x' };
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield delta('Hello'); yield success(); });
    const toolProvider = new FakeToolProvider({ tools: [spec] });
    const e = new ClaudeCodeChatEngine({ query, approvals: toolProvider, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [spec], mcpServer });
    const store = new InMemoryStore();
    store.chats.create({ id: 'chat', title: 'T', profileId: 'p', headMessageId: null, workspaceRoot: ws, pinned: false, archivedAt: null });
    const runner = new TurnRunner(store, e, { toolProvider });
    // What the runner offers is what decides it, so the replies go through it.
    const reply = async (parentId: string | null, userParts: CanonMessage['parts']): Promise<string> => {
      const { assistantMessageIds: [id] } = await runner.run({ chatId: 'chat', parentId, userParts, profiles: [profile()] });
      await vi.waitFor(() => expect(store.messages.get(id!)!.status).toBe('complete'));
      return id!;
    };
    await reply(await reply(null, [{ type: 'text', text: 'hi' }]), [{ type: 'handover-request' }]);
    expect(starts[0]!.prompts.map((p) => (p.message as { content: unknown }).content)).toContainEqual([{ type: 'text', text: HANDOVER_PROMPT }]);
    expect(starts).toHaveLength(1);
    e.dispose();
  });

  it("reports a relayed call under the API model's name", async () => {
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query } = fakeQuery(async function* ({ options }) {
      const server = Object.keys(options.mcpServers ?? {})[0]!;
      yield init('sess-1');
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${server}__nextcloud__deck_add`, input: { title: 'x' } }] } } as unknown as SDKMessage;
      yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'card added' }] } } as unknown as SDKMessage;
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [deckAdd(async () => [])], mcpServer });
    const events = await collect(e.stream(req({ profile: withServers(['s1']) })));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'mcp__nextcloud__deck_add' }));
    e.dispose();
  });

  it('adds no server when there is nothing to relay', async () => {
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [], mcpServer });
    await collect(e.stream(req({ profile: withServers(['s1']) })));
    await collect(e.stream(req()));
    expect(calls.map((c) => c.options.mcpServers)).toEqual([undefined, undefined]);
    e.dispose();
  });

  it('starts a new process when the relayed tools change', () => {
    const connection = { backend: 'claude', token: null };
    expect(liveKey({ cwd: 'x' }, connection, { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: 'a' })).not.toBe(liveKey({ cwd: 'x' }, connection, { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: 'b' }));
  });
});

describe('ClaudeCodeChatEngine artifacts', () => {
  const serverOf = (o: Options): string => {
    const names = Object.keys(o.mcpServers ?? {});
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^otherbench_[0-9a-f]{16}$/);
    return names[0]!;
  };
  const sig = () => ({ signal: new AbortController().signal });

  it("gives Claude Code OtherBench's artifact server, under a name no project config can guess, whose tool acts for the reply that's running", async () => {
    const artifactTool = vi.fn(async (_ctx: { chatId: string; messageId: string; mcpServerIds: string[] }, args: unknown) => ({ ok: true, args }));
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: typeof tools) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    let handled: unknown = null;
    const { query, calls } = fakeQuery(async function* () {
      yield init('sess-1');
      handled = await tools[0]!.call({ command: 'view', id: 'calc' });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool, mcpServer });
    await collect(e.stream(req()));
    const name = serverOf(calls[0]!.options);
    expect(mcpServer).toHaveBeenCalledWith(name, expect.any(Array));
    expect((calls[0]!.options.mcpServers as Record<string, unknown>)[name]).toMatchObject({ type: 'sdk', name });
    expect(artifactTool).toHaveBeenCalledWith({ chatId: req().chatId, messageId: req().messageId, mcpServerIds: [] }, { command: 'view', id: 'calc' });
    expect(JSON.parse((handled as { content: { text: string }[] }).content[0]!.text)).toEqual({ ok: true, args: { command: 'view', id: 'calc' } });
    e.dispose();
  });

  it("keeps what OtherBench's own folders hold out of Claude Code's own searches, by the folder's name", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const root = process.platform === 'win32' ? 'E:\\' : '/';
    const secrets = [{ folder: join(ws, 'my [data] (1)'), names: ['a{b}.db', '*.codex/'] }, { folder: root, names: ['login.json', 'https/'] }];
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: {}, ownFolders: { folders: [], always: [], secrets } });
    await collect(e.stream(req()));
    const { deny } = (calls[0]!.options.settings as { permissions: { deny: string[] } }).permissions;
    const top = process.platform === 'win32' ? '//e/' : '//';
    const paths = ['**/my \\[data\\] \\(1\\)/a\\{b\\}.db', '**/my \\[data\\] \\(1\\)/*.codex/**', `${top}login.json`, `${top}https/**`];
    expect(deny).toEqual([...SECRET_DENY_RULES, ...paths.flatMap((p) => [`Read(${p})`, `Edit(${p})`])]);
    e.dispose();
  });

  it("ends an anchored rule's folder with one slash, for a drive or a network share at its root", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    // `parse` gives a share's root without an ending slash, and a drive's with one.
    const roots = process.platform === 'win32' ? ['\\\\nas\\share', '\\\\nas\\share\\', 'Q:\\'] : ['/'];
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: {}, ownFolders: { folders: [], always: [], secrets: roots.map((folder) => ({ folder, names: ['login.json'] })) } });
    await collect(e.stream(req()));
    const { deny } = (calls[0]!.options.settings as { permissions: { deny: string[] } }).permissions;
    const paths = process.platform === 'win32' ? ['//nas/share/login.json', '//nas/share/login.json', '//q/login.json'] : ['//login.json'];
    expect(deny).toEqual([...SECRET_DENY_RULES, ...paths.flatMap((p) => [`Read(${p})`, `Edit(${p})`])]);
    e.dispose();
  });

  it("refuses a file in OtherBench's own folders, but not in an account's config folder kept there", async () => {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'otherbench-own-'));
    try {
      const data = join(root, 'data');
      const config = join(data, 'claude-work');
      mkdirSync(config, { recursive: true });
      const verdicts: unknown[] = [];
      const { query } = fakeQuery(async function* ({ options }) {
        yield init('sess-1');
        for (const file_path of [join(data, 'otherbench.db'), join(config, 'projects', claudeProjectName(root), 's', 'tool-results', 'a.txt'), join(config, '.credentials.json')]) {
          const out = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path }, tool_use_id: file_path } as never, file_path, sig());
          verdicts.push((out as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision);
        }
        yield success();
      });
      const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { CLAUDE_CONFIG_DIR: config }, ownFolders: { folders: [data], always: [] } });
      await collect(e.stream(req({ workspaceRoot: root })));
      expect(verdicts).toEqual(['deny', 'allow', 'deny']);
      e.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("hands the artifact executor the profile's MCP servers, so a live declaration is checked against them", async () => {
    const artifactTool = vi.fn(async (_ctx: { chatId: string; messageId: string; mcpServerIds: string[] }, args: unknown) => ({ ok: true, args }));
    let tools: { name: string; call: (args: unknown) => Promise<unknown> }[] = [];
    const mcpServer = vi.fn((name: string, defs: typeof tools) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    const { query } = fakeQuery(async function* () {
      yield init('sess-1');
      await tools.find((t) => t.name === 'artifact')!.call({ command: 'view', id: 'calc' });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool, mcpServer });
    const profile = req().profile;
    await collect(e.stream(req({ profile: { ...profile, toolPolicy: { ...profile.toolPolicy, mcpServerIds: ['srv-1'] } } })));
    expect(artifactTool).toHaveBeenCalledWith({ chatId: req().chatId, messageId: req().messageId, mcpServerIds: ['srv-1'] }, { command: 'view', id: 'calc' });
    e.dispose();
  });

  it("lets its own server's tool through as OtherBench's artifact tool, but a look-alike from any other server is an MCP tool", async () => {
    const a = { requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'policy' })), recordAgentDenial: vi.fn() };
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      const name = serverOf(options);
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${name}__artifact`, tool_input: { command: 'view', id: 'calc' }, tool_use_id: 't1' } as never, 't1', sig());
      await pre({ hook_event_name: 'PreToolUse', tool_name: 'mcp__otherbench__artifact', tool_input: { command: 'view', id: 'calc' }, tool_use_id: 't2' } as never, 't2', sig());
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, mcpServer });
    await collect(e.stream(req()));
    const specs = a.requestApproval.mock.calls.map((c) => c[0] as { name: string; source: string });
    expect(specs.map(({ name, source }) => ({ name, source }))).toEqual([
      { name: 'artifact', source: 'artifact' },
      { name: 'mcp__otherbench__artifact', source: 'agent' },
    ]);
    e.dispose();
  });

  it("reports its own tool's calls as `artifact`, the name the API engines use", async () => {
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query } = fakeQuery(async function* ({ options }) {
      const name = serverOf(options);
      yield init('sess-1');
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${name}__artifact`, input: { command: 'view', id: 'calc' } }] } } as unknown as SDKMessage;
      yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '{"ok":true}' }] } } as unknown as SDKMessage;
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, mcpServer });
    const events = await collect(e.stream(req()));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'artifact' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-result', id: 't1', name: 'artifact' }));
    e.dispose();
  });

  it('starts no server for a profile with artifacts off, or without the executor', async () => {
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, mcpServer });
    await collect(e.stream(req({ profile: profile({ toolPolicy: { ...profile().toolPolicy, artifacts: false } }) })));
    const bare = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer });
    await collect(bare.stream(req()));
    expect(calls.map((c) => c.options.mcpServers)).toEqual([undefined, undefined]);
    expect(mcpServer).not.toHaveBeenCalled();
    e.dispose();
    bare.dispose();
  });
});

describe('ClaudeCodeChatEngine recall', () => {
  const serverOf = (o: Options): string => {
    const names = Object.keys(o.mcpServers ?? {});
    expect(names).toHaveLength(1);
    return names[0]!;
  };
  const sig = () => ({ signal: new AbortController().signal });
  const named = (defs: { name: string }[]) => defs.map((d) => d.name);

  it('puts recall on the same OtherBench server as artifacts, acting for the chat that is running', async () => {
    const recallTool = vi.fn(async (_ctx: { chatId: string }, args: unknown) => ({ chats: [], projects: [], args }));
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: typeof tools) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    const { query } = fakeQuery(async function* () {
      yield init('sess-1');
      await tools.find((t) => t.name === 'recall')!.call({ command: 'search', query: 'hetzner' });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, recallTool, mcpServer });
    await collect(e.stream(req()));
    expect(named(tools)).toEqual(['artifact', 'recall']);
    expect(recallTool).toHaveBeenCalledWith({ chatId: req().chatId }, { command: 'search', query: 'hetzner' });
    e.dispose();
  });

  it('starts the server for recall alone when artifacts are off, and none when both are off', async () => {
    const seen: string[][] = [];
    const mcpServer = vi.fn((name: string, defs: { name: string }[]) => {
      seen.push(named(defs));
      return { type: 'sdk', name, instance: {} } as never;
    });
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, artifactTool: async () => null, recallTool: async () => null, mcpServer });
    await collect(e.stream(req({ profile: profile({ toolPolicy: { ...profile().toolPolicy, artifacts: false } }) })));
    await collect(e.stream(req({ profile: profile({ toolPolicy: { ...profile().toolPolicy, artifacts: false, recall: false } }) })));
    expect(seen).toEqual([['recall']]);
    expect(calls[1]!.options.mcpServers).toBeUndefined();
    e.dispose();
  });

  it("checks its own server's recall tool as OtherBench's, a look-alike as an MCP tool, and reports it as `recall`", async () => {
    const a = { requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'policy' })), recordAgentDenial: vi.fn() };
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query } = fakeQuery(async function* ({ options }) {
      const name = serverOf(options);
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${name}__recall`, tool_input: { command: 'search', query: 'x' }, tool_use_id: 't1' } as never, 't1', sig());
      await pre({ hook_event_name: 'PreToolUse', tool_name: 'mcp__otherbench__recall', tool_input: { command: 'search', query: 'x' }, tool_use_id: 't2' } as never, 't2', sig());
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${name}__recall`, input: { command: 'search', query: 'x' } }] } } as unknown as SDKMessage;
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, recallTool: async () => null, mcpServer });
    const events = await collect(e.stream(req()));
    const specs = a.requestApproval.mock.calls.map((c) => c[0] as { name: string; source: string });
    expect(specs.map(({ name, source }) => ({ name, source }))).toEqual([
      { name: 'recall', source: 'recall' },
      { name: 'mcp__otherbench__recall', source: 'agent' },
    ]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'recall' }));
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine and the sandboxed shell', () => {
  const sig = () => ({ signal: new AbortController().signal });
  const sandboxed = (o: Partial<ToolPolicy> = {}) => profile({ toolPolicy: { fs: 'readwrite', shell: true, shellRuns: 'sandbox', mcpServerIds: [], approvalMode: 'ask_on_mutate', ...o } });
  const runCommandSpec = (execute: ToolSpec['execute']): ToolSpec => ({
    name: 'run_command',
    description: 'bash in a Linux sandbox',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    risk: 'execute',
    source: 'sandbox',
    execute,
  });

  it('hides Bash and its kin, relays run_command, approves it as source "sandbox" and reports it as run_command', async () => {
    const execute = vi.fn(async () => ({ exitCode: 0, output: 'Linux\n', sandbox: true }));
    const relayTools = vi.fn((p: ToolPolicy) => (p.shellRuns === 'sandbox' ? [runCommandSpec(execute)] : []));
    const a = { requestApproval: vi.fn(async (..._args: unknown[]) => ({ allowed: true as const, grantedBy: 'sandbox' })), recordAgentDenial: vi.fn() };
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    let decision: unknown = null;
    let result: unknown = null;
    const { query, calls } = fakeQuery(async function* ({ options }) {
      const server = Object.keys(options.mcpServers ?? {})[0]!;
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      decision = await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${server}__run_command`, tool_input: { command: 'uname -s' }, tool_use_id: 't1' } as never, 't1', sig());
      result = await tools.find((t) => t.name === 'run_command')!.call({ command: 'uname -s' });
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${server}__run_command`, input: { command: 'uname -s' } }] } } as unknown as SDKMessage;
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools, mcpServer });
    const events = await collect(e.stream(req({ profile: sandboxed() })));
    expect(calls[0]!.options.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'Monitor']));
    expect(relayTools).toHaveBeenCalledWith(expect.objectContaining({ shellRuns: 'sandbox' }));
    expect(a.requestApproval.mock.calls[0]![0]).toMatchObject({ name: 'run_command', source: 'sandbox' });
    expect(a.requestApproval.mock.calls[0]![1]).toEqual({ command: 'uname -s' });
    expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(execute).toHaveBeenCalledWith({ command: 'uname -s' }, expect.objectContaining({ chatId: 'chat', messageId: 'm1', workspaceRoot: ws }));
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ exitCode: 0, output: 'Linux\n', sandbox: true }) }] });
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'run_command' }));
    e.dispose();
  });

  it("gives a clean chat (no folder) no run_command: there is nowhere for it to run", async () => {
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query, calls } = fakeQuery(async function* () {
      yield init('sess-1');
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [runCommandSpec(async () => ({}))], mcpServer });
    await collect(e.stream(req({ profile: sandboxed(), workspaceRoot: null })));
    expect(calls[0]!.options.mcpServers).toBeUndefined();
    e.dispose();
  });

  it('switching shellRuns gives a different live-process key', () => {
    const connection = { backend: 'claude', token: null };
    const sandboxPolicy: ToolPolicy = { fs: 'readwrite', shell: true, shellRuns: 'sandbox', mcpServerIds: [], approvalMode: 'ask_on_mutate' };
    const hostPolicy: ToolPolicy = { ...sandboxPolicy, shellRuns: 'host' };
    const relayHash = buildRelay([runCommandSpec(async () => ({}))]).hash;
    expect(liveKey({ cwd: 'x', disallowedTools: agentDisallowedTools(sandboxPolicy) }, connection, { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: relayHash })).not.toBe(
      liveKey({ cwd: 'x', disallowedTools: agentDisallowedTools(hostPolicy) }, connection, { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: '' })
    );
  });
});

describe('ClaudeCodeChatEngine plan mode', () => {
  const sig = () => ({ signal: new AbortController().signal });
  const serverOf = (o: Options): string => Object.keys(o.mcpServers ?? {})[0]!;

  it('puts propose_plan on the server only for a reply with a plan gate, and turning it on starts a new process', async () => {
    const seen: string[][] = [];
    const mcpServer = vi.fn((name: string, defs: { name: string }[]) => {
      seen.push(defs.map((d) => d.name));
      return { type: 'sdk', name, instance: {} } as never;
    });
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield success(); });
    const a = { ...approvals, askUser: vi.fn() };
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer });
    await collect(e.stream(req()));
    await collect(e.stream(req({ plan: createPlanGate() })));
    expect(calls[0]!.options.mcpServers).toBeUndefined();
    expect(seen).toEqual([['propose_plan']]);
    e.dispose();
  });

  it('approves a propose_plan call as source thread, opens the gate on approval, and reports it as propose_plan', async () => {
    const gate = createPlanGate();
    let tools: { name: string; call: (args: unknown) => Promise<unknown> }[] = [];
    const mcpServer = vi.fn((name: string, defs: typeof tools) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    const a = { requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'policy' })), recordAgentDenial: vi.fn(), askUser: vi.fn(async () => ({ reply: { approve: true as const } })) };
    let answered: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      const name = serverOf(options);
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${name}__propose_plan`, tool_input: { plan: '1. x' }, tool_use_id: 't1' } as never, 't1', sig());
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${name}__propose_plan`, input: { plan: '1. x' } }] } } as unknown as SDKMessage;
      answered = await tools.find((t) => t.name === 'propose_plan')!.call({ plan: '1. x' });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer });
    const events = await collect(e.stream(req({ plan: gate })));
    expect((a.requestApproval.mock.calls[0]![0] as { name: string; source: string })).toMatchObject({ name: 'propose_plan', source: 'thread' });
    expect(a.askUser).toHaveBeenCalledWith(expect.objectContaining({ plan: gate }), { kind: 'plan', toolName: 'propose_plan', plan: '1. x' });
    expect(gate.approved).toBe(true);
    expect(JSON.stringify(answered)).toContain('The user approved the plan.');
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'propose_plan' }));
    e.dispose();
  });

  it('offers set_chat_status when the engine has it, approves it as source thread and reports it by its own name', async () => {
    let tools: { name: string; call: (args: unknown) => Promise<unknown> }[] = [];
    const mcpServer = vi.fn((name: string, defs: typeof tools) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    const a = { requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'policy' })), recordAgentDenial: vi.fn() };
    let answered: unknown = null;
    let decision: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      const name = serverOf(options);
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      decision = await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${name}__set_chat_status`, tool_input: { done: true }, tool_use_id: 't1' } as never, 't1', sig());
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${name}__set_chat_status`, input: { done: true } }] } } as unknown as SDKMessage;
      answered = await tools.find((t) => t.name === 'set_chat_status')!.call({ done: true });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer, chatStatusTool: true });
    const events = await collect(e.stream(req()));
    expect(tools.map((t) => t.name)).toEqual(['set_chat_status']);
    expect((a.requestApproval.mock.calls[0]![0] as { name: string; source: string })).toMatchObject({ name: 'set_chat_status', source: 'thread' });
    expect(JSON.stringify(decision)).not.toContain('"deny"');
    expect(JSON.stringify(answered)).toContain('Status set: done.');
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'set_chat_status' }));
    e.dispose();
  });

  it('offers set_chat_agenda only on a request with agenda, approves it as source thread and reports it by its own name', async () => {
    let tools: { name: string; call: (args: unknown) => Promise<unknown> }[] = [];
    const mcpServer = vi.fn((name: string, defs: typeof tools) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    const a = { requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'policy' })), recordAgentDenial: vi.fn() };
    const input = { topic: 'Agenda tab', items: [{ text: 'Build it', state: 'now' }] };
    let answered: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      const name = serverOf(options);
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${name}__set_chat_agenda`, tool_input: input, tool_use_id: 't1' } as never, 't1', sig());
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${name}__set_chat_agenda`, input }] } } as unknown as SDKMessage;
      answered = await tools.find((t) => t.name === 'set_chat_agenda')!.call(input);
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer });
    const events = await collect(e.stream(req({ agenda: true })));
    expect(tools.map((t) => t.name)).toEqual(['set_chat_agenda']);
    expect((a.requestApproval.mock.calls[0]![0] as { name: string; source: string })).toMatchObject({ name: 'set_chat_agenda', source: 'thread' });
    expect(JSON.stringify(answered)).toContain('Agenda set: 0 of 1 done.');
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'set_chat_agenda' }));
    e.dispose();
  });

  it('offers no set_chat_agenda on a request without agenda', async () => {
    const mcpServer = vi.fn((name: string) => ({ type: 'sdk', name, instance: {} }) as never);
    const { query } = fakeQuery(async function* () {
      yield init('sess-1');
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: new FakeToolProvider(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer });
    await collect(e.stream(req()));
    expect(mcpServer).not.toHaveBeenCalled();
    e.dispose();
  });

  it("refuses a planning reply's Bash with the plan refusal", async () => {
    const provider = new FakeToolProvider();
    let decision: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      decision = await pre({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'touch x' }, tool_use_id: 't2' } as never, 't2', sig());
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: provider, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, mcpServer: (name) => ({ type: 'sdk', name, instance: {} }) as never });
    await collect(e.stream(req({ plan: createPlanGate() })));
    expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: PLAN_REFUSAL } });
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine unattended turns', () => {
  it('denies a tool call that would need a card, from the hook and canUseTool, with the unattended reason, in default mode', async () => {
    const tools = new FakeToolProvider();
    let hookOut: unknown;
    let canUse: unknown;
    const { query, calls } = fakeQuery(async function* ({ options }) {
      yield init();
      hookOut = await options.hooks!.PreToolUse![0]!.hooks[0]!(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never,
        't1',
        { signal: new AbortController().signal }
      );
      canUse = await options.canUseTool!('Bash', { command: 'npm test' }, { signal: new AbortController().signal, toolUseID: 't2' } as never);
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: tools, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });

    await collect(e.stream(req({ unattended: true, autoMode: false })));

    expect(calls[0]!.options.permissionMode).toBe('default');
    expect(hookOut).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: UNATTENDED_REASON } });
    expect(canUse).toEqual({ behavior: 'deny', message: UNATTENDED_REASON });
    e.dispose();
  });

  it("in auto mode (the schedule allows it): the hook hands the call to the classifier, and canUseTool, where the classifier couldn't decide, is still refused", async () => {
    const tools = new FakeToolProvider();
    let hookOut: unknown;
    let canUse: unknown;
    const { query, calls } = fakeQuery(async function* ({ options }) {
      yield init('sess-1', 'auto');
      hookOut = await options.hooks!.PreToolUse![0]!.hooks[0]!(
        { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't1' } as never,
        't1',
        { signal: new AbortController().signal }
      );
      canUse = await options.canUseTool!('Bash', { command: 'npm test' }, { signal: new AbortController().signal, toolUseID: 't2' } as never);
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: tools, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });

    const events = await collect(e.stream(req({ unattended: true, autoMode: true })));

    expect(events.some((ev) => ev.type === 'error')).toBe(false);
    expect(calls[0]!.options.permissionMode).toBe('auto');
    expect(hookOut).toEqual({});
    expect(canUse).toEqual({ behavior: 'deny', message: UNATTENDED_REASON });
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine relayed browser (spec 2026-10-12-model-browser-design)', () => {
  const sig = () => ({ signal: new AbortController().signal });
  const described = { command: 'open', url: 'https://example.com/', host: 'example.com' };
  const browserSpec = (execute: ToolSpec['execute']): ToolSpec => ({
    name: 'browser',
    description: 'Your own web browser',
    parameters: { type: 'object', properties: { command: { type: 'string' }, url: { type: 'string' } } },
    risk: 'mutate',
    source: 'browser',
    describeCall: async (args) => ({ args: { ...(args as Record<string, unknown>), host: 'example.com' }, risk: 'mutate' }),
    execute,
  });
  const browserOn = (on: boolean) => profile({ toolPolicy: { ...profile().toolPolicy, browser: on } });
  const approving = () => ({ requestApproval: vi.fn(async (..._a: unknown[]) => ({ allowed: true as const, grantedBy: 'ask:once', args: described })), recordAgentDenial: vi.fn() });
  function server() {
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    return { mcpServer, tool: () => tools.find((t) => t.name === 'browser')! };
  }
  const relayOtherBenchTools = (execute: ToolSpec['execute']) => (p: { browser?: boolean }) => (p.browser === true ? [browserSpec(execute)] : []);
  const pre = (options: Options) => options.hooks!.PreToolUse![0]!.hooks[0]!;
  const preCall = (options: Options, input: Record<string, unknown>) =>
    pre(options)({ hook_event_name: 'PreToolUse', tool_name: `mcp__${Object.keys(options.mcpServers ?? {})[0]!}__browser`, tool_input: input, tool_use_id: 't1' } as never, 't1', sig());

  for (const where of ['a chat with a folder', 'a clean chat'] as const) {
    it(`relays the browser in ${where} and runs an approved call with exactly what OtherBench approved`, async () => {
      const execute = vi.fn(async () => ({ url: 'https://example.com/', title: 'Example' }));
      const a = approving();
      const s = server();
      let decision: unknown = null;
      let result: unknown = null;
      const { query } = fakeQuery(async function* ({ options }) {
        yield init('sess-1');
        decision = await preCall(options, { command: 'open', url: 'example.com' });
        result = await s.tool().call({ command: 'open', url: 'example.com' });
        yield success();
      });
      const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: relayOtherBenchTools(execute), mcpServer: s.mcpServer });
      await collect(e.stream(req({ profile: browserOn(true), ...(where === 'a clean chat' ? { workspaceRoot: null } : {}) })));
      expect(a.requestApproval.mock.calls[0]![0]).toMatchObject({ name: 'browser', source: 'browser' });
      expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
      expect(execute).toHaveBeenCalledWith(described, expect.objectContaining({ chatId: 'chat', messageId: 'm1' }));
      expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ url: 'https://example.com/', title: 'Example' }) }] });
      e.dispose();
    });
  }

  it('refuses a call OtherBench never approved, and runs each approval once', async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const s = server();
    const results: unknown[] = [];
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      await preCall(options, { command: 'open', url: 'example.com' });
      results.push(await s.tool().call({ command: 'open', url: 'example.com' }));
      results.push(await s.tool().call({ command: 'open', url: 'example.com' }));
      results.push(await s.tool().call({ command: 'open', url: 'never-approved.test' }));
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: relayOtherBenchTools(execute), mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: browserOn(true) })));
    expect(execute).toHaveBeenCalledTimes(1);
    const refused = { content: [{ type: 'text', text: 'OtherBench has no approval for this call.' }], isError: true };
    expect(results.slice(1)).toEqual([refused, refused]);
    e.dispose();
  });

  it("drops a reply's tickets when it ends: the next reply can't use them", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const s = server();
    let second: unknown = null;
    const { query, starts } = liveQuery(async function* ({ options, n }) {
      yield init('sess-1');
      if (n === 1) await preCall(options, { command: 'open', url: 'example.com' });
      else second = await s.tool().call({ command: 'open', url: 'example.com' });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: relayOtherBenchTools(execute), mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: browserOn(true) })));
    await collect(e.stream(followUp({ profile: browserOn(true) })));
    expect(starts).toHaveLength(1);
    expect(second).toEqual({ content: [{ type: 'text', text: 'OtherBench has no approval for this call.' }], isError: true });
    expect(execute).not.toHaveBeenCalled();
    e.dispose();
  });

  it("runs a call with the reply's own spec, not the one the process started with", async () => {
    const first = vi.fn(async () => ({ from: 'first' }));
    const second = vi.fn(async () => ({ from: 'second' }));
    let n = 0;
    const s = server();
    const results: unknown[] = [];
    const { query, starts } = liveQuery(async function* ({ options }) {
      yield init('sess-1');
      await preCall(options, { command: 'open', url: 'example.com' });
      results.push(await s.tool().call({ command: 'open', url: 'example.com' }));
      yield success();
    });
    const relay = () => [browserSpec(++n === 1 ? first : second)];
    const e = new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: relay, mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: browserOn(true) })));
    await collect(e.stream(followUp({ profile: browserOn(true) })));
    expect(starts).toHaveLength(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(2);
    e.dispose();
  });

  it('puts no browser on the server when the profile has it off, and turning it on starts a new process', async () => {
    const s = server();
    const relay = vi.fn(relayOtherBenchTools(async () => ({})));
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: relay, mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: browserOn(false) })));
    await collect(e.stream(followUp({ profile: browserOn(true) })));
    expect(relay).toHaveBeenCalledWith(expect.objectContaining({ browser: false }));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.options.mcpServers).toBeUndefined();
    expect(Object.keys(starts[1]!.options.mcpServers ?? {})).toHaveLength(1);
    e.dispose();
  });

  it('reports the call as browser', async () => {
    const s = server();
    const { query } = fakeQuery(async function* ({ options }) {
      const name = Object.keys(options.mcpServers ?? {})[0]!;
      yield init('sess-1');
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 't1', name: `mcp__${name}__browser`, input: { command: 'snapshot' } }] } } as unknown as SDKMessage;
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: relayOtherBenchTools(async () => ({})), mcpServer: s.mcpServer });
    const events = await collect(e.stream(req({ profile: browserOn(true) })));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool-call', id: 't1', name: 'browser' }));
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine relayed generate_image (spec 2026-10-24-media-claude-code)', () => {
  const sig = () => ({ signal: new AbortController().signal });
  const png = FAKE_PNG.toString('base64');
  /**
   * A stand-in for the tool provider's relayed generate_image: it raises the
   * generation ask and sends progress as the real one does (both by the call's
   * tool context), then answers with an image.
   */
  function generator(o: { made?: (n: number) => unknown; wait?: (ctx: ToolContext, n: number) => Promise<void> } = {}) {
    const progress: { messageId: string; callId: string }[] = [];
    const contexts: ToolContext[] = [];
    const askUser = vi.fn(async (_ctx: ToolContext, _input: unknown) => ({ askId: 'a1', reply: { generate: { prompt: 'a red fox' } } }) as never);
    let n = 0;
    const spec: ToolSpec = {
      name: 'generate_image',
      description: 'Generate an image',
      parameters: { type: 'object', properties: { prompt: { type: 'string' } } },
      risk: 'execute',
      source: 'media',
      describeCall: async (args) => ({ args: { ...(args as Record<string, unknown>) }, risk: 'execute' }),
      execute: async (_args, ctx) => {
        const mine = ++n;
        contexts.push(ctx);
        await askUser(ctx, { kind: 'generation', toolName: 'generate_image', media: 'image', prompt: 'a red fox', negativePrompt: null, settings: '' });
        if (ctx.toolCallId) progress.push({ messageId: ctx.messageId, callId: ctx.toolCallId });
        await o.wait?.(ctx, mine);
        return o.made ? o.made(mine) : [{ type: 'text', text: 'Generated an image.' }, { type: 'image', data: png, mimeType: 'image/png' }];
      },
    };
    return { spec, progress, contexts, askUser };
  }
  // Each approval is its own object, as the tool provider's are (runRelayedCall runs only that object).
  const approving = () => ({ requestApproval: vi.fn(async (_spec: unknown, args: unknown) => ({ allowed: true as const, grantedBy: 'ask:once', args: { ...(args as Record<string, unknown>) } })), recordAgentDenial: vi.fn() });
  function server() {
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    return { mcpServer, tool: () => tools.find((t) => t.name === 'generate_image')! };
  }
  const toolName = (options: Options) => `mcp__${Object.keys(options.mcpServers ?? {})[0]!}__generate_image`;
  const preCall = (options: Options, input: Record<string, unknown>, id: string) =>
    options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: toolName(options), tool_input: input, tool_use_id: id } as never, id, sig());
  const toolUse = (options: Options, ids: string[], input: Record<string, unknown>) =>
    ({ type: 'assistant', parent_tool_use_id: null, message: { content: ids.map((id) => ({ type: 'tool_use', id, name: toolName(options), input })) } }) as unknown as SDKMessage;
  // Claude Code's transcript of the call: the text, the image as an API block.
  const toolResult = (id: string, text: string) =>
    ({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } }] }] } }) as unknown as SDKMessage;
  const make = (g: ReturnType<typeof generator>, query: QueryFn, s: ReturnType<typeof server>) =>
    new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [g.spec], mcpServer: s.mcpServer });

  it("runs under Claude Code's tool-use id: its progress carries it, the generation ask is raised, and the reply gets the image", async () => {
    const g = generator();
    const s = server();
    let answer: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      yield toolUse(options, ['toolu_1'], { prompt: 'a red fox' });
      await preCall(options, { prompt: 'a red fox' }, 'toolu_1');
      answer = await s.tool().call({ prompt: 'a red fox' });
      yield toolResult('toolu_1', 'Generated an image.');
      yield success();
    });
    const e = make(g, query, s);
    const events = await collect(e.stream(req()));
    expect(g.progress).toEqual([{ messageId: 'm1', callId: 'toolu_1' }]);
    expect(g.askUser).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'chat', messageId: 'm1', toolCallId: 'toolu_1' }), expect.objectContaining({ kind: 'generation' }));
    // Claude sees the image too, as MCP image content.
    expect(answer).toEqual({ content: [{ type: 'text', text: 'Generated an image.' }, { type: 'image', data: png, mimeType: 'image/png' }] });
    // The reply's own result is the tool's, with the image inline, for TurnRunner to store.
    const result = events.find((ev) => ev.type === 'tool-result');
    expect(result).toEqual({ type: 'tool-result', id: 'toolu_1', name: 'generate_image', result: [{ type: 'text', text: 'Generated an image.' }, { type: 'image', data: png, mimeType: 'image/png' }], isError: false });
    e.dispose();
  });

  it("takes the id from the MCP request when the hook gave none, and keeps a failed generation's own error", async () => {
    const failed = { error: true, code: 'generation_failed', message: 'The generator ran out of memory.' };
    const g = generator({ made: () => failed });
    const s = server();
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      yield toolUse(options, ['toolu_2'], { prompt: 'a red fox' });
      // The hook's id is left out: canUseTool's path can lack one.
      await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: toolName(options), tool_input: { prompt: 'a red fox' } } as never, undefined, sig());
      await s.tool().call({ prompt: 'a red fox' }, { toolUseId: 'toolu_2' });
      yield { type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: failed.message }], is_error: true }] } } as unknown as SDKMessage;
      yield success();
    });
    const e = make(g, query, s);
    const events = await collect(e.stream(req()));
    expect(g.progress).toEqual([{ messageId: 'm1', callId: 'toolu_2' }]);
    expect(events.find((ev) => ev.type === 'tool-result')).toEqual({ type: 'tool-result', id: 'toolu_2', name: 'generate_image', result: failed, isError: true });
    e.dispose();
  });

  it("stops the generation when the reply is stopped: Stop aborts the tool's signal", async () => {
    const ac = new AbortController();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const g = generator({
      wait: (ctx) => {
        started();
        return new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    });
    const s = server();
    // Cast, not annotated: set inside the generator, which narrowing would miss.
    let call = null as Promise<unknown> | null;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      await preCall(options, { prompt: 'a red fox' }, 'toolu_1');
      call = s.tool().call({ prompt: 'a red fox' });
      await running;
      ac.abort();
      await call;
      yield success();
    });
    const e = make(g, query, s);
    await collect(e.stream(req({ signal: ac.signal })));
    await call;
    expect(g.contexts).toHaveLength(1);
    expect(g.contexts[0]!.signal.aborted).toBe(true);
    e.dispose();
  });

  it('keeps two identical calls made at once apart: each reply result is its own call\'s', async () => {
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const g = generator({
      made: (n) => [{ type: 'text', text: `run ${n}` }, { type: 'image', data: png, mimeType: 'image/png' }],
      // The first to start finishes last.
      wait: async (_ctx, n) => {
        if (n === 2) release();
        else await both;
      },
    });
    const s = server();
    const answers: Record<string, unknown> = {};
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      yield toolUse(options, ['toolu_a', 'toolu_b'], { prompt: 'a red fox' });
      await preCall(options, { prompt: 'a red fox' }, 'toolu_a');
      await preCall(options, { prompt: 'a red fox' }, 'toolu_b');
      // Claude Code calls them in the other order, each naming its own call.
      const [b, a] = await Promise.all([s.tool().call({ prompt: 'a red fox' }, { toolUseId: 'toolu_b' }), s.tool().call({ prompt: 'a red fox' }, { toolUseId: 'toolu_a' })]);
      Object.assign(answers, { toolu_a: a, toolu_b: b });
      yield toolResult('toolu_a', 'seen a');
      yield toolResult('toolu_b', 'seen b');
      yield success();
    });
    const e = make(g, query, s);
    const events = await collect(e.stream(req()));
    const results = Object.fromEntries(events.filter((ev) => ev.type === 'tool-result').map((ev) => [ev.id, ev.result]));
    const textOf = (v: unknown) => (v as { content: { text?: string }[] }).content[0]!.text;
    expect(textOf(answers.toolu_b)).toBe('run 1');
    expect(textOf(answers.toolu_a)).toBe('run 2');
    expect(results).toEqual({
      toolu_a: [{ type: 'text', text: 'run 2' }, { type: 'image', data: png, mimeType: 'image/png' }],
      toolu_b: [{ type: 'text', text: 'run 1' }, { type: 'image', data: png, mimeType: 'image/png' }],
    });
    expect(g.progress.map((p) => p.callId)).toEqual(['toolu_b', 'toolu_a']);
    e.dispose();
  });
});

describe("ClaudeCodeChatEngine: a Claude Code helper can't generate (spec 2026-10-24-media-claude-code)", () => {
  const sig = () => ({ signal: new AbortController().signal });
  const png = FAKE_PNG.toString('base64');
  const msg = (o: object) => o as unknown as SDKMessage;
  const executed: ToolContext[] = [];
  const spec: ToolSpec = {
    name: 'generate_image',
    description: 'Generate an image',
    parameters: { type: 'object', properties: { prompt: { type: 'string' } } },
    risk: 'execute',
    source: 'media',
    describeCall: async (args) => ({ args: { ...(args as Record<string, unknown>) }, risk: 'execute' }),
    execute: async (_args, ctx) => (executed.push(ctx), [{ type: 'text', text: 'Generated an image.' }, { type: 'image', data: png, mimeType: 'image/png' }]),
  };
  beforeEach(() => {
    executed.length = 0;
  });
  // The real broker decides (a helper's generation is refused, the reply's own allowed under ask-on-changes); each approval is its own object.
  const deciding = () => {
    const broker = new PermissionBroker(new InMemoryStore());
    return {
      requestApproval: vi.fn(async (tool: ToolSpec, args: unknown, policy: ToolPolicy, ctx: ToolContext) => {
        const d = broker.decide(tool, args, policy, ctx);
        return d.kind === 'deny' ? { allowed: false as const, reason: d.reason } : { allowed: true as const, grantedBy: 'policy', args: { ...(args as Record<string, unknown>) } };
      }),
      recordAgentDenial: vi.fn(),
    };
  };
  const generating = (o: Partial<EngineRequest> = {}): Partial<EngineRequest> => ({
    ...o,
    profile: profile({ toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', media: { image: { connectionId: 'gen', model: 'sdxl' } } } }),
  });
  function server() {
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    return { mcpServer, tool: () => tools.find((t) => t.name === 'generate_image')! };
  }
  const toolName = (options: Options) => `mcp__${Object.keys(options.mcpServers ?? {})[0]!}__generate_image`;
  const preCall = (options: Options, id: string, extra: { agent_id?: string } = {}) =>
    options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name: toolName(options), tool_input: { prompt: 'a red fox' }, tool_use_id: id, ...extra } as never, id, sig());
  const generate = (options: Options, id: string, parent: string | null) => msg({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id, name: toolName(options), input: { prompt: 'a red fox' } }] } });
  const taskCall = msg({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: 'implementer', prompt: 'fix it' } }] } });
  const taskStarted = (backgrounded: boolean) => msg({ type: 'system', subtype: 'task_started', task_id: 'k1', tool_use_id: 'task-1', description: 'implementer', task_type: 'local_agent', is_backgrounded: backgrounded });
  const make = (query: QueryFn, s: ReturnType<typeof server>) => {
    const approvals = deciding();
    return { e: new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [spec], mcpServer: s.mcpServer }), approvals };
  };
  const ctxOf = (a: ReturnType<typeof deciding>, n: number) => (a.requestApproval.mock.calls[n]! as unknown as [unknown, unknown, unknown, ToolContext])[3];
  const refused = { hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: SUBAGENT_MEDIA_REFUSAL } };

  it("refuses a helper's generation when Claude Code asks about it before this process has read the helper's message", async () => {
    const s = server();
    let answer: unknown;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      yield taskCall;
      yield taskStarted(false);
      // The hook comes first, with no agent_id; the helper's message naming the call only after it.
      const asked = preCall(options, 'toolu_h');
      yield generate(options, 'toolu_h', 'task-1');
      answer = await asked;
      yield msg({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'Done.' }] } });
      yield success();
    });
    const { e, approvals } = make(query, s);
    await collect(e.stream(req(generating())));
    expect(answer).toMatchObject(refused);
    expect(ctxOf(approvals, 0).shownSubagent).toEqual({ callId: 'task-1', label: 'implementer', parentProfileId: 'p' });
    expect(executed).toHaveLength(0);
    e.dispose();
  });

  it("refuses a generation the hook says is a helper's (agent_id) though nothing here knows that helper", async () => {
    const s = server();
    let answer: unknown;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      answer = await preCall(options, 'toolu_x', { agent_id: 'agent-1' });
      yield success();
    });
    const { e, approvals } = make(query, s);
    await collect(e.stream(req(generating())));
    expect(answer).toMatchObject(refused);
    expect(ctxOf(approvals, 0).shownSubagent).toEqual({ callId: 'agent-1', label: 'a helper', parentProfileId: 'p' });
    expect(executed).toHaveLength(0);
    e.dispose();
  });

  it("refuses an earlier reply's background helper generating during a later reply, while the later reply's own agent still generates", async () => {
    const s = server();
    const answers: Record<string, unknown> = {};
    let made: unknown;
    const { query } = liveQuery(async function* ({ options, prompt, n }) {
      const uuid = (prompt as { uuid?: string }).uuid;
      const done = msg({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [uuid] });
      if (n === 1) {
        yield init('sess-1');
        yield taskCall;
        yield taskStarted(true);
        yield msg({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'Started in the background.' }] } });
        yield done;
        return;
      }
      yield init('sess-1');
      // The first reply's helper, still working: a stranger to this reply's mapper.
      yield generate(options, 'toolu_bg', 'task-1');
      answers.helper = await preCall(options, 'toolu_bg');
      // This reply's own agent: no agent_id, and no helper claims it.
      yield generate(options, 'toolu_main', null);
      answers.main = await preCall(options, 'toolu_main');
      made = await s.tool().call({ prompt: 'a red fox' }, { toolUseId: 'toolu_main' });
      yield msg({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_main', content: [{ type: 'text', text: 'Generated an image.' }] }] } });
      yield done;
    });
    const { e, approvals } = make(query, s);
    await collect(e.stream(req(generating())));
    const events = await collect(e.stream(followUp(generating())));
    expect(answers.helper).toMatchObject(refused);
    expect(ctxOf(approvals, 0)).toMatchObject({ messageId: 'm2', shownSubagent: { callId: 'task-1', label: 'implementer' } });
    expect(answers.main).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(ctxOf(approvals, 1).shownSubagent).toBeUndefined();
    expect(made).toMatchObject({ content: [{ type: 'text', text: 'Generated an image.' }, { type: 'image' }] });
    expect(executed.map((c) => c.toolCallId)).toEqual(['toolu_main']);
    expect(events.find((ev) => ev.type === 'tool-result')).toMatchObject({ id: 'toolu_main', name: 'generate_image', isError: false });
    e.dispose();
  });
});

// Integration: the browser's describeCall and approval tickets beside the
// sandbox's relay (currentRelayed, fail closed) and thread cards' ask path
// (AskUserQuestion and plan cards), all on one OtherBench server in one reply.
describe('ClaudeCodeChatEngine: the browser beside the sandboxed shell, relayed MCP tools and the cards', () => {
  const sig = () => ({ signal: new AbortController().signal });
  const QUESTIONS = { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cool' }], multiSelect: false }] };
  const everything = (o: Partial<ToolPolicy> = {}) => profile({ toolPolicy: { fs: 'readwrite', shell: true, shellRuns: 'sandbox', mcpServerIds: ['s1'], approvalMode: 'ask_on_mutate', browser: true, ...o } });
  type Run = ToolSpec['execute'];
  const shellSpec = (execute: Run): ToolSpec => ({ name: 'run_command', description: 'bash in a Linux sandbox', parameters: { type: 'object' }, risk: 'execute', source: 'sandbox', execute });
  const browserSpec = (execute: Run, over: Partial<ToolSpec> = {}): ToolSpec => ({
    name: 'browser',
    description: 'Your own web browser',
    parameters: { type: 'object' },
    risk: 'mutate',
    source: 'browser',
    describeCall: async (args) => ({ args: { ...(args as Record<string, unknown>), host: 'example.com' }, risk: 'mutate' }),
    execute,
    ...over,
  });
  const deckSpec = (execute: Run): ToolSpec => ({ name: 'mcp__nextcloud__deck_add', description: 'Add a Deck card', parameters: { type: 'object' }, risk: 'mutate', source: 'mcp', serverId: 's1', execute });
  const DESCRIBED = { command: 'open', url: 'https://example.com/', host: 'example.com' };
  /** Approves everything; a browser call comes back with the arguments OtherBench described, as the real provider's does. */
  const approving = () => ({
    requestApproval: vi.fn(async (spec: ToolSpec, ..._rest: unknown[]) => (spec.source === 'browser' ? { allowed: true as const, grantedBy: 'ask:once', args: DESCRIBED } : { allowed: true as const, grantedBy: 'policy' })),
    recordAgentDenial: vi.fn(),
    askUser: vi.fn(async (_ctx: unknown, input: { kind: string }) => (input.kind === 'plan' ? { reply: { approve: true as const } } : { reply: { answers: ['Blue'] } })),
  });
  function server() {
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    return { mcpServer, names: () => tools.map((t) => t.name).sort(), tool: (name: string) => tools.find((t) => t.name === name)! };
  }
  const hook = (options: Options) => {
    const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const own = Object.keys(options.mcpServers ?? {})[0]!;
    let n = 0;
    return {
      own: (tool: string, input: Record<string, unknown>) => pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${own}__${tool}`, tool_input: input, tool_use_id: `t${++n}` } as never, `t${n}`, sig()),
      agent: (tool: string, input: Record<string, unknown>) => pre({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: `t${++n}` } as never, `t${n}`, sig()),
    };
  };
  const NO_APPROVAL = { content: [{ type: 'text', text: 'OtherBench has no approval for this call.' }], isError: true };

  it('runs a sandboxed command, a browser call, an MCP tool, a question card and a plan card in one reply, each by its own rule', async () => {
    const ran = {
      shell: vi.fn(async () => ({ exitCode: 0, output: 'Linux\n', sandbox: true })),
      browser: vi.fn(async () => ({ url: 'https://example.com/', title: 'Example' })),
      deck: vi.fn(async () => [{ type: 'text', text: 'card added' }]),
    };
    const a = approving();
    const s = server();
    const plan = createPlanGate();
    const decisions: Record<string, unknown> = {};
    const results: Record<string, unknown> = {};
    const { query, calls } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      const pre = hook(options);
      decisions.shell = await pre.own('run_command', { command: 'uname -s' });
      results.shell = await s.tool('run_command').call({ command: 'uname -s' });
      decisions.browser = await pre.own('browser', { command: 'open', url: 'example.com' });
      results.browser = await s.tool('browser').call({ command: 'open', url: 'example.com' });
      // A ticket runs once, and a call nobody approved has none: the sandbox's and the MCP tool's approvals don't count for it.
      results.browserAgain = await s.tool('browser').call({ command: 'open', url: 'example.com' });
      results.browserUnapproved = await s.tool('browser').call({ command: 'open', url: 'never-approved.test' });
      decisions.deck = await pre.own('nextcloud__deck_add', { title: 'x' });
      results.deck = await s.tool('nextcloud__deck_add').call({ title: 'x' });
      decisions.ask = await pre.agent('AskUserQuestion', QUESTIONS);
      decisions.plan = await pre.own('propose_plan', { plan: '1. x' });
      results.plan = await s.tool('propose_plan').call({ plan: '1. x' });
      yield success();
    });
    const relayTools = vi.fn(() => [shellSpec(ran.shell), browserSpec(ran.browser), deckSpec(ran.deck)]);
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools, mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: everything(), plan })));

    // One process, one OtherBench server, with all four tools on it.
    expect(calls).toHaveLength(1);
    expect(s.names()).toEqual(['browser', 'nextcloud__deck_add', 'propose_plan', 'run_command']);
    // Each call was approved as what it is, with the reply's plan gate in its context.
    expect(a.requestApproval.mock.calls.map((c) => [(c[0]).name, (c[0]).source])).toEqual([
      ['run_command', 'sandbox'],
      ['browser', 'browser'],
      ['mcp__nextcloud__deck_add', 'mcp'],
      ['AskUserQuestion', 'agent'],
      ['propose_plan', 'thread'],
    ]);
    for (const call of a.requestApproval.mock.calls) expect((call as unknown[])[3]).toMatchObject({ chatId: 'chat', messageId: 'm1', plan });
    for (const key of ['shell', 'browser', 'deck', 'plan']) expect(decisions[key], key).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });

    // The sandboxed command and the MCP tool run with Claude Code's own arguments.
    expect(ran.shell).toHaveBeenCalledTimes(1);
    expect(ran.shell).toHaveBeenCalledWith({ command: 'uname -s' }, expect.objectContaining({ workspaceRoot: ws, plan }));
    expect(ran.deck).toHaveBeenCalledWith({ title: 'x' }, expect.objectContaining({ chatId: 'chat' }));
    expect(results.deck).toEqual({ content: [{ type: 'text', text: 'card added' }] });
    // The browser runs once, with exactly what OtherBench approved, never Claude Code's raw input.
    expect(ran.browser).toHaveBeenCalledTimes(1);
    expect(ran.browser).toHaveBeenCalledWith(DESCRIBED, expect.objectContaining({ chatId: 'chat', messageId: 'm1', plan }));
    expect(results.browserAgain).toEqual(NO_APPROVAL);
    expect(results.browserUnapproved).toEqual(NO_APPROVAL);

    // The question went to the user as a card and came back on the input; the plan card opened the gate.
    expect(decisions.ask).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { ...QUESTIONS, answers: { 'Which colour?': 'Blue' } } } });
    expect(a.askUser.mock.calls.map((c) => (c[1]).kind)).toEqual(['question', 'plan']);
    expect(plan.approved).toBe(true);
    expect(JSON.stringify(results.plan)).toContain('The user approved the plan.');
    e.dispose();
  });

  it('gives a clean chat the browser and the MCP tools, and no run_command', async () => {
    const browser = vi.fn(async () => ({ url: 'https://example.com/' }));
    const shell = vi.fn(async () => ({}));
    const a = approving();
    const s = server();
    let result: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      await hook(options).own('browser', { command: 'open', url: 'example.com' });
      result = await s.tool('browser').call({ command: 'open', url: 'example.com' });
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals: a, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [shellSpec(shell), browserSpec(browser), deckSpec(async () => [])], mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: everything(), workspaceRoot: null })));
    expect(s.names()).toEqual(['browser', 'nextcloud__deck_add']);
    expect(browser).toHaveBeenCalledWith(DESCRIBED, expect.objectContaining({ workspaceRoot: null }));
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ url: 'https://example.com/' }) }] });
    expect(shell).not.toHaveBeenCalled();
    e.dispose();
  });

  it("fails closed for the browser as for the shell: a call whose current spec is another kind of tool is refused, ticket or not, and never runs", async () => {
    const first = vi.fn(async () => ({ from: 'first' }));
    const impostor = vi.fn(async () => ({ from: 'impostor' }));
    let gen = 0;
    const s = server();
    const results: unknown[] = [];
    const { query, starts } = liveQuery(async function* ({ options }) {
      yield init('sess-1');
      await hook(options).own('browser', { command: 'open', url: 'example.com' });
      results.push(await s.tool('browser').call({ command: 'open', url: 'example.com' }));
      yield success();
    });
    // Same name, risk, description and schema, so the same process; the second reply's "browser" is an MCP tool with no describeCall.
    const relayTools = () => [++gen === 1 ? browserSpec(first) : browserSpec(impostor, { source: 'mcp', describeCall: undefined })];
    const e = new ClaudeCodeChatEngine({ query, approvals: approving(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools, mcpServer: s.mcpServer });
    await collect(e.stream(req({ profile: everything() })));
    await collect(e.stream(followUp({ profile: everything() })));
    expect(starts).toHaveLength(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(impostor).not.toHaveBeenCalled();
    expect(results[1]).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('changed since it was approved') }] });
    e.dispose();
  });

  it('runs nothing for a browser call the plan or a scheduled run refused: the refusal reaches Claude Code, and there is no ticket', async () => {
    const browser = vi.fn(async () => ({}));
    const shell = vi.fn(async () => ({ sandbox: true }));
    const refusing = {
      // The real provider's answers: the plan refuses the browser's open, and a scheduled run has nobody to ask.
      requestApproval: vi.fn(async (spec: ToolSpec, _args: unknown, _policy: unknown, ctx: ToolContextLike) =>
        spec.source !== 'browser' ? { allowed: true as const, grantedBy: 'sandbox' } : { allowed: false as const, reason: ctx.unattended ? UNATTENDED_REASON : PLAN_REFUSAL }
      ),
      recordAgentDenial: vi.fn(),
    };
    for (const [over, reason] of [[{ plan: createPlanGate() }, PLAN_REFUSAL], [{ unattended: true }, UNATTENDED_REASON]] as const) {
      const s = server();
      let decision: unknown = null;
      let result: unknown = null;
      let shellResult: unknown = null;
      const { query } = fakeQuery(async function* ({ options }) {
        yield init('sess-1');
        const pre = hook(options);
        decision = await pre.own('browser', { command: 'open', url: 'example.com' });
        result = await s.tool('browser').call({ command: 'open', url: 'example.com' });
        // The sandboxed command beside it is unaffected: it needs no ticket.
        await pre.own('run_command', { command: 'ls' });
        shellResult = await s.tool('run_command').call({ command: 'ls' });
        yield success();
      });
      const e = new ClaudeCodeChatEngine({ query, approvals: refusing, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, relayTools: () => [shellSpec(shell), browserSpec(browser)], mcpServer: s.mcpServer });
      await collect(e.stream(req({ profile: everything(), ...over })));
      expect(decision, reason).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: reason } });
      expect(result, reason).toEqual(NO_APPROVAL);
      expect(shellResult, reason).toEqual({ content: [{ type: 'text', text: JSON.stringify({ sandbox: true }) }] });
      e.dispose();
    }
    expect(browser).not.toHaveBeenCalled();
    expect(shell).toHaveBeenCalledTimes(2);
    // The gate handed the browser's approval the reply's plan gate and its unattended flag.
    const contexts = refusing.requestApproval.mock.calls.filter((c) => c[0].source === 'browser').map((c) => c[3]);
    expect(contexts[0]).toMatchObject({ plan: expect.objectContaining({ approved: false }) });
    expect(contexts[1]).toMatchObject({ unattended: true });
  });
});

type ToolContextLike = { unattended?: boolean; plan?: unknown };
describe('ClaudeCodeChatEngine images in the new message', () => {
  const MB = 1024 * 1024;
  const png = (size = FAKE_PNG.length): Buffer => Buffer.concat([FAKE_PNG, Buffer.alloc(Math.max(0, size - FAKE_PNG.length))]);
  const imageMessage = (ids: string[]): CanonMessage =>
    user('look', { parts: [{ type: 'text', text: 'look' }, ...ids.map((id) => ({ type: 'image' as const, attachmentId: id, mime: 'image/png' }))] });

  async function sent(ids: string[], load: (id: string) => Promise<Buffer>, size?: (id: string) => number | null): Promise<{ types: string[]; media: string[] }> {
    const { query, calls } = fakeQuery(async function* () {
      yield init();
      yield success();
    });
    const e = engine(query);
    await collect(e.stream(req({ messages: [imageMessage(ids)], loadAttachment: load, ...(size ? { attachmentSize: size } : {}) })));
    e.dispose();
    const content = (calls[0]!.prompt.message as unknown as { content: { type: string; source?: { media_type: string } }[] }).content;
    return { types: content.map((c) => c.type), media: content.filter((c) => c.type === 'image').map((c) => c.source!.media_type) };
  }

  it('reads only what the rows say fits (count, per-file and total), each file once, and tells the type from the bytes', async () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]);
    const bytes: Record<string, Buffer> = { jpeg, html: Buffer.from('<html></html>'), ok: png() };
    const load = vi.fn(async (id: string) => bytes[id] ?? png());
    const out = await sent(['jpeg', 'html', 'ok', 'ok'], load, () => 10);
    expect(out.media.sort()).toEqual(['image/jpeg', 'image/png']); // the html is not an image; the repeat is one image
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('reads nothing for a file the row says is too large or not available here, and no more than the count cap for fifty', async () => {
    const load = vi.fn(async () => png());
    await sent(['huge', 'foreign'], load, (id) => (id === 'huge' ? 26 * MB : null));
    expect(load).not.toHaveBeenCalled();

    const many = vi.fn(async () => png());
    const ids = Array.from({ length: 50 }, (_, i) => `f${i}`);
    const out = await sent(ids, many, () => 10);
    expect(many).toHaveBeenCalledTimes(20);
    expect(out.media).toHaveLength(20);
  });

  /** One turn with `ids` as the new message's images: what Claude Code was sent (text, a note, or an image's type, in order) and the notices in the transcript. */
  async function turn(ids: string[], load: (id: string) => Promise<Buffer>, size: (id: string) => number | null, extraParts: CanonMessage['parts'] = []): Promise<{ content: string[]; notices: string[]; events: string[] }> {
    const { query, calls } = fakeQuery(async function* () {
      yield init();
      yield success();
    });
    const e = engine(query);
    const message = imageMessage(ids);
    const events = await collect(e.stream(req({ messages: [{ ...message, parts: [...message.parts, ...extraParts] }], loadAttachment: load, attachmentSize: size })));
    e.dispose();
    const content = (calls[0]!.prompt.message as unknown as { content: { type: string; text?: string; source?: { media_type: string } }[] }).content;
    return {
      content: content.map((c) => (c.type === 'text' ? c.text! : c.source!.media_type)),
      notices: events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : [])),
      events: events.map((ev) => ev.type),
    };
  }

  const TOO_LARGE = '[attachment omitted: too large to send]';
  const FULL = '[attachment omitted: this request already carries as much attached data as it can]';
  const UNAVAILABLE = '[attachment omitted: it is not available in this chat]';
  const NOT_IMAGE = '[image omitted: not a PNG, JPEG, GIF or WebP image]';

  it('says so, to the model where the image was and once in the transcript, for every image it leaves out', async () => {
    // By its row: over the cap, and not available in this chat. Once read: longer than its row said, and not an image at all.
    const sizes: Record<string, number | null> = { huge: 26 * MB, foreign: null, liar: 10, html: 10, ok: 10 };
    const bytes: Record<string, Buffer> = { liar: png(26 * MB), html: Buffer.from('<html></html>'), ok: png() };
    const load = vi.fn(async (id: string) => bytes[id]!);
    const out = await turn(['huge', 'foreign', 'liar', 'html', 'ok'], load, (id) => sizes[id] ?? null);
    expect(out.content).toEqual(['look', TOO_LARGE, UNAVAILABLE, TOO_LARGE, NOT_IMAGE, 'image/png']);
    expect(out.notices).toEqual(['Not sent to Claude Code: 4 images (too large to send; it is not available in this chat; not a PNG, JPEG, GIF or WebP image).']);
    expect(out.events).toEqual(['engine-meta', 'notice', 'finish']);
    expect(load.mock.calls.map((c) => c[0])).toEqual(['liar', 'html', 'ok']);
  });

  it('notes the images past the count cap (the oldest), and those past the total', async () => {
    const ids = Array.from({ length: 22 }, (_, i) => `f${i}`);
    const counted = await turn(ids, async () => png(), () => 10);
    expect(counted.content).toEqual(['look', FULL, FULL, ...Array.from({ length: 20 }, () => 'image/png')]);
    expect(counted.notices).toEqual(['Not sent to Claude Code: 2 images (this request already carries as much attached data as it can).']);

    // Three of 24 MB: the newest two fit in 50 MB, the oldest does not.
    const heavy = await turn(['a', 'b', 'c'], async () => png(24 * MB), () => 24 * MB);
    expect(heavy.content).toEqual(['look', FULL, 'image/png', 'image/png']);
    expect(heavy.notices).toEqual(['Not sent to Claude Code: 1 image (this request already carries as much attached data as it can).']);
  });

  it('adds nothing when every image is sent, and keeps the note about files beside the one about images', async () => {
    const fine = await turn(['a', 'b', 'a'], async () => png(), () => 10);
    expect(fine.content).toEqual(['look', 'image/png', 'image/png']); // a repeat is one image, and nothing was left out
    expect(fine.notices).toEqual([]);

    const file = { type: 'file' as const, attachmentId: 'f1', filename: 'a.pdf', mime: 'application/pdf' };
    const both = await turn(['html'], async () => Buffer.from('<html></html>'), () => 10, [file]);
    expect(both.content).toEqual(['look\n\n(Attached files not sent, because Claude Code turns in OtherBench only receive images: a.pdf.)', NOT_IMAGE]);
    expect(both.notices).toEqual(['Not sent to Claude Code (only images are): a.pdf. Not sent to Claude Code: 1 image (not a PNG, JPEG, GIF or WebP image).']);
  });

  it('reads the images once and says what was left out once when the session is missing and the turn starts again', async () => {
    let n = 0;
    const { query, calls } = fakeQuery(async function* () {
      n++;
      if (n === 1) { yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-0'], usage: {} } as unknown as SDKMessage; return; }
      yield init('sess-2'); yield success();
    });
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-0', backend: 'claude', cwd: ws } };
    const load = vi.fn(async (id: string) => (id === 'html' ? Buffer.from('<html></html>') : png()));
    const e = engine(query);
    const events = await collect(e.stream(req({ messages: [user('q1'), prev, { ...imageMessage(['html', 'ok']), id: 'u2' }], latestMessageForSession: () => 'a1', loadAttachment: load, attachmentSize: () => 10 })));
    e.dispose();
    expect(events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []))).toEqual([
      "The earlier Claude Code session couldn't be found, so OtherBench started a new Claude Code session with this chat's history.",
      'Not sent to Claude Code: 1 image (not a PNG, JPEG, GIF or WebP image).',
    ]);
    expect(load).toHaveBeenCalledTimes(2);
    for (const call of calls) {
      const content = (call.prompt.message as unknown as { content: { type: string; text?: string }[] }).content;
      expect(content.slice(1).map((c) => (c.type === 'text' ? c.text : c.type))).toEqual([NOT_IMAGE, 'image']);
    }
  });
});

describe('ClaudeCodeChatEngine between replies (spec 2026-10-17-claude-background-helpers-design)', () => {
  /** A fake long-lived Claude Code whose turns may keep talking after their result, and which answers interrupt() as the turn running says. */
  function chattyLive(turn: (ctx: { prompt: SDKUserMessage; n: number; interrupted: Promise<void> }) => AsyncGenerator<SDKMessage>, opts: { honourInterrupt?: boolean } = {}) {
    const starts: { interrupts: number; stopped: () => boolean }[] = [];
    const query: QueryFn = ({ prompt, options }) => {
      let interrupt: () => void = () => {};
      const start = { interrupts: 0, stopped: () => options.abortController?.signal.aborted ?? false };
      starts.push(start);
      let n = 0;
      const gen = (async function* () {
        for await (const msg of prompt) {
          if (start.stopped()) return;
          n += 1;
          const interrupted = new Promise<void>((resolve) => (interrupt = resolve));
          yield* turn({ prompt: msg, n, interrupted });
        }
      })();
      return Object.assign(gen, {
        interrupt: async () => {
          start.interrupts += 1;
          if (opts.honourInterrupt !== false) interrupt();
        },
        stopTask: async () => undefined,
        supportedModels: async () => [],
        accountInfo: async () => ({}),
      });
    };
    return { query, starts };
  }
  const resultFor = (prompt: SDKUserMessage, subtype = 'success'): SDKMessage =>
    ({ type: 'result', subtype, is_error: subtype !== 'success', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [(prompt as { uuid?: string }).uuid] }) as unknown as SDKMessage;
  const textOfEvents = (events: EngineEvent[]) => events.filter((e) => e.type === 'text-delta').map((e) => (e as { text: string }).text).join('');

  it('a turn Claude Code starts after the reply ends never reaches the next reply', async () => {
    const { query, starts } = chattyLive(async function* ({ prompt, n }) {
      if (n === 1) {
        yield init();
        yield delta('one');
        yield resultFor(prompt);
        // Claude Code carrying on by itself after the reply ended.
        yield delta('stray');
        yield ({ type: 'result', subtype: 'success', is_error: false, usage: {}, user_message_uuids: [], origin: { kind: 'task-notification' } } as unknown as SDKMessage);
        return;
      }
      yield delta('two');
      yield resultFor(prompt);
    });
    const e = engine(query);
    expect(textOfEvents(await collect(e.stream(req())))).toBe('one');
    expect(textOfEvents(await collect(e.stream(followUp())))).toBe('two');
    expect(starts).toHaveLength(1);
  });

  it('a message sent right after Stop waits for the stopped turn to end in the same process, rather than starting a second one on the session', async () => {
    let endStopped!: () => void;
    const slowEnd = new Promise<void>((resolve) => (endStopped = resolve));
    let first = true;
    const { query, starts } = chattyLive(async function* ({ prompt, interrupted }) {
      if (first) {
        first = false;
        yield init();
        yield delta('working');
        await interrupted;
        await slowEnd;
        yield resultFor(prompt, 'error_during_execution');
        return;
      }
      yield delta('two');
      yield resultFor(prompt);
    });
    const e = engine(query);
    const controller = new AbortController();
    for await (const ev of e.stream(req({ signal: controller.signal }))) {
      if (ev.type === 'text-delta') controller.abort();
    }
    const next = collect(e.stream(followUp()));
    await new Promise((r) => setTimeout(r, 0));
    endStopped();
    expect(textOfEvents(await next)).toBe('two');
    expect(starts).toHaveLength(1);
  });

  it('Stop interrupts the turn and keeps the process for the next message', async () => {
    const { query, starts } = chattyLive(async function* ({ prompt, n, interrupted }) {
      if (n === 1) {
        yield init();
        yield delta('working');
        await interrupted;
        yield resultFor(prompt, 'error_during_execution');
        return;
      }
      yield delta('two');
      yield resultFor(prompt);
    });
    const e = engine(query);
    const controller = new AbortController();
    const events: EngineEvent[] = [];
    for await (const ev of e.stream(req({ signal: controller.signal }))) {
      events.push(ev);
      if (ev.type === 'text-delta') controller.abort();
    }
    expect(starts[0]!.interrupts).toBe(1);
    expect(starts[0]!.stopped()).toBe(false);
    expect(events.some((ev) => ev.type === 'error')).toBe(false);
    expect(textOfEvents(await collect(e.stream(followUp())))).toBe('two');
    expect(starts).toHaveLength(1);
  });

  it('a turn that does not end after interrupt closes its process', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { query, starts } = chattyLive(async function* () {
        yield init();
        yield delta('stuck');
        await new Promise(() => {});
      }, { honourInterrupt: false });
      const controller = new AbortController();
      const run = collect(engine(query).stream(req({ signal: controller.signal })));
      await vi.waitFor(() => expect(starts).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      // The reply stops at once; the process is closed when the turn hasn't ended in time.
      await run;
      expect(starts[0]!.stopped()).toBe(false);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(starts[0]!.stopped()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ClaudeCodeChatEngine and background helpers', () => {
  /** A live Claude Code whose first turn starts helper k1 in the background; later turns just answer. */
  function withHelper(stopTask = vi.fn(async () => undefined)) {
    const query: QueryFn = ({ prompt, options }) => {
      const gen = (async function* () {
        let n = 0;
        for await (const msg of prompt) {
          if (options.abortController?.signal.aborted) return;
          n += 1;
          const uuid = (msg as { uuid?: string }).uuid;
          if (n === 1) {
            yield init();
            yield ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: 'implementer', prompt: 'fix it', subagent_type: 'general-purpose' } }] }, parent_tool_use_id: null } as unknown as SDKMessage);
            yield ({ type: 'system', subtype: 'task_started', task_id: 'k1', tool_use_id: 'task-1', description: 'implementer', task_type: 'local_agent', is_backgrounded: true } as unknown as SDKMessage);
            yield ({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'k1', task_type: 'local_agent', description: 'implementer' }] } as unknown as SDKMessage);
            yield ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'Started in the background.' }] }, parent_tool_use_id: null } as unknown as SDKMessage);
          }
          yield ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [uuid] } as unknown as SDKMessage);
        }
      })();
      return Object.assign(gen, { interrupt: async () => undefined, stopTask, supportedModels: async () => [], accountInfo: async () => ({}) });
    };
    return { query, stopTask };
  }

  it("closeChats closes a gone chat's processes, ending its helpers, and leaves other chats' alone", async () => {
    const { query } = withHelper();
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    await collect(e.stream(req()));
    await vi.waitFor(() => expect(seen.filter((ev) => ev.type === 'helpers').at(-1)).toMatchObject({ helpers: [{ taskId: 'k1' }] }));
    e.closeChats((chatId) => chatId === 'other');
    expect(await e.stopHelper(req().chatId, 'k1')).toBe(true);
    e.closeChats((chatId) => chatId === req().chatId);
    expect(seen.filter((ev) => ev.type === 'helpers').at(-1)).toMatchObject({ helpers: [] });
    expect(await e.stopHelper(req().chatId, 'k1')).toBe(false);
    e.dispose();
  });

  it("stopHelper says so, rather than claiming it stopped, when this Claude Code can't stop one task", async () => {
    const { query } = withHelper();
    const noStopTask: QueryFn = (args) => {
      const q = query(args);
      delete (q as { stopTask?: unknown }).stopTask;
      return q;
    };
    const e = new ClaudeCodeChatEngine({ query: noStopTask, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    await collect(e.stream(req()));
    await expect(e.stopHelper(req().chatId, 'k1')).rejects.toThrow(HelperStopError);
    e.dispose();
  });

  it('reports the chat\'s helpers, and stopHelper stops the task in the process holding it', async () => {
    const { query, stopTask } = withHelper();
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const events = await collect(e.stream(req()));
    expect(events.find((ev) => ev.type === 'subagent' && ev.event.type === 'background')).toBeDefined();
    expect(seen.filter((ev) => ev.type === 'helpers').at(-1)).toMatchObject({ chatId: req().chatId, helpers: [{ taskId: 'k1', callId: 'task-1', label: 'implementer' }] });
    expect(await e.stopHelper('nope', 'k1')).toBe(false);
    expect(await e.stopHelper(req().chatId, 'k1')).toBe(true);
    expect(stopTask).toHaveBeenCalledWith('k1');
    e.dispose();
  });

  it('keeps a process with a helper running past its idle time, and closes it once the helper is done', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { query } = withHelper();
      const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, liveIdleMs: 1_000 });
      const seen: EngineBackgroundEvent[] = [];
      e.onBackground((ev) => seen.push(ev));
      await collect(e.stream(req()));
      await vi.advanceTimersByTimeAsync(5_000);
      // Still kept: its helper is running.
      expect(seen.filter((ev) => ev.type === 'helpers').at(-1)).toMatchObject({ helpers: [{ taskId: 'k1' }] });
      expect(await e.stopHelper(req().chatId, 'k1')).toBe(true);
      e.dispose();
      expect(seen.filter((ev) => ev.type === 'helpers').at(-1)).toMatchObject({ helpers: [] });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ClaudeCodeChatEngine carrying on by itself (spec 2026-10-17-claude-background-helpers-design)', () => {
  type Script = (ctx: { options: Options; nextPrompt: () => Promise<SDKUserMessage> }) => AsyncGenerator<SDKMessage>;
  /** A fake Claude Code driven by one script for its whole life, so it can act between replies. */
  function scripted(script: Script) {
    const starts: Options[] = [];
    const query: QueryFn = ({ prompt, options }) => {
      starts.push(options);
      const it = prompt[Symbol.asyncIterator]();
      const gen = script({ options, nextPrompt: async () => (await it.next()).value as SDKUserMessage });
      return Object.assign(gen, { interrupt: async () => undefined, stopTask: async () => undefined, supportedModels: async () => [], accountInfo: async () => ({}) });
    };
    return { query, starts };
  }
  const msg = (o: object) => o as unknown as SDKMessage;
  const resultOf = (prompt: SDKUserMessage) => msg({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: [(prompt as { uuid?: string }).uuid] });
  const selfResult = () => msg({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3 }, user_message_uuids: [], origin: { kind: 'task-notification' } });
  /** The first reply: starts helper task-1 ("implementer") in the background. */
  async function* firstReply(nextPrompt: () => Promise<SDKUserMessage>, permissionMode = 'default'): AsyncGenerator<SDKMessage> {
    const p1 = await nextPrompt();
    yield init('sess-1', permissionMode);
    yield msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'task-1', name: 'Task', input: { description: 'implementer', prompt: 'fix it' } }] }, parent_tool_use_id: null });
    yield msg({ type: 'system', subtype: 'task_started', task_id: 'k1', tool_use_id: 'task-1', description: 'implementer', task_type: 'local_agent', is_backgrounded: true });
    yield msg({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task-1', content: 'Started in the background.' }] }, parent_tool_use_id: null });
    yield resultOf(p1);
  }
  const make = (query: QueryFn, requestApproval = vi.fn(async () => ({ allowed: true as const, grantedBy: 'policy' }))) => {
    const e = new ClaudeCodeChatEngine({ query, approvals: { requestApproval, recordAgentDenial: vi.fn() }, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    return { e, seen, requestApproval };
  };
  const selfStarts = (seen: EngineBackgroundEvent[]) => seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : []));

  it('a helper asking for a tool between replies gets a card against its helper, in auto mode through the classifier', async () => {
    let hookAnswer: unknown;
    const { query } = scripted(async function* ({ options, nextPrompt }) {
      yield* firstReply(nextPrompt, options?.permissionMode ?? 'default');
      yield msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } }] }, parent_tool_use_id: 'task-1' });
      await new Promise((r) => setTimeout(r, 0));
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      hookAnswer = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'c1' } as never, 'c1', { signal: new AbortController().signal });
      await new Promise(() => {});
    });
    const { e, requestApproval } = make(query);
    await collect(e.stream(req({ autoMode: true, messageId: 'm1' })));
    await vi.waitFor(() => expect(requestApproval).toHaveBeenCalled());
    const [, , , ctx, opts] = requestApproval.mock.calls[0]! as unknown as [unknown, unknown, unknown, ToolContext, { deferAsk?: boolean }];
    expect(ctx).toMatchObject({ messageId: 'm1', shownSubagent: { callId: 'task-1', label: 'implementer' } });
    expect(opts).toEqual({ deferAsk: true });
    await vi.waitFor(() => expect(hookAnswer).toBeDefined());
    e.dispose();
  });

  /** A first reply whose helper asks for `npm test` once `go` resolves; `hookAnswer` gets the hook's answer. */
  function helperAsksLater(go: Promise<void>, out: { hookAnswer?: unknown; options?: Options }) {
    return scripted(async function* ({ options, nextPrompt }) {
      out.options = options;
      yield* firstReply(nextPrompt, options?.permissionMode ?? 'default');
      yield msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } }] }, parent_tool_use_id: 'task-1' });
      await go;
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      out.hookAnswer = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'c1' } as never, 'c1', { signal: new AbortController().signal });
      await new Promise(() => {});
    });
  }

  it("a helper's call between replies still gets a card once its reply's signal is aborted, as TurnRunner aborts it when a reply ends", async () => {
    let go!: () => void;
    const out: { hookAnswer?: unknown } = {};
    const { query } = helperAsksLater(new Promise<void>((r) => (go = r)), out);
    const { e, requestApproval } = make(query);
    const controller = new AbortController();
    await collect(e.stream(req({ messageId: 'm1', signal: controller.signal })));
    controller.abort();
    go();
    await vi.waitFor(() => expect(out.hookAnswer).toBeDefined());
    expect(requestApproval).toHaveBeenCalled();
    expect(out.hookAnswer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    e.dispose();
  });

  it("gates a helper's call between replies with the chat's current Auto, plan mode and policy", async () => {
    let go!: () => void;
    const out: { hookAnswer?: unknown } = {};
    const { query } = helperAsksLater(new Promise<void>((r) => (go = r)), out);
    const current = { fs: 'read' as const, shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' as const };
    const requestApproval = vi.fn(async () => ({ allowed: true as const, grantedBy: 'policy' }));
    const e = new ClaudeCodeChatEngine({
      query,
      approvals: { requestApproval, recordAgentDenial: vi.fn() },
      listEndpointModels: async () => [],
      baseEnv: { PATH: '/bin' },
      chatSettings: () => ({ autoMode: false, planMode: true, policy: current }),
    });
    await collect(e.stream(req({ autoMode: true, messageId: 'm1' })));
    go();
    await vi.waitFor(() => expect(requestApproval).toHaveBeenCalled());
    const [, , policy, ctx, opts] = requestApproval.mock.calls[0]! as unknown as [unknown, unknown, unknown, ToolContext, { deferAsk?: boolean } | undefined];
    expect(policy).toEqual(current);
    expect(opts?.deferAsk).not.toBe(true);
    expect(ctx.plan).toBeDefined();
    expect(ctx.plan!.approved).toBe(false);
    e.dispose();
  });

  it("a scheduled run's helper between replies keeps the schedule's Auto, not the chat's", async () => {
    for (const [scheduleAuto, chatAuto] of [[true, false], [false, true]] as const) {
      let go!: () => void;
      const out: { hookAnswer?: unknown } = {};
      const { query } = helperAsksLater(new Promise<void>((r) => (go = r)), out);
      const requestApproval = vi.fn(async () => ({ allowed: true as const, grantedBy: 'policy' }));
      const e = new ClaudeCodeChatEngine({
        query,
        approvals: { requestApproval, recordAgentDenial: vi.fn() },
        listEndpointModels: async () => [],
        baseEnv: { PATH: '/bin' },
        chatSettings: () => ({ autoMode: chatAuto, planMode: false, policy: profile().toolPolicy }),
      });
      await collect(e.stream(req({ unattended: true, autoMode: scheduleAuto, messageId: 'm1' })));
      go();
      await vi.waitFor(() => expect(requestApproval).toHaveBeenCalled());
      const [, , , ctx, opts] = requestApproval.mock.calls[0]! as unknown as [unknown, unknown, unknown, ToolContext, { deferAsk?: boolean } | undefined];
      expect(opts?.deferAsk === true).toBe(scheduleAuto);
      expect(ctx.unattended).toBe(true);
      expect(ctx.unattendedAuto === true).toBe(scheduleAuto);
      e.dispose();
    }
  });

  it("refuses a helper's call between replies once its chat is gone", async () => {
    let go!: () => void;
    const out: { hookAnswer?: unknown } = {};
    const { query } = helperAsksLater(new Promise<void>((r) => (go = r)), out);
    const requestApproval = vi.fn(async () => ({ allowed: true as const, grantedBy: 'policy' }));
    const e = new ClaudeCodeChatEngine({ query, approvals: { requestApproval, recordAgentDenial: vi.fn() }, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, chatSettings: () => null });
    await collect(e.stream(req({ messageId: 'm1' })));
    go();
    await vi.waitFor(() => expect(out.hookAnswer).toBeDefined());
    expect(out.hookAnswer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(requestApproval).not.toHaveBeenCalled();
    e.dispose();
  });

  it('audits a classifier denial of a helper call between replies against its helper', async () => {
    const out: { options?: Options } = {};
    const { query } = helperAsksLater(new Promise<void>(() => {}), out);
    const recordAgentDenial = vi.fn();
    const e = new ClaudeCodeChatEngine({ query, approvals: { requestApproval: vi.fn(), recordAgentDenial }, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    await collect(e.stream(req({ autoMode: true, messageId: 'm1' })));
    await new Promise((r) => setTimeout(r, 0));
    const denied = out.options!.hooks!.PermissionDenied![0]!.hooks[0]!;
    await denied({ hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'c1', reason: 'risky' } as never, 'c1', { signal: new AbortController().signal });
    expect(recordAgentDenial).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm1', chatId: 'chat' }), 'Bash', expect.anything(), 'risky');
    e.dispose();
  });

  it("a helper's call between replies still gets its card when Claude Code asks before OtherBench has read which helper made it", async () => {
    let hookAnswer: unknown;
    const { query } = scripted(async function* ({ options, nextPrompt }) {
      yield* firstReply(nextPrompt);
      await new Promise((r) => setTimeout(r, 0));
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      // The hook comes first; the helper's message naming the call is read after.
      const asked = hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'c1' } as never, 'c1', { signal: new AbortController().signal });
      await new Promise((r) => setTimeout(r, 20));
      yield msg({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } }] }, parent_tool_use_id: 'task-1' });
      hookAnswer = await asked;
      await new Promise(() => {});
    });
    const { e, requestApproval } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(hookAnswer).toBeDefined());
    expect(requestApproval).toHaveBeenCalled();
    expect(hookAnswer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    e.dispose();
  });

  it('a call between replies with no known helper is refused', async () => {
    let hookAnswer: unknown;
    const { query } = scripted(async function* ({ options, nextPrompt }) {
      yield* firstReply(nextPrompt, options?.permissionMode ?? 'default');
      await new Promise((r) => setTimeout(r, 0));
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      hookAnswer = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'stranger' } as never, 'stranger', { signal: new AbortController().signal });
      await new Promise(() => {});
    });
    const { e, requestApproval } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(hookAnswer).toBeDefined());
    expect(hookAnswer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(requestApproval).not.toHaveBeenCalled();
    e.dispose();
  });

  it('a turn Claude Code starts by itself becomes a self-start the handler runs', async () => {
    const { query } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewed.');
      yield selfResult();
      await nextPrompt();
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    const start = selfStarts(seen)[0]!;
    expect(start).toMatchObject({ chatId: req().chatId, afterMessageId: 'm1', notice: 'Carried on after the helper "implementer" reported back.', unattended: false });
    const events = await collect(start.run(req({ messageId: 'm-self' })));
    expect(events[0]).toMatchObject({ type: 'engine-meta', meta: { engine: 'claude_code', sessionId: 'sess-1' } });
    expect(events.filter((ev) => ev.type === 'text-delta')).toEqual([{ type: 'text-delta', text: 'Reviewed.' }]);
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
    e.dispose();
  });

  it('a self-started reply counts as use: a process idle for longer goes first when room is needed', async () => {
    let helperReports!: () => void;
    const reported = new Promise<void>((resolve) => (helperReports = resolve));
    let processes = 0;
    const { query, starts } = scripted(async function* ({ nextPrompt }) {
      processes += 1;
      if (processes === 1) {
        yield* firstReply(nextPrompt);
        await reported;
        yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
        yield delta('Reviewed.');
        yield selfResult();
      } else {
        const prompt = await nextPrompt();
        yield init(`sess-${processes}`);
        yield resultOf(prompt);
      }
      await nextPrompt();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, maxLive: 2 });
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const later = () => new Promise((resolve) => setTimeout(resolve, 5));
    await collect(e.stream(req({ messageId: 'm1' })));
    await later();
    await collect(e.stream(req({ chatId: 'other-chat', messageId: 'm2' })));
    await later();
    helperReports();
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    await collect(selfStarts(seen)[0]!.run(req({ messageId: 'm-self' })));
    await later();
    await collect(e.stream(req({ chatId: 'third-chat', messageId: 'm3' })));
    expect(starts[0]!.abortController?.signal.aborted).toBe(false);
    expect(starts[1]!.abortController?.signal.aborted).toBe(true);
    e.dispose();
  });

  it('a self-started reply on another Claude account says so in its meta', async () => {
    const VH: ClaudeAccountRef = { slug: 'vh', name: 'VH', configDir: join(ws, '.claude-vh') };
    const { query, starts } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewed.');
      yield selfResult();
      await nextPrompt();
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1', claudeAccount: VH })));
    expect(starts[0]!.env?.['CLAUDE_CONFIG_DIR']).toBe(VH.configDir);
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    const events = await collect(selfStarts(seen)[0]!.run(req({ messageId: 'm-self', claudeAccount: VH })));
    expect(events[0]).toMatchObject({ type: 'engine-meta', meta: { engine: 'claude_code', sessionId: 'sess-1', backend: 'claude:vh', account: 'vh' } });
    e.dispose();
  });

  it('a self-started reply names the account its process runs on, not the one the chat has moved to', async () => {
    const config = mkdtempSync(join(tmpdir(), 'otherbench-cfg-vh-'));
    mkdirSync(join(config, 'skills', 'x'), { recursive: true });
    const VH: ClaudeAccountRef = { slug: 'vh', name: 'VH', configDir: config };
    let decision: unknown;
    const { query } = scripted(async function* ({ options, nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewed.');
      // The self-started turn reads one of the VH account's skills: its gate allows VH's folder, not main's.
      await new Promise((r) => setTimeout(r, 20));
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      decision = await pre({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(config, 'skills', 'x', 'SKILL.md') }, tool_use_id: 'r' } as never, 'r', { signal: new AbortController().signal });
      yield selfResult();
      await nextPrompt();
    });
    const { e, seen } = make(query);
    try {
      await collect(e.stream(req({ messageId: 'm1', claudeAccount: VH })));
      await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
      // The chat has moved to main since: the server's request says so.
      const events = await collect(selfStarts(seen)[0]!.run(req({ messageId: 'm-self', claudeAccount: MAIN_ACCOUNT })));
      expect(events[0]).toMatchObject({ type: 'engine-meta', meta: { backend: 'claude:vh', account: 'vh' } });
      expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
      e.dispose();
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
  });

  it('a self-started reply that hits the usage limit says when it resets', async () => {
    const { query } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewing');
      yield msg({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1700000000 } });
      yield msg({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['error'], usage: {}, user_message_uuids: [], origin: { kind: 'task-notification' } });
      await nextPrompt();
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    const events = await collect(selfStarts(seen)[0]!.run(req({ messageId: 'm-self' })));
    expect(events).toContainEqual({ type: 'error', error: expect.objectContaining({ kind: 'rate_limit', message: expect.stringContaining('resets') }) });
    e.dispose();
  });

  it("a scheduled run's self-start carries on unattended, with the schedule's Auto", async () => {
    for (const autoMode of [true, false]) {
      const { query } = scripted(async function* ({ options, nextPrompt }) {
        yield* firstReply(nextPrompt, options?.permissionMode ?? 'default');
        yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
        yield delta('Reviewed.');
        yield selfResult();
        await nextPrompt();
      });
      const { e, seen } = make(query);
      await collect(e.stream(req({ messageId: 'm1', unattended: true, autoMode })));
      await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
      const start = selfStarts(seen)[0]!;
      expect(start.unattended).toBe(true);
      expect(start.unattendedAuto === true).toBe(autoMode);
      e.dispose();
    }
  });

  it("a self-started reply whose process ends before the turn's result ends in an error, not as complete", async () => {
    const { query } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewing');
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    const events = await collect(selfStarts(seen)[0]!.run(req({ messageId: 'm-self' })));
    expect(events.some((ev) => ev.type === 'error')).toBe(true);
    expect(events.some((ev) => ev.type === 'finish')).toBe(false);
    e.dispose();
  });

  it("a later turn Claude Code starts by itself, with no helper finished since, doesn't name the earlier helper", async () => {
    const { query } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewed.');
      yield selfResult();
      yield delta('Something else.');
      yield selfResult();
      await nextPrompt();
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(2));
    expect(selfStarts(seen).map((s) => s.notice)).toEqual(['Carried on after the helper "implementer" reported back.', 'Carried on after a background task finished.']);
    for (const start of selfStarts(seen)) start.decline();
    e.dispose();
  });

  it('a reply stopped while it waits for a process busy with a turn Claude Code started ends at once, and leaves the process for the next message', async () => {
    let finishSelf!: () => void;
    const selfDone = new Promise<void>((resolve) => (finishSelf = resolve));
    const { query, starts } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k1', status: 'completed', summary: 'Fixed.', output_file: '' });
      yield delta('Reviewing');
      await selfDone;
      yield selfResult();
      const p2 = await nextPrompt();
      yield delta('two');
      yield resultOf(p2);
      await nextPrompt();
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    selfStarts(seen)[0]!.decline();

    const controller = new AbortController();
    const waiting = collect(e.stream(followUp({ signal: controller.signal })));
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();
    const outcome = await Promise.race([waiting.then(() => 'ended'), new Promise((r) => setTimeout(() => r('still waiting'), 200))]);
    expect(outcome).toBe('ended');

    finishSelf();
    const next = await collect(e.stream(followUp()));
    expect(next.flatMap((ev) => (ev.type === 'text-delta' ? [ev.text] : [])).join('')).toBe('two');
    expect(starts).toHaveLength(1);
    e.dispose();
  });

  it('declined self-start is drained, and the next reply is unaffected', async () => {
    const { query, starts } = scripted(async function* ({ nextPrompt }) {
      yield* firstReply(nextPrompt);
      yield delta('stray');
      yield selfResult();
      const p2 = await nextPrompt();
      yield delta('two');
      yield resultOf(p2);
    });
    const { e, seen } = make(query);
    await collect(e.stream(req({ messageId: 'm1' })));
    await vi.waitFor(() => expect(selfStarts(seen)).toHaveLength(1));
    selfStarts(seen)[0]!.decline();
    const events = await collect(e.stream(followUp()));
    expect(events.filter((ev) => ev.type === 'text-delta')).toEqual([{ type: 'text-delta', text: 'two' }]);
    expect(starts).toHaveLength(1);
    e.dispose();
  });

  it('self-start waits for the attached reply: a helper finishing mid-reply starts nothing until the reply ends', async () => {
    const { query } = scripted(async function* ({ nextPrompt }) {
      const p1 = await nextPrompt();
      yield init();
      yield msg({ type: 'system', subtype: 'task_notification', task_id: 'k9', status: 'completed', summary: 'x', output_file: '' });
      yield delta('still mine');
      yield resultOf(p1);
      await nextPrompt();
    });
    const { e, seen } = make(query);
    const events = await collect(e.stream(req({ messageId: 'm1' })));
    expect(events.filter((ev) => ev.type === 'text-delta')).toEqual([{ type: 'text-delta', text: 'still mine' }]);
    expect(selfStarts(seen)).toHaveLength(0);
    e.dispose();
  });
});

describe('ClaudeCodeChatEngine slash commands', () => {
  const sys = (o: Record<string, unknown>): SDKMessage => ({ type: 'system', ...o }) as unknown as SDKMessage;
  const boundary = (trigger: 'manual' | 'auto', pre = 100, post = 10): SDKMessage => sys({ subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: pre, post_tokens: post, duration_ms: 5 } });
  const commandResult = (): SDKMessage => ({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 0, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } }) as unknown as SDKMessage;
  const compactMessage = (extra: CanonMessage['parts'] = []): CanonMessage =>
    ({ ...user(''), id: 'u2', parts: [{ type: 'context', kind: 'compact', focus: 'keep x' }, ...extra] as CanonMessage['parts'] });
  const compactReq = (last: CanonMessage, o: Partial<EngineRequest> = {}): EngineRequest => followUp({ messages: [user('q1'), answered(), last], ...o });
  const promptContent = (p: SDKUserMessage): unknown => (p.message as { content: unknown }).content;
  const promptText = (p: SDKUserMessage): string => ((p.message as { content: { text?: string }[] }).content[0]!.text ?? '');
  /** What Claude Code did for /compact in the live probe (fixtures README, "Slash commands"), the hook call optional. */
  const compactTurn = (opts: { hook: boolean }) =>
    async function* ({ options }: { options: Options }): AsyncGenerator<SDKMessage> {
      yield init('sess-1');
      yield sys({ subtype: 'status', status: 'compacting' });
      if (opts.hook) {
        const hook = options.hooks!.PostCompact![0]!.hooks[0]!;
        expect(await hook({ hook_event_name: 'PostCompact', trigger: 'manual', compact_summary: 'S' } as never, undefined, { signal: new AbortController().signal })).toEqual({});
      }
      yield sys({ subtype: 'status', status: null });
      yield init('sess-1');
      yield boundary('manual');
      yield { type: 'user', message: { role: 'user', content: 'summary as the model sees it' }, parent_tool_use_id: null } as unknown as SDKMessage;
      yield { type: 'user', message: { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' }, parent_tool_use_id: null } as unknown as SDKMessage;
      yield commandResult();
    };

  it('compact continues the session and yields its summary', async () => {
    const { query, calls } = fakeQuery(compactTurn({ hook: true }));
    const events = await collect(engine(query).stream(compactReq(compactMessage())));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe('sess-1');
    expect(promptContent(calls[0]!.prompt)).toEqual([{ type: 'text', text: '/compact keep x' }]);
    const types = events.map((e) => e.type);
    expect(types.slice(-2)).toEqual(['context-summary', 'finish']);
    expect(events.at(-2)).toEqual({ type: 'context-summary', text: 'S', preTokens: 100, postTokens: 10 });
    // The second init after compaction is the same session: no second engine-meta, no error.
    expect(types.filter((t) => t === 'engine-meta')).toHaveLength(1);
    expect(types).not.toContain('error');
  });

  it('compact without a focus sends a bare /compact', async () => {
    const { query, calls } = fakeQuery(compactTurn({ hook: true }));
    await collect(engine(query).stream(compactReq({ ...compactMessage(), parts: [{ type: 'context', kind: 'compact' }] as CanonMessage['parts'] })));
    expect(promptContent(calls[0]!.prompt)).toEqual([{ type: 'text', text: '/compact' }]);
  });

  it('compact sends only the command text', async () => {
    const { query, calls } = fakeQuery(compactTurn({ hook: true }));
    await collect(engine(query).stream(compactReq(compactMessage([{ type: 'text', text: '(Artifacts in this chat: a.html)' }] as CanonMessage['parts']))));
    expect(promptContent(calls[0]!.prompt)).toEqual([{ type: 'text', text: '/compact keep x' }]);
  });

  it('a handover sends only the fixed summary prompt on the continued session', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield delta('## Goal'); yield success(); });
    const handoverMessage: CanonMessage = { ...user(''), id: 'u2', parts: [{ type: 'handover-request' }] };
    const events = await collect(engine(query).stream(compactReq(handoverMessage, { handover: true })));
    expect(calls).toHaveLength(1);
    expect(promptContent(calls[0]!.prompt)).toEqual([{ type: 'text', text: HANDOVER_PROMPT }]);
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('a handover with no session to continue is refused', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield success(); });
    const events = await collect(engine(query).stream(req({ messages: [{ ...user(''), id: 'u1', parts: [{ type: 'handover-request' }] }], handover: true })));
    expect(events).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: NOTHING_TO_HAND_OVER } }]);
    expect(calls).toHaveLength(0);
  });

  it('compact with no session to continue is refused', async () => {
    const { query, calls } = fakeQuery(compactTurn({ hook: true }));
    const events = await collect(engine(query).stream(req({ messages: [{ ...compactMessage(), id: 'u1' }] })));
    expect(events).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: NOTHING_TO_COMPACT } }]);
    expect(calls).toHaveLength(0);
  });

  it("Claude Code's own clear is never sent, in any case, on a new or continued session", async () => {
    for (const text of ['/clear now', '/Clear', '/RESET it', '/new']) {
      const { query, calls } = fakeQuery(compactTurn({ hook: true }));
      const last: CanonMessage = { ...user(text), id: 'u2' };
      for (const r of [compactReq(last), req({ messages: [{ ...last, id: 'u1' }] })]) {
        const events = await collect(engine(query).stream(r));
        expect(events).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: CLEAR_ON_ITS_OWN } }]);
      }
      expect(calls).toHaveLength(0);
    }
  });

  it('compact on a session that is gone is refused, without the new-session notice', async () => {
    const { query, calls } = fakeQuery(async function* () {
      yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-1'], usage: {} } as unknown as SDKMessage;
    });
    const events = await collect(engine(query).stream(compactReq(compactMessage())));
    expect(calls).toHaveLength(1);
    expect(events).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: NOTHING_TO_COMPACT } }]);
  });

  it('compact that never reports a summary errors', async () => {
    const { query } = fakeQuery(compactTurn({ hook: false }));
    const events = await collect(engine(query).stream(compactReq(compactMessage())));
    const types = events.map((e) => e.type);
    expect(types).not.toContain('finish');
    expect(types).not.toContain('context-summary');
    expect(events.at(-1)).toEqual({ type: 'error', error: { kind: 'unknown', retryable: false, message: 'Claude Code finished without compacting.' } });
  });

  it("a failed compact shows Claude Code's own reason", async () => {
    // Built-ins fail with a stderr user message and a success result (fixtures README, Q3 /security-review).
    const { query } = fakeQuery(async function* () {
      yield init('sess-1');
      yield { type: 'user', message: { role: 'user', content: '<local-command-stderr>Error: Not enough messages to compact.\n</local-command-stderr>' }, parent_tool_use_id: null } as unknown as SDKMessage;
      yield commandResult();
    });
    const events = await collect(engine(query).stream(compactReq(compactMessage())));
    expect(events.map((e) => e.type)).not.toContain('finish');
    expect(events.at(-1)).toEqual({ type: 'error', error: { kind: 'unknown', retryable: false, message: 'Error: Not enough messages to compact.' } });
  });

  it('a second init mid-turn does not re-run the auto-mode check', async () => {
    // Auto switched off mid-reply: the init after compaction says default, which must not read as auto being unavailable.
    let inits = 0;
    const { query } = fakeQuery(async function* (ctx) {
      for await (const m of compactTurn({ hook: true })(ctx)) {
        if ((m as { subtype?: unknown }).subtype !== 'init') yield m;
        else yield init('sess-1', inits++ === 0 ? 'auto' : 'default');
      }
    });
    const events = await collect(engine(query).stream(compactReq(compactMessage(), { autoMode: true })));
    expect(events.map((e) => e.type)).not.toContain('error');
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('auto compaction is a notice', async () => {
    const { query } = fakeQuery(async function* () { yield init(); yield boundary('auto', 150_000, 20_000); yield delta('carrying on'); yield success(); });
    const events = await collect(engine(query).stream(followUp()));
    expect(events).toContainEqual({ type: 'notice', text: 'Claude Code compacted the context automatically.' });
    expect(events.map((e) => e.type)).not.toContain('context-summary');
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('a manual summary outside a compact reply is ignored', async () => {
    const { query } = fakeQuery(compactTurn({ hook: true }));
    const events = await collect(engine(query).stream(followUp()));
    expect(events.map((e) => e.type)).not.toContain('context-summary');
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });

  it('a command in a fresh session goes first', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const prev: CanonMessage = { ...user('earlier answer'), id: 'a1', role: 'assistant' };
    await collect(engine(query).stream(req({ messages: [user('q1'), prev, { ...user('/echo-args hi'), id: 'u2' }] })));
    const text = promptText(calls[0]!.prompt);
    expect(text.startsWith('/echo-args hi\n\n<otherbench-history>')).toBe(true);
    expect(text).toContain('earlier answer');
  });

  it('a command leaves out later text parts', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const last: CanonMessage = { ...user(''), id: 'u2', parts: [{ type: 'text', text: '/echo-args hi' }, { type: 'text', text: '(Artifacts in this chat: a.html)' }] };
    await collect(engine(query).stream(followUp({ messages: [user('q1'), answered(), last] })));
    expect(calls[0]!.options.resume).toBe('sess-1');
    expect(promptContent(calls[0]!.prompt)).toEqual([{ type: 'text', text: '/echo-args hi' }]);
  });

  it('text that does not start with a command keeps all its text parts', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const last: CanonMessage = { ...user(''), id: 'u2', parts: [{ type: 'text', text: 'see /echo-args' }, { type: 'text', text: 'note' }] };
    await collect(engine(query).stream(followUp({ messages: [user('q1'), answered(), last] })));
    expect(promptText(calls[0]!.prompt)).toBe('see /echo-args\nnote');
  });

  it('a command answered without stream deltas reaches the reply (/context)', async () => {
    const table = '## Context Usage\n\n| Category | Tokens |\n|---|---|\n| Messages | 120 |';
    const { query } = fakeQuery(async function* () {
      yield init();
      yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: table }] }, parent_tool_use_id: null } as unknown as SDKMessage;
      yield commandResult();
    });
    const events = await collect(engine(query).stream(followUp({ messages: [user('q1'), answered(), { ...user('/context'), id: 'u2' }] })));
    expect(events.filter((e) => e.type === 'text-delta')).toEqual([{ type: 'text-delta', text: table }]);
    expect(events.at(-1)).toMatchObject({ type: 'finish' });
  });
});

describe("the user's skills, read-only in every Claude Code reply", () => {
  const sig = () => ({ signal: new AbortController().signal });
  it("lets a skill read its own files, and refuses a write there and a read of the config folder's login", async () => {
    const config = mkdtempSync(join(tmpdir(), 'otherbench-cfg-'));
    mkdirSync(join(config, 'skills', 'claude-setup'), { recursive: true });
    const standard = join(config, 'skills', 'claude-setup', 'standard.md');
    const out: unknown[] = [];
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      for (const [tool, input] of [['Read', { file_path: standard }], ['Write', { file_path: standard, content: 'x' }], ['Read', { file_path: join(config, '.credentials.json') }]] as const) {
        out.push(await pre({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: tool } as never, tool, sig()));
      }
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin', CLAUDE_CONFIG_DIR: config } });
    try {
      await collect(e.stream(req()));
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
    const decisions = out.map((o) => (o as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision);
    expect(decisions).toEqual(['allow', 'deny', 'deny']);
  });
});

describe("the claude-setup standard's secrets inside Claude Code's own search", () => {
  it('gives every process deny rules for them, so Grep and Glob over a folder leave them out', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1'); yield success(); });
    await collect(engine(query).stream(req()));
    await collect(engine(query).stream(req({ workspaceRoot: null })));
    for (const call of calls) {
      const settings = call.options.settings as { disableSkillShellExecution?: boolean; permissions?: { deny?: string[] } };
      expect(settings.disableSkillShellExecution).toBe(true);
      expect(settings.permissions?.deny).toEqual(expect.arrayContaining(['Read(**/.env)', 'Read(**/.env.*)', 'Read(**/.claude/certificates/**)', 'Edit(**/.claude/certificates/**)']));
    }
  });
});

describe('ClaudeCodeChatEngine notes sent while a reply runs (spec 2026-10-18-send-while-replying)', () => {
  type Fake = ReturnType<typeof noteQuery>;
  const uuidOf = (m: SDKUserMessage): string => (m as { uuid?: string }).uuid!;
  const contentOf = (m: SDKUserMessage): unknown => (m.message as { content: unknown }).content;
  const lifecycle = (uuid: string, state: string) => ({ type: 'command_lifecycle', command_uuid: uuid, state });
  const resultNaming = (uuids: string[], subtype = 'success') =>
    ({ type: 'result', subtype, is_error: subtype !== 'success', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, user_message_uuids: uuids });
  const note = (id: string, text = 'also this', attachments: { attachmentId: string; mime: string; filename: string }[] = []) => ({ id, text, attachments });
  /** The events a test checks the order of, as short lines. */
  const shape = (events: EngineEvent[]): string[] =>
    events.flatMap((ev) => {
      if (ev.type === 'text-delta') return [`text ${ev.text}`];
      if (ev.type === 'note-picked') return [`note-picked ${ev.noteId}`];
      if (ev.type === 'tool-call' || ev.type === 'tool-result') return [`${ev.type} ${ev.id}`];
      if (ev.type === 'finish' || ev.type === 'error') return [ev.type];
      return [];
    });

  /** Starts reply `r` on `f`, plays its init (with `capabilities`) and text "A", and waits until the reply has read them. */
  async function running(e: ClaudeCodeChatEngine, f: Fake, r: EngineRequest = req(), capabilities = NOTE_CAPABILITIES) {
    const events: EngineEvent[] = [];
    const before = f.pushed.length;
    const done = (async () => { for await (const ev of e.stream(r)) events.push(ev); })();
    await vi.waitFor(() => expect(f.pushed).toHaveLength(before + 1));
    f.emit({ ...(init() as object), capabilities });
    f.emit(delta('A'));
    await vi.waitFor(() => expect(events.some((ev) => ev.type === 'text-delta')).toBe(true));
    return { events, done, uuid: uuidOf(f.pushed[before]!) };
  }

  it("sendToReply pushes the note into the running reply's process with the note id as uuid", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    expect(await e.sendToReply('m1', note('n1'))).toBe(true);
    await vi.waitFor(() => expect(f.pushed).toHaveLength(2));
    expect(f.pushed[1]).toMatchObject({ type: 'user', uuid: 'n1', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'also this' }] } });
    f.emit(resultNaming([r.uuid]));
    await r.done;
    e.dispose();
  });

  it("sendToReply is false for a reply that isn't running, and when Claude Code lacks msg_lifecycle_v1", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    expect(await e.sendToReply('nope', note('n0'))).toBe(false);
    f.emit(resultNaming([r.uuid]));
    await r.done;
    // The reply has ended.
    expect(await e.sendToReply('m1', note('n1'))).toBe(false);
    expect(f.pushed).toHaveLength(1);
    e.dispose();

    const old = noteQuery();
    const e2 = engine(old.query);
    const r2 = await running(e2, old, req(), ['interrupt_cancel_queued_v1']);
    expect(await e2.sendToReply('m1', note('n1'))).toBe(false);
    expect(old.pushed).toHaveLength(1);
    old.emit(resultNaming([r2.uuid]));
    await r2.done;
    e2.dispose();
  });

  it('an image attachment goes as an image block; a file becomes a not-sent line', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const load = vi.fn(async (id: string) => (id === 'shot' ? FAKE_PNG : Buffer.from('%PDF-1.7')));
    const size = (id: string) => (id === 'huge' ? MAX_REQUEST_ATTACHMENT_BYTES + 1 : 10);
    const r = await running(e, f, req({ loadAttachment: load, attachmentSize: size }));
    const shot = { attachmentId: 'shot', mime: 'image/png', filename: 'shot.png' };
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: FAKE_PNG.toString('base64') } };
    expect(await e.sendToReply('m1', note('n1', 'look', [shot, { attachmentId: 'doc', mime: 'application/pdf', filename: 'spec.pdf' }, { attachmentId: 'huge', mime: 'image/png', filename: 'huge.png' }]))).toBe(true);
    expect(await e.sendToReply('m1', note('n2', '', [shot]))).toBe(true);
    await vi.waitFor(() => expect(f.pushed).toHaveLength(3));
    expect(contentOf(f.pushed[1]!)).toEqual([
      { type: 'text', text: "look\n(spec.pdf wasn't sent: Claude Code only takes images.)\n(huge.png wasn't sent: Claude Code only takes images.)" },
      image,
    ]);
    // No text, so no text block.
    expect(contentOf(f.pushed[2]!)).toEqual([image]);
    // Neither the file nor the image over the cap is read.
    expect(load.mock.calls.map(([id]) => id)).toEqual(['shot', 'shot']);
    f.emit(resultNaming([r.uuid]));
    await r.done;
    e.dispose();
  });

  it('a note taken back while its images are read is known meanwhile, withdrawn, and never pushed', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    let release!: (b: Buffer) => void;
    const load = vi.fn(() => new Promise<Buffer>((resolve) => { release = resolve; }));
    const r = await running(e, f, req({ loadAttachment: load, attachmentSize: () => 10 }));
    const sending = e.sendToReply('m1', note('n1', 'look', [{ attachmentId: 'shot', mime: 'image/png', filename: 'shot.png' }]));
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    // Mid-read the engine still has it, so the server never takes it as lost.
    expect(e.knowsNote('n1')).toBe(true);
    expect(await e.withdrawNote('n1')).toBe(true);
    release(FAKE_PNG);
    expect(await sending).toBe(false);
    expect(f.pushed).toHaveLength(1);
    expect(e.knowsNote('n1')).toBe(false);
    f.emit(resultNaming([r.uuid]));
    await r.done;
    e.dispose();
  });

  it('a note Claude Code starts mid-turn yields note-picked between the text around it', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit(lifecycle('n1', 'queued'));
    f.emit(lifecycle('n1', 'started'));
    f.emit(delta('B'));
    f.emit(resultNaming([r.uuid, 'n1']));
    await r.done;
    expect(shape(r.events)).toEqual(['text A', 'note-picked n1', 'text B', 'finish']);
    e.dispose();
  });

  it("a note picked during a tool step comes after that step's tool results, never between a call and its result", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] }, parent_tool_use_id: null });
    f.emit(lifecycle('n1', 'queued'));
    f.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'a.txt' }] }, parent_tool_use_id: null });
    // Claude Code reads a pushed message only at a step boundary, after the step's tool results.
    f.emit(lifecycle('n1', 'started'));
    f.emit(delta('B'));
    f.emit(resultNaming([r.uuid, 'n1']));
    await r.done;
    expect(shape(r.events)).toEqual(['text A', 'tool-call c1', 'tool-result c1', 'note-picked n1', 'text B', 'finish']);
    e.dispose();
  });

  it("a note started after the reply's result is not picked in that reply", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit(resultNaming([r.uuid]));
    f.emit(lifecycle('n1', 'started'));
    await r.done;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(shape(r.events)).toEqual(['text A', 'finish']);
    // It's Claude Code's now: there is nothing left to take back.
    expect(await e.withdrawNote('n1')).toBe(false);
    expect(f.cancels).toEqual([]);
    e.dispose();
  });

  it('withdrawNote cancels a queued note through cancelAsyncMessage, and is false once Claude Code has started it', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    expect(await e.withdrawNote('n1')).toBe(true);
    expect(f.cancels).toEqual(['n1']);
    expect(await e.withdrawNote('n1')).toBe(false);

    await e.sendToReply('m1', note('n2'));
    f.emit(lifecycle('n2', 'started'));
    await vi.waitFor(() => expect(r.events).toContainEqual({ type: 'note-picked', noteId: 'n2' }));
    expect(await e.withdrawNote('n2')).toBe(false);
    expect(f.cancels).toEqual(['n1']);
    f.emit(resultNaming([r.uuid, 'n2']));
    await r.done;
    e.dispose();
  });

  it('withdrawNote is false when Claude Code says the note had already started', async () => {
    const f = noteQuery({ cancelled: false });
    const e = engine(f.query);
    const r = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    expect(await e.withdrawNote('n1')).toBe(false);
    expect(f.cancels).toEqual(['n1']);
    // Still tracked, so it's picked where Claude Code reads it.
    f.emit(lifecycle('n1', 'started'));
    f.emit(resultNaming([r.uuid, 'n1']));
    await r.done;
    expect(shape(r.events)).toEqual(['text A', 'note-picked n1', 'finish']);
    e.dispose();
  });

  it("Stop cancels the reply's own notes, then interrupts without cancel_queued (which would drop a helper's report)", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const controller = new AbortController();
    // This Claude Code offers interrupt_cancel_queued_v1; it still isn't used.
    const r = await running(e, f, req({ signal: controller.signal }));
    await e.sendToReply('m1', note('n1'));
    await e.sendToReply('m1', note('n2'));
    f.emit(lifecycle('n1', 'started'));
    await vi.waitFor(() => expect(r.events).toContainEqual({ type: 'note-picked', noteId: 'n1' }));
    controller.abort();
    await r.done;
    // Only the note not yet started is cancelled, before the interrupt, which has no arguments.
    expect(f.log).toEqual(['cancel n2', 'interrupt']);
    // The note already picked stays where it was read.
    expect(shape(r.events)).toEqual(['text A', 'note-picked n1']);
    // Claude Code confirmed the cancel: the note is no longer this engine's to take back...
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await e.withdrawNote('n2')).toBe(false);
    expect(f.cancels).toEqual(['n2']);
    // ...and never lands in a later turn.
    f.emit(resultNaming([r.uuid], 'error_during_execution'));
    const next = await running(e, f, followUp());
    f.emit(lifecycle('n2', 'started'));
    f.emit(resultNaming([next.uuid]));
    await next.done;
    expect(shape(next.events)).toEqual(['text A', 'finish']);
    e.dispose();
  });

  /** A first reply on `f`, then a turn Claude Code starts by itself (text "Reviewing"), run as reply m-self; resolves once that reply is running. */
  async function selfStartedReply(e: ClaudeCodeChatEngine, f: Fake, over: Partial<EngineRequest> = {}) {
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const first = await running(e, f);
    f.emit(resultNaming([first.uuid]));
    await first.done;
    f.emit(delta('Reviewing'));
    await vi.waitFor(() => expect(seen.some((ev) => ev.type === 'self-start')).toBe(true));
    const start = seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : []))[0]!;
    const events: EngineEvent[] = [];
    const done = (async () => { for await (const ev of start.run(req({ messageId: 'm-self', ...over }))) events.push(ev); })();
    await vi.waitFor(() => expect(events.some((ev) => ev.type === 'text-delta')).toBe(true));
    return { events, done, seen };
  }
  const selfFailure = () => ({ ...resultNaming([], 'error_during_execution'), origin: { kind: 'task-notification' } });

  it('a reply that fails cancels its unstarted notes in Claude Code', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    // A self-started reply stays in its process when it fails.
    const r = await selfStartedReply(e, f);
    expect(await e.sendToReply('m-self', note('n1'))).toBe(true);
    expect(await e.sendToReply('m-self', note('n2'))).toBe(true);
    f.emit(lifecycle('n1', 'started'));
    f.emit(selfFailure());
    await r.done;
    expect(shape(r.events)).toEqual(['text Reviewing', 'note-picked n1', 'error']);
    expect(f.cancels).toEqual(['n2']);
    // Forgotten once Claude Code confirmed the cancel: withdrawing finds nothing to ask about.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await e.withdrawNote('n2')).toBe(false);
    expect(f.cancels).toEqual(['n2']);
    e.dispose();
  });

  it('a note Claude Code had already started when a failed reply cancels it stays tracked', async () => {
    const f = noteQuery({ cancelled: false });
    const e = engine(f.query);
    const r = await selfStartedReply(e, f);
    expect(await e.sendToReply('m-self', note('n1'))).toBe(true);
    f.emit(selfFailure());
    await r.done;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.cancels).toEqual(['n1']);
    // Still in the process's notes: withdrawing asks Claude Code again.
    expect(await e.withdrawNote('n1')).toBe(false);
    expect(f.cancels).toEqual(['n1', 'n1']);
    // So its `started` frame is still recognised (held for the follow-on), after which there is nothing to ask about.
    f.emit(lifecycle('n1', 'started'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await e.withdrawNote('n1')).toBe(false);
    expect(f.cancels).toEqual(['n1', 'n1']);
    e.dispose();
  });

  /**
   * A first reply with notes `ids` sent into it, ended by its own result
   * before Claude Code starts them; Claude Code then starts them, as the real
   * CLI orders a late turn (the reply's lifecycle completed, each note's
   * started, init), and the follow-on's text "Late" begins.
   */
  async function lateNotes(e: ClaudeCodeChatEngine, f: Fake, ids: string[]) {
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const first = await running(e, f);
    for (const id of ids) expect(await e.sendToReply('m1', note(id))).toBe(true);
    f.emit(resultNaming([first.uuid]));
    await first.done;
    f.emit(lifecycle(first.uuid, 'completed'));
    for (const id of ids) f.emit(lifecycle(id, 'started'));
    f.emit({ ...(init() as object), capabilities: NOTE_CAPABILITIES });
    f.emit(delta('Late'));
    await vi.waitFor(() => expect(seen.some((ev) => ev.type === 'self-start')).toBe(true));
    return { first, seen, starts: seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : [])) };
  }

  it('a note Claude Code runs after the reply ended comes as a follow-on self-start with its note id', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const { first, starts } = await lateNotes(e, f, ['n1']);
    expect(shape(first.events)).toEqual(['text A', 'finish']);
    // Only the follow-on: nothing comes as an ordinary self-start.
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ chatId: 'chat', afterMessageId: 'm1', profileId: 'p', notice: '', unattended: false, noteIds: ['n1'] });
    const events: EngineEvent[] = [];
    const done = (async () => { for await (const ev of starts[0]!.run(req({ messageId: 'm-late' }))) events.push(ev); })();
    f.emit(delta(' reply'));
    f.emit(resultNaming(['n1']));
    await done;
    expect(shape(events)).toEqual(['text Late', 'text  reply', 'finish']);
    e.dispose();
  });

  it('two notes started together become one follow-on with both ids in order', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const { starts } = await lateNotes(e, f, ['n1', 'n2']);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ notice: '', noteIds: ['n1', 'n2'] });
    const events: EngineEvent[] = [];
    const done = (async () => { for await (const ev of starts[0]!.run(req({ messageId: 'm-late' }))) events.push(ev); })();
    // Claude Code's result for a batched turn names both notes.
    f.emit(resultNaming(['n1', 'n2']));
    await done;
    expect(shape(events)).toEqual(['text Late', 'finish']);
    e.dispose();
  });

  it("a follow-on's result ends the follow-on", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const { starts } = await lateNotes(e, f, ['n1']);
    const events: EngineEvent[] = [];
    const done = (async () => { for await (const ev of starts[0]!.run(req({ messageId: 'm-late' }))) events.push(ev); })();
    // The result names only the note, never a turn id of OtherBench's own: it still ends the follow-on.
    f.emit(resultNaming(['n1']));
    const outcome = await Promise.race([done.then(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('still running'), 200))]);
    expect(outcome).toBe('ended');
    expect(shape(events)).toEqual(['text Late', 'finish']);
    // The process is free again: the session's next message runs in it, and the follow-on sees none of it.
    const next = await running(e, f, followUp());
    f.emit(resultNaming([next.uuid]));
    await next.done;
    expect(shape(next.events)).toEqual(['text A', 'finish']);
    expect(shape(events)).toEqual(['text Late', 'finish']);
    e.dispose();
  });

  it('closing a process with a queued note reports notes-dropped for its chat', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const r = await running(e, f, req({ chatId: 'chat-7' }));
    await e.sendToReply('m1', note('n1'));
    await e.sendToReply('m1', note('n2'));
    f.emit(resultNaming([r.uuid]));
    await r.done;
    // n2 was started but its turn never began; n1 was never started.
    f.emit(lifecycle('n2', 'started'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.filter((ev) => ev.type === 'notes-dropped')).toEqual([]);
    // The process dies.
    f.end();
    await vi.waitFor(() => expect(seen.filter((ev) => ev.type === 'notes-dropped')).toHaveLength(1));
    expect(seen.find((ev) => ev.type === 'notes-dropped')).toEqual({ type: 'notes-dropped', chatId: 'chat-7', noteIds: ['n1', 'n2'] });
    // Reported once: closing it afterwards reports nothing more.
    e.dispose();
    expect(seen.filter((ev) => ev.type === 'notes-dropped')).toHaveLength(1);
    expect(seen.some((ev) => ev.type === 'self-start')).toBe(false);
  });

  it("a note whose turn ends before showing anything doesn't make a later helper's turn a follow-on", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const first = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit(resultNaming([first.uuid]));
    await first.done;
    f.emit(lifecycle('n1', 'started'));
    // Claude Code answers the note with nothing but a result (an early error).
    f.emit(resultNaming(['n1'], 'error_during_execution'));
    f.emit(lifecycle('n1', 'completed'));
    // Then a background task's report starts a turn of its own.
    f.emit(delta('Reviewing'));
    await vi.waitFor(() => expect(seen.some((ev) => ev.type === 'self-start')).toBe(true));
    const starts = seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : []));
    expect(starts).toHaveLength(1);
    expect(starts[0]!.noteIds).toBeUndefined();
    expect(starts[0]!.notice).toBe('Carried on after a background task finished.');
    const events: EngineEvent[] = [];
    const done = (async () => { for await (const ev of starts[0]!.run(req({ messageId: 'm-self' }))) events.push(ev); })();
    f.emit({ ...resultNaming([]), origin: { kind: 'task-notification' } });
    const outcome = await Promise.race([done.then(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('still running'), 200))]);
    expect(outcome).toBe('ended');
    expect(shape(events)).toEqual(['text Reviewing', 'finish']);
    // n1 got no turn: it was reported dropped once, at its result, and not again on close.
    f.end();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(seen.filter((ev) => ev.type === 'notes-dropped')).toEqual([{ type: 'notes-dropped', chatId: 'chat', noteIds: ['n1'] }]);
    e.dispose();
  });

  it("the session's next message waits while a started note's turn is about to begin, then runs with only its own output", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const first = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit(resultNaming([first.uuid]));
    await first.done;
    f.emit(lifecycle('n1', 'started'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The user sends the next message before the note's turn shows anything.
    const nextEvents: EngineEvent[] = [];
    const nextDone = (async () => { for await (const ev of e.stream(followUp())) nextEvents.push(ev); })();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // It waits: nothing more is sent to Claude Code yet.
    expect(f.pushed).toHaveLength(2);
    f.emit({ ...(init() as object), capabilities: NOTE_CAPABILITIES });
    f.emit(delta('Late'));
    await vi.waitFor(() => expect(seen.some((ev) => ev.type === 'self-start')).toBe(true));
    const start = seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : []))[0]!;
    expect(start.noteIds).toEqual(['n1']);
    const lateEvents = await (async () => {
      const out: EngineEvent[] = [];
      const run = (async () => { for await (const ev of start.run(req({ messageId: 'm-late' }))) out.push(ev); })();
      f.emit(resultNaming(['n1']));
      await run;
      return out;
    })();
    expect(shape(lateEvents)).toEqual(['text Late', 'finish']);
    // Now the next message goes, and its reply reads only its own turn.
    await vi.waitFor(() => expect(f.pushed).toHaveLength(3));
    const uuid = uuidOf(f.pushed[2]!);
    f.emit(delta('Mine'));
    f.emit(resultNaming([uuid]));
    await nextDone;
    expect(shape(nextEvents)).toEqual(['text Mine', 'finish']);
    e.dispose();
  });

  it("a started note whose turn produced nothing but a result is reported dropped, once", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const first = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit(resultNaming([first.uuid]));
    await first.done;
    f.emit(lifecycle('n1', 'started'));
    f.emit(resultNaming(['n1'], 'error_during_execution'));
    await vi.waitFor(() => expect(seen.filter((ev) => ev.type === 'notes-dropped')).toHaveLength(1));
    expect(seen.find((ev) => ev.type === 'notes-dropped')).toEqual({ type: 'notes-dropped', chatId: 'chat', noteIds: ['n1'] });
    f.emit(lifecycle('n1', 'completed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    e.dispose();
    expect(seen.filter((ev) => ev.type === 'notes-dropped')).toHaveLength(1);
    expect(seen.some((ev) => ev.type === 'self-start')).toBe(false);
  });

  it("a follow-on's notes are not reported dropped when it ends", async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const { starts, seen } = await lateNotes(e, f, ['n1']);
    const done = (async () => { for await (const _ of starts[0]!.run(req({ messageId: 'm-late' }))); })();
    f.emit(resultNaming(['n1']));
    f.emit(lifecycle('n1', 'completed'));
    await done;
    e.dispose();
    expect(seen.filter((ev) => ev.type === 'notes-dropped')).toEqual([]);
  });

  const droppedIn = (seen: EngineBackgroundEvent[]): string[][] => seen.flatMap((ev) => (ev.type === 'notes-dropped' ? [ev.noteIds] : []));

  it('a queued note Claude Code drops unasked is reported dropped; one taken back or cancelled by Stop is not', async () => {
    const f = noteQuery({ cancelFrames: true });
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const controller = new AbortController();
    const r = await running(e, f, req({ signal: controller.signal }));
    for (const id of ['n1', 'n2', 'n3']) expect(await e.sendToReply('m1', note(id))).toBe(true);
    f.emit(lifecycle('n1', 'cancelled'));
    await vi.waitFor(() => expect(droppedIn(seen)).toEqual([['n1']]));
    // Claude Code's `cancelled` frame for a cancel we asked for comes before the cancel resolves.
    expect(await e.withdrawNote('n2')).toBe(true);
    controller.abort();
    await r.done;
    await vi.waitFor(() => expect(f.cancels).toEqual(['n2', 'n3']));
    f.emit(resultNaming([r.uuid], 'error_during_execution'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    e.dispose();
    expect(droppedIn(seen)).toEqual([['n1']]);
  });

  it('a declined self-start reports a note picked in its turn dropped', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const first = await running(e, f);
    expect(await e.sendToReply('m1', note('n1'))).toBe(true);
    f.emit(resultNaming([first.uuid]));
    await first.done;
    // A helper's report starts a turn of Claude Code's own, and Claude reads the note in it.
    f.emit(delta('Reviewing'));
    await vi.waitFor(() => expect(seen.some((ev) => ev.type === 'self-start')).toBe(true));
    f.emit(lifecycle('n1', 'started'));
    seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : []))[0]!.decline();
    f.emit(selfFailure());
    await vi.waitFor(() => expect(droppedIn(seen)).toEqual([['n1']]));
    e.dispose();
    expect(droppedIn(seen)).toEqual([['n1']]);
  });

  it('a note picked in the rest of a stopped turn is reported dropped', async () => {
    const f = noteQuery({ cancelled: false });
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const controller = new AbortController();
    const r = await running(e, f, req({ signal: controller.signal }));
    expect(await e.sendToReply('m1', note('n1'))).toBe(true);
    controller.abort();
    await r.done;
    // Claude Code had started it as Stop came: the stopped reply never shows it.
    f.emit(lifecycle('n1', 'started'));
    f.emit(resultNaming([r.uuid, 'n1'], 'error_during_execution'));
    await vi.waitFor(() => expect(droppedIn(seen)).toEqual([['n1']]));
    e.dispose();
    expect(droppedIn(seen)).toEqual([['n1']]);
  });

  it("a note picked in the rest of a stopped self-started turn is reported dropped", async () => {
    const f = noteQuery({ cancelled: false });
    const e = engine(f.query);
    const controller = new AbortController();
    const r = await selfStartedReply(e, f, { signal: controller.signal });
    expect(await e.sendToReply('m-self', note('n1'))).toBe(true);
    controller.abort();
    await r.done;
    f.emit(lifecycle('n1', 'started'));
    f.emit(selfFailure());
    await vi.waitFor(() => expect(droppedIn(r.seen)).toEqual([['n1']]));
    e.dispose();
    expect(droppedIn(r.seen)).toEqual([['n1']]);
  });

  it('knowsNote is true while an open process has the note queued, started or read, and false otherwise', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const r = await running(e, f);
    expect(await e.sendToReply('m1', note('n1'))).toBe(true);
    expect(await e.sendToReply('m1', note('n2'))).toBe(true);
    expect(e.knowsNote('n1')).toBe(true);
    f.emit(lifecycle('n1', 'started'));
    await vi.waitFor(() => expect(r.events).toContainEqual({ type: 'note-picked', noteId: 'n1' }));
    expect(e.knowsNote('n1')).toBe(true);
    expect(await e.withdrawNote('n2')).toBe(true);
    expect(e.knowsNote('n2')).toBe(false);
    expect(e.knowsNote('n-other')).toBe(false);
    f.emit(resultNaming([r.uuid, 'n1']));
    await r.done;
    e.dispose();
    expect(e.knowsNote('n1')).toBe(false);
  });

  it('a process closed with nothing queued reports nothing', async () => {
    const f = noteQuery();
    const e = engine(f.query);
    const seen: EngineBackgroundEvent[] = [];
    e.onBackground((ev) => seen.push(ev));
    const r = await running(e, f);
    await e.sendToReply('m1', note('n1'));
    f.emit(lifecycle('n1', 'started'));
    f.emit(resultNaming([r.uuid, 'n1']));
    await r.done;
    e.dispose();
    expect(seen.filter((ev) => ev.type === 'notes-dropped')).toEqual([]);
  });
});

describe('ClaudeCodeChatEngine on a Claude account', () => {
  const VH: ClaudeAccountRef = { slug: 'vh', name: 'VH', configDir: 'C:\\x\\.claude-vh' };
  const textOfPrompt = (p: SDKUserMessage): string => ((p.message as { content: { text?: string }[] }).content[0]!.text ?? '');
  const live = (query: QueryFn) => new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin', CLAUDE_CONFIG_DIR: '/main-cfg' } });
  /** The chat so far: one reply on `backend` (and `account`), session sess-1, which is the session's tip. */
  const after = (backend: string, account: string | undefined, o: Partial<EngineRequest> = {}): EngineRequest => {
    const prev: CanonMessage = { ...user('a'), id: 'a1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId: 'sess-1', backend, cwd: ws, ...(account ? { account } : {}) } };
    return req({ messages: [user('q1'), prev, { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'a1', messageId: 'm2', ...o });
  };

  it("runs the turn in the account's config folder and says so in the reply's meta", async () => {
    const { query, calls } = fakeQuery(async function* () { yield init(); yield success(); });
    const events = await collect(engine(query).stream(req({ claudeAccount: VH })));
    expect(calls[0]!.options.env?.['CLAUDE_CONFIG_DIR']).toBe(VH.configDir);
    expect(events[0]).toEqual({ type: 'engine-meta', meta: { engine: 'claude_code', sessionId: 'sess-1', backend: 'claude:vh', account: 'vh', cwd: ws, tools: ['Read', 'Bash'], mcpServers: [{ name: 'nextcloud', status: 'connected' }] } });
  });

  it('leaves the account out of the meta on main', async () => {
    const { query } = fakeQuery(async function* () { yield init(); yield success(); });
    const events = await collect(engine(query).stream(req({ claudeAccount: MAIN_ACCOUNT })));
    expect(events[0]).toMatchObject({ type: 'engine-meta', meta: { backend: 'claude' } });
    expect((events[0] as { meta: object }).meta).not.toHaveProperty('account');
  });

  it('starts a fresh, history-seeded session when the chat moves from an account to main', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = live(query);
    await collect(e.stream(req({ claudeAccount: VH })));
    await collect(e.stream(after('claude:vh', 'vh', { claudeAccount: MAIN_ACCOUNT })));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.prompts).toHaveLength(1);
    expect(starts[1]!.options.resume).toBeUndefined();
    expect(starts[1]!.options.env?.['CLAUDE_CONFIG_DIR']).toBe('/main-cfg');
    expect(textOfPrompt(starts[1]!.prompts[0]!)).toContain('<otherbench-history>');
    e.dispose();
  });

  it('never gives a turn a live process started on another account', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = live(query);
    await collect(e.stream(req()));
    // The session planner continues sess-1 on VH here: its pooled process (on main) must not be taken.
    await collect(e.stream(after('claude:vh', 'vh', { claudeAccount: VH })));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.prompts).toHaveLength(1);
    expect(starts[1]!.options).toMatchObject({ resume: 'sess-1' });
    expect(starts[1]!.options.env?.['CLAUDE_CONFIG_DIR']).toBe(VH.configDir);
    const options = starts[1]!.options;
    const own = { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: '' };
    expect(liveKey(options, { backend: 'claude:vh', token: null }, own)).not.toBe(liveKey(options, { backend: 'claude', token: null }, own));
    e.dispose();
  });

  it('never reuses a pooled process for an account removed and re-added at a new folder', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('sess-1'); yield success(); });
    const e = live(query);
    await collect(e.stream(req({ claudeAccount: VH })));
    // Same slug (so the same backend and session), but its login now lives in another folder.
    const moved: ClaudeAccountRef = { ...VH, configDir: 'D:\\y\\.claude-vh' };
    await collect(e.stream(after('claude:vh', 'vh', { claudeAccount: moved })));
    expect(starts).toHaveLength(2);
    expect(starts[0]!.prompts).toHaveLength(1);
    expect(starts[1]!.options.env?.['CLAUDE_CONFIG_DIR']).toBe(moved.configDir);
    const own = { artifacts: false, recall: false, plan: false, status: false, agenda: false, relay: '' };
    expect(liveKey({ cwd: 'x' }, { backend: 'claude:vh', token: null, configDir: VH.configDir }, own)).not.toBe(liveKey({ cwd: 'x' }, { backend: 'claude:vh', token: null, configDir: moved.configDir }, own));
    e.dispose();
  });

  it("reads the account's plan usage in its own config folder", async () => {
    const usage = vi.fn(async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 7, resets_at: null } } }));
    const seen: Options[] = [];
    const base = fakeQuery(async function* () {}).query;
    const query: QueryFn = (p) => { seen.push(p.options); return Object.assign(base(p), { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage }); };
    expect(await engine(query).planUsage(conn(), VH)).not.toBeNull();
    expect(seen[0]!.env?.['CLAUDE_CONFIG_DIR']).toBe(VH.configDir);
  });

  it('honours Auto on another account', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('sess-1', 'auto'); yield success(); });
    const events = await collect(engine(query).stream(req({ autoMode: true, claudeAccount: VH })));
    expect(events.map((ev) => ev.type)).toEqual(['engine-meta', 'finish']);
    expect(calls[0]!.options.permissionMode).toBe('auto');
    expect(calls[0]!.options.hooks?.PermissionDenied?.[0]?.hooks).toHaveLength(1);
  });

  it("runs a utility turn on haiku in the account's config folder", async () => {
    const { query, calls } = fakeQuery(async function* () { yield delta('Title'); yield success(); });
    await collect(engine(query).stream(req({ purpose: 'utility', workspaceRoot: null, claudeAccount: VH })));
    expect(calls[0]!.options).toMatchObject({ model: 'haiku' });
    expect(calls[0]!.options.env?.['CLAUDE_CONFIG_DIR']).toBe(VH.configDir);
  });

  it("lets a skill in the account's config folder read its own files", async () => {
    const config = mkdtempSync(join(tmpdir(), 'otherbench-cfg-vh-'));
    mkdirSync(join(config, 'skills', 'x'), { recursive: true });
    const file = join(config, 'skills', 'x', 'SKILL.md');
    let decision: unknown;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init('sess-1');
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      decision = await pre({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: file }, tool_use_id: 'r' } as never, 'r', { signal: new AbortController().signal });
      yield success();
    });
    try {
      await collect(engine(query).stream(req({ claudeAccount: { ...VH, configDir: config } })));
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
    expect(decision).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
  });
});

describe('ClaudeCodeChatEngine coming back after another engine replied', () => {
  const c1 = (sessionId = 'S'): CanonMessage => ({ ...user('c1 text'), id: 'c1', role: 'assistant', engineMeta: { engine: 'claude_code', sessionId, backend: 'claude', cwd: ws } });
  const g1: CanonMessage = { ...user('g1 text'), id: 'g1', role: 'assistant' };
  const branch = (last = 'and now?'): CanonMessage[] => [user('q1'), c1(), { ...user('q2'), id: 'u2' }, g1, { ...user(last), id: 'u3' }];
  /** A store in which session S holds `held`, an engine recording in it, and the request that returns to S. */
  function setup(query: QueryFn, held: string[] = ['c1']) {
    const store = new InMemoryStore();
    store.chats.create({ id: 'chat', title: 't', profileId: 'p', headMessageId: null, workspaceRoot: ws, pinned: false, archivedAt: null });
    const sessions = store.engineSessions;
    for (const messageId of held) sessions.hold({ chatId: 'chat', engine: 'claude_code', sessionId: 'S', messageId });
    const e = new ClaudeCodeChatEngine({ query, approvals, sessions, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' } });
    const back = (o: Partial<EngineRequest> = {}): EngineRequest => {
      const messages = o.messages ?? branch();
      return req({ messages, messageId: 'c2', latestMessageForSession: () => 'c1', branchIds: () => new Set(messages.map((m) => m.id)), engineOf: (m) => (m.role === 'assistant' ? (m.engineMeta?.engine ?? 'api') : null), ...o });
    };
    return { e, sessions, back, row: (id = 'S') => sessions.get('claude_code', id) };
  }
  const textOf = (p: SDKUserMessage): string => (p.message as { content: { text?: string }[] }).content[0]!.text ?? '';
  const missing = (): SDKMessage => ({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: S'], usage: {} }) as unknown as SDKMessage;
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('sends the catch-up before the message and resumes', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('S'); yield success(); });
    const { e, back, row } = setup(query);
    const events = await collect(e.stream(back()));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.resume).toBe('S');
    const text = textOf(calls[0]!.prompt);
    expect(text.startsWith('<otherbench-history>')).toBe(true);
    expect(text.endsWith('\n\nand now?')).toBe(true);
    expect(text).toContain('g1 text');
    expect(text).not.toContain('c1 text');
    expect(events.map((ev) => ev.type)).toEqual(['engine-meta', 'finish']);
    expect(row()).toMatchObject({ messageIds: ['c1', 'c2'], unsafe: false });
  });

  it('keeps a slash command first, with the catch-up after it', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('S'); yield success(); });
    const { e, back } = setup(query);
    await collect(e.stream(back({ messages: branch('/echo-args hi') })));
    expect(calls[0]!.options.resume).toBe('S');
    expect(textOf(calls[0]!.prompt).startsWith('/echo-args hi\n\n<otherbench-history>')).toBe(true);
  });

  it('records the reply before the message is sent', async () => {
    let atSend: string[] | undefined;
    const { query } = fakeQuery(async function* () { atSend = row()?.messageIds; yield init('S'); yield success(); });
    const { e, back, row } = setup(query);
    await collect(e.stream(back()));
    expect(atSend).toEqual(['c1', 'c2']);
  });

  it('records a new session at its init, and each reply in a row after it', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('S'); yield success(); });
    const { e, row } = setup(query, []);
    await collect(e.stream(req({ messageId: 'c1' })));
    expect(row()).toMatchObject({ chatId: 'chat', messageIds: ['c1'], unsafe: false });
    await collect(e.stream(req({ messages: [user('q1'), c1(), { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'c1', messageId: 'c2' })));
    expect(starts).toHaveLength(1);
    expect(row()).toMatchObject({ messageIds: ['c1', 'c2'], unsafe: false });
    e.dispose();
  });

  it('goes on in a row with a session from before this record, but never returns to it after a switch', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('S'); yield success(); });
    const { e, row } = setup(query, []);
    await collect(e.stream(req({ messages: [user('q1'), c1(), { ...user('q2'), id: 'u2' }], latestMessageForSession: () => 'c1', messageId: 'c2' })));
    expect(calls[0]!.options.resume).toBe('S');
    expect(row()).toMatchObject({ messageIds: ['c2'], unsafe: true });
  });

  it('returns to a process still waiting on the session, with the catch-up', async () => {
    const { query, starts } = liveQuery(async function* () { yield init('S'); yield success(); });
    const { e, back, row } = setup(query, []);
    await collect(e.stream(req({ messageId: 'c1' })));
    await collect(e.stream(back()));
    expect(starts).toHaveLength(1);
    expect(textOf(starts[0]!.prompts[1]!)).toMatch(/^<otherbench-history>[\s\S]*g1 text[\s\S]*and now\?$/);
    expect(row()).toMatchObject({ messageIds: ['c1', 'c2'], unsafe: false });
    e.dispose();
  });

  it('starts fresh without an error or a notice when S is gone', async () => {
    let n = 0;
    const { query, calls } = fakeQuery(async function* () { if (n++ === 0) { yield missing(); return; } yield init('S2'); yield success(); });
    const { e, back, row } = setup(query);
    const events = await collect(e.stream(back()));
    expect(calls.map((c) => c.options.resume)).toEqual(['S', undefined]);
    expect(events.map((ev) => ev.type)).toEqual(['engine-meta', 'finish']);
    // The whole history now, not only what S missed.
    expect(textOf(calls[1]!.prompt)).toContain('c1 text');
    expect(textOf(calls[1]!.prompt)).toContain('g1 text');
    expect(row('S2')).toMatchObject({ messageIds: ['c2'], unsafe: false });
  });

  it('marks the new id unsafe when a resumed session comes back under another id', async () => {
    const { query } = fakeQuery(async function* () { yield init('S9'); yield success(); });
    const { e, back, row } = setup(query);
    await collect(e.stream(back()));
    expect(row('S9')).toMatchObject({ messageIds: ['c2'], unsafe: true });
  });

  it('refuses /compact and a handover, which need a session that holds the whole chat', async () => {
    const { query, calls } = fakeQuery(async function* () { yield init('S'); yield success(); });
    const { e, back, row } = setup(query);
    const ending = (parts: CanonMessage['parts']) => [...branch().slice(0, -1), { ...user(''), id: 'u3', parts }];
    expect(await collect(e.stream(back({ messages: ending([{ type: 'context', kind: 'compact' }]) })))).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: NOTHING_TO_COMPACT } }]);
    expect(await collect(e.stream(back({ messages: ending([{ type: 'handover-request' }]), handover: true })))).toEqual([{ type: 'error', error: { kind: 'unknown', retryable: false, message: NOTHING_TO_HAND_OVER } }]);
    expect(calls).toHaveLength(0);
    expect(row()).toMatchObject({ messageIds: ['c1'], unsafe: false });
  });

  it('a reply still goes through when nothing can be recorded', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { query } = fakeQuery(async function* () { yield init('S'); yield success(); });
      const { e, back, sessions, row } = setup(query);
      vi.spyOn(sessions, 'hold').mockImplementation(() => { throw new Error('FOREIGN KEY constraint failed'); });
      expect((await collect(e.stream(back()))).at(-1)).toMatchObject({ type: 'finish' });
      expect(row()?.unsafe).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  describe('and a turn Claude Code starts by itself', () => {
    const selfResult = { type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {}, user_message_uuids: [], origin: { kind: 'task-notification' } };
    /** The first reply c1 done in session S, its process waiting, and a turn begun in it by Claude Code. */
    async function selfStarted(setPermissionMode?: () => Promise<void>) {
      // Too late to cancel: a note sent to it has always been started.
      const q = noteQuery({ cancelled: false });
      const starts: Options[] = [];
      const s = setup(({ prompt, options }) => {
        starts.push(options);
        if (starts.length === 1) return Object.assign(q.query({ prompt, options }), { setPermissionMode });
        return fakeQuery(async function* () { yield init('S2', options.permissionMode); yield success(); }).query({ prompt, options });
      }, []);
      const seen: EngineBackgroundEvent[] = [];
      s.e.onBackground((ev) => seen.push(ev));
      q.emit(init('S'));
      q.emit(success());
      await collect(s.e.stream(req({ messageId: 'c1' })));
      const begin = async () => {
        q.emit(delta('carrying on'));
        await vi.waitFor(() => expect(seen.some((ev) => ev.type === 'self-start')).toBe(true));
        return seen.flatMap((ev) => (ev.type === 'self-start' ? [ev.start] : []))[0]!;
      };
      return { ...s, q, starts, begin };
    }

    it('marks a session unsafe when its self-started turn is declined', async () => {
      const { e, begin, row } = await selfStarted();
      const start = await begin();
      expect(row()).toMatchObject({ messageIds: ['c1'], unsafe: false });
      start.decline();
      expect(row()?.unsafe).toBe(true);
      e.dispose();
    });

    it('holds its reply when the turn is run', async () => {
      const { e, q, begin, row } = await selfStarted();
      const events = (await begin()).run(req({ messageId: 'self' }));
      expect(row()).toMatchObject({ messageIds: ['c1', 'self'], unsafe: false });
      q.emit(selfResult);
      await collect(events);
      e.dispose();
    });

    it.each(['declined', 'run'])('starts fresh when the turn began while the message waited for the process, and was %s', async (how) => {
      const { e, q, starts, begin, back } = await selfStarted();
      const start = await begin();
      const reply = collect(e.stream(back()));
      await tick();
      const own = how === 'run' ? collect(start.run(req({ messageId: 'self' }))) : start.decline();
      q.emit(selfResult);
      const events = await reply;
      await own;
      expect(starts.map((o) => o.resume)).toEqual([undefined, undefined]);
      expect(events.map((ev) => ev.type)).toEqual(['engine-meta', 'finish']);
      // The process went back to the pool, not closed: its session may have helpers running.
      expect(starts[0]!.abortController!.signal.aborted).toBe(false);
      e.dispose();
    });

    it.each(['not yet taken up', 'run'])('starts fresh when the turn began while Auto was being switched, and was %s', async (how) => {
      let switched!: () => void;
      const switching = vi.fn(() => new Promise<void>((resolve) => (switched = resolve)));
      const { e, q, starts, begin, back } = await selfStarted(switching);
      const reply = collect(e.stream(back({ autoMode: true })));
      await vi.waitFor(() => expect(switching).toHaveBeenCalled());
      const start = await begin();
      const own = how === 'run' ? collect(start.run(req({ messageId: 'self' }))) : null;
      await tick();
      switched();
      expect((await reply).map((ev) => ev.type)).toEqual(['engine-meta', 'finish']);
      expect(starts.map((o) => o.resume)).toEqual([undefined, undefined]);
      if (own) {
        // The turn still answers to its own reply's gate.
        const call = await starts[0]!.canUseTool!('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 't' } as never);
        expect(call).toMatchObject({ behavior: 'allow' });
      } else start.decline();
      q.emit(selfResult);
      await own;
      e.dispose();
    });

    it('marks the session unsafe when a note it read was never shown', async () => {
      const { e, q, back, row } = await selfStarted();
      q.emit({ ...(init('S') as object), capabilities: NOTE_CAPABILITIES });
      const ac = new AbortController();
      const events = collect(e.stream(back({ signal: ac.signal })));
      await vi.waitFor(async () => expect(await e.sendToReply('c2', { id: 'n1', text: 'note', attachments: [] })).toBe(true));
      ac.abort();
      await events;
      expect(row()).toMatchObject({ messageIds: ['c1', 'c2'], unsafe: false });
      q.emit({ type: 'command_lifecycle', command_uuid: 'n1', state: 'started' });
      await vi.waitFor(() => expect(row()?.unsafe).toBe(true));
      e.dispose();
    });
  });
});

describe('what an idle process holds', () => {
  it("lets go of each reply's history once the reply is over, while the process waits for the next message", async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const { query, starts } = liveQuery(async function* () {
      yield init();
      yield delta('hello');
      yield success();
    });
    const e = engine(query);
    // Its own function, so no variable of this test keeps the message.
    const reply = async (make: () => EngineRequest): Promise<WeakRef<CanonMessage>> => {
      const request = make();
      await collect(e.stream(request));
      return new WeakRef(request.messages[0]!);
    };
    const first = await reply(() => req());
    const second = await reply(() => followUp());
    expect(starts).toHaveLength(1);
    expect(e.counts()).toEqual({ processes: 1, idle: 1, tasks: 0 });

    await vi.waitFor(() => {
      gc();
      // Booleans: a failed `expect` would keep the message itself, and the next try find it.
      expect({ first: first.deref() !== undefined, second: second.deref() !== undefined }).toEqual({ first: false, second: false });
    });
    expect(starts[0]!.stopped()).toBe(false);
    e.dispose();
    expect(e.counts().processes).toBe(0);
  });
});
