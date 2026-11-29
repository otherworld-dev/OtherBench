import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { guidedProfile } from '@otherbench/core/domain/guided.js';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import type { EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Connection, ResolvedProfile, ToolPolicy } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { ClaudeCodeChatEngine, type QueryFn } from '../src/engine.js';
import type { OtherBenchServerTool } from '../src/otherbench-server.js';
import { OTHERBENCH_PROMPT } from '../src/process-options.js';

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'otherbench-ccguided-'));
});
afterEach(() => rmSync(scratch, { recursive: true, force: true }));

const conn: Connection = { id: 'c', name: 'CC', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null };
const wide: ToolPolicy = { fs: 'readwrite', shell: true, shellRuns: 'host', mcpServerIds: ['s1'], approvalMode: 'ask_on_mutate', browser: true, agentUserSettings: true, artifacts: true, recall: true };
const base = (): ResolvedProfile => ({ id: 'p', name: 'Wide', description: null, colour: null, connectionId: 'c', modelId: 'sonnet', systemPrompt: 'PROFILE-PROMPT', params: {}, toolPolicy: wide, isDefault: false, archivedAt: null, connection: conn, apiKey: null, model: null });
const profile = (): ResolvedProfile => guidedProfile(base(), { addonName: 'Helper', instructions: 'ADDON-INSTRUCTIONS', data: [{ label: 'Steps', text: 'STEP-TEXT' }] });
const user: CanonMessage = { id: 'u1', chatId: 'chat', parentId: null, role: 'user', parts: [{ type: 'text', text: 'hi' }], status: 'complete', error: null, producedBy: null, createdAt: 1 };

const markStep = (execute: ToolSpec['execute']): ToolSpec => ({ name: 'mark_step', description: 'Mark a step.', parameters: { type: 'object', properties: { n: { type: 'number' } } }, risk: 'execute', source: 'addon', execute });
const guidedReq = (relay: ToolSpec[], o: Partial<EngineRequest> = {}): EngineRequest => ({
  profile: profile(),
  messages: [user],
  tools: [],
  signal: new AbortController().signal,
  chatId: 'chat',
  messageId: 'm1',
  workspaceRoot: null,
  latestMessageForSession: () => null,
  guided: { tools: relay.map((t) => t.name), relay },
  ...o,
});

const init = (): SDKMessage => ({ type: 'system', subtype: 'init', session_id: 'sess-1', tools: [], mcp_servers: [], cwd: scratch, model: 'sonnet', permissionMode: 'default' }) as unknown as SDKMessage;
const success = (): SDKMessage => ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }) as unknown as SDKMessage;
const sig = () => ({ signal: new AbortController().signal });

function fakeQuery(script: (ctx: { options: Options }) => AsyncGenerator<SDKMessage>) {
  const calls: { options: Options }[] = [];
  const query: QueryFn = ({ prompt, options }) => {
    const gen = (async function* () {
      await prompt[Symbol.asyncIterator]().next();
      calls.push({ options });
      yield* script({ options });
    })();
    return Object.assign(gen, { interrupt: async () => undefined, supportedModels: async () => [], accountInfo: async () => ({}) });
  };
  return { query, calls };
}

async function collect(it: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/** The real broker decides every call, as the tool provider would have it. */
function deciding() {
  const broker = new PermissionBroker(new InMemoryStore());
  const contexts: ToolContext[] = [];
  return {
    contexts,
    requestApproval: vi.fn(async (tool: ToolSpec, args: unknown, policy: ToolPolicy, ctx: ToolContext) => {
      contexts.push(ctx);
      const d = broker.decide(tool, args, policy, ctx);
      if (d.kind === 'deny') return { allowed: false as const, reason: d.reason };
      if (d.kind === 'ask') return { allowed: false as const, reason: 'would ask' };
      return { allowed: true as const, grantedBy: d.grantedBy };
    }),
    recordAgentDenial: vi.fn(),
  };
}

describe('ClaudeCodeChatEngine in a guided chat', () => {
  it('offers no built-in tool, loads no settings, uses a plain prompt and never Auto', async () => {
    const { query, calls } = fakeQuery(async function* () {
      yield init();
      yield success();
    });
    const relayTools = vi.fn(() => [] as ToolSpec[]);
    const e = new ClaudeCodeChatEngine({ query, approvals: deciding(), listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, scratchRoot: scratch, relayTools, chatStatusTool: true });
    await collect(e.stream(guidedReq([markStep(async () => ({ ok: true }))], { autoMode: true })));
    const o = calls[0]!.options;
    expect(o.tools).toEqual([]);
    expect(o.settingSources).toEqual([]);
    expect(o.strictMcpConfig).toBe(true);
    expect(o.permissionMode).toBe('default');
    expect(o.disallowedTools).toEqual(expect.arrayContaining(['SendMessage']));
    expect(typeof o.systemPrompt).toBe('string');
    expect(o.systemPrompt).toContain(OTHERBENCH_PROMPT);
    expect(o.systemPrompt).toContain('ADDON-INSTRUCTIONS');
    expect(o.systemPrompt).not.toContain('PROFILE-PROMPT');
    // The profile's own relayed tools are never asked for.
    expect(relayTools).not.toHaveBeenCalled();
    e.dispose();
  });

  it("puts only the chat's add-on tools on OtherBench's server, and runs one the broker's guided rule allows", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const approvals = deciding();
    let tools: OtherBenchServerTool[] = [];
    const mcpServer = vi.fn((name: string, defs: OtherBenchServerTool[]) => {
      tools = defs;
      return { type: 'sdk', name, instance: {} } as never;
    });
    const decisions: unknown[] = [];
    let result: unknown = null;
    const { query } = fakeQuery(async function* ({ options }) {
      yield init();
      const server = Object.keys(options.mcpServers ?? {})[0]!;
      const pre = options.hooks!.PreToolUse![0]!.hooks[0]!;
      decisions.push(await pre({ hook_event_name: 'PreToolUse', tool_name: `mcp__${server}__mark_step`, tool_input: { n: 1 }, tool_use_id: 't1' } as never, 't1', sig()));
      result = await tools.find((t) => t.name === 'mark_step')!.call({ n: 1 });
      // Anything else Claude Code might try is refused by the same rule.
      decisions.push(await pre({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'dir' }, tool_use_id: 't2' } as never, 't2', sig()));
      decisions.push(await pre({ hook_event_name: 'PreToolUse', tool_name: 'TodoWrite', tool_input: { todos: [] }, tool_use_id: 't3' } as never, 't3', sig()));
      yield success();
    });
    const e = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [], baseEnv: { PATH: '/bin' }, scratchRoot: scratch, relayTools: () => [], mcpServer, chatStatusTool: true });
    await collect(e.stream(guidedReq([markStep(execute)])));
    expect(tools.map((t) => t.name)).toEqual(['mark_step']);
    expect(decisions[0]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
    expect(execute).toHaveBeenCalledWith({ n: 1 }, expect.objectContaining({ chatId: 'chat', guided: { tools: ['mark_step'] } }));
    expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] });
    expect(decisions[1]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(decisions[2]).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
    expect(approvals.contexts.every((c) => c.guided !== undefined)).toBe(true);
    e.dispose();
  });
});
