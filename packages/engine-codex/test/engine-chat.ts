import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { CanonMessage, EngineMeta } from '@otherbench/core/types/messages.js';
import type { CodexEngineDeps } from '../src/deps.js';
import { CodexChatEngine } from '../src/engine.js';
import { HookChat, policy } from './hook-helpers.js';
import { ScriptedCodex } from './scripted-codex.js';

// Node runs the TypeScript as it is.
const HOOK_PROGRAM = fileURLToPath(new URL('../src/hook-program.ts', import.meta.url));

/** What came of one reply. */
export interface Outcome {
  id: string;
  events: EngineEvent[];
  text: string;
  meta: EngineMeta | undefined;
  error: Extract<EngineEvent, { type: 'error' }>['error'] | undefined;
}

/** A chat on the Codex engine, with OtherBench's real approval and a scripted Codex. */
export class EngineChat {
  readonly hooks = new HookChat();
  readonly codex = new ScriptedCodex();
  readonly engine: CodexChatEngine;
  messages: CanonMessage[] = [];
  signedOut = false;
  systemPrompt = 'Be brief.';
  policy: ToolPolicy = policy();
  tools: ToolSpec[] = [];
  private count = 0;

  constructor(deps: Partial<CodexEngineDeps> = {}) {
    const { hooks } = this;
    const data = join(hooks.base, 'data');
    mkdirSync(data, { recursive: true });
    hooks.store.chats.create({ id: 'c1', title: 't' } as never);
    this.engine = new CodexChatEngine({
      exe: async () => 'C:\\codex\\codex.exe',
      home: (id) => join(data, 'homes', id),
      account: () => 'a1',
      tokens: {
        current: async () => {
          if (this.signedOut) throw Object.assign(new Error('Sign in to ChatGPT again.'), { name: 'CodexSignedOut' });
          return { token: 'tok-value-1234', expiresAt: null };
        },
      },
      hookProgram: HOOK_PROGRAM,
      approvals: hooks.provider,
      audit: hooks.store.audit,
      sessions: hooks.store.engineSessions,
      secretFolders: [data],
      scratchFolder: (id) => hooks.folder('data', 'scratch', id),
      version: '1.0.0',
      startServer: this.codex.start,
      waits: { cleanMs: 300, resultsMs: 200 },
      ...deps,
    });
  }

  message(role: 'user' | 'assistant', text: string, over: Partial<CanonMessage> = {}): CanonMessage {
    return { id: `m${++this.count}`, chatId: 'c1', parentId: this.messages.at(-1)?.id ?? null, role, parts: text === '/compact' ? [{ type: 'context', kind: 'compact' }] : text ? [{ type: 'text', text }] : [], status: 'complete', error: null, producedBy: null, createdAt: this.count, ...over };
  }

  request(over: Partial<EngineRequest> & { profileId?: string } = {}): EngineRequest {
    const { profileId = 'p1', ...rest } = over;
    const all = this.messages;
    return {
      profile: { id: profileId, name: 'Codex', connectionId: 'conn1', modelId: 'gpt-x', systemPrompt: this.systemPrompt, toolPolicy: this.policy, connection: { id: 'conn1', kind: 'codex', name: 'ChatGPT', baseUrl: null }, apiKey: null, model: null } as unknown as EngineRequest['profile'],
      messages: all,
      tools: this.tools,
      signal: this.hooks.stop.signal,
      chatId: 'c1',
      messageId: `m${++this.count}`,
      workspaceRoot: this.hooks.work,
      latestMessageForSession: (sessionId) => all.findLast((m) => m.engineMeta?.sessionId === sessionId)?.id ?? null,
      engineOf: (m) => m.engineMeta?.engine ?? null,
      branchIds: () => new Set(all.map((m) => m.id)),
      ...rest,
    };
  }

  /** Sends a message and reads the reply to its end; it is then part of the chat. */
  async send(text: string, over: Parameters<EngineChat['request']>[0] = {}, onEvent?: (event: EngineEvent) => unknown): Promise<Outcome> {
    this.messages = [...this.messages, this.message('user', text)];
    return this.answer(over, onEvent);
  }

  /** Answers the last message, as a retry or a new version of its reply does. */
  async answer(over: Parameters<EngineChat['request']>[0] = {}, onEvent?: (event: EngineEvent) => unknown): Promise<Outcome> {
    const req = this.request(over);
    const events: EngineEvent[] = [];
    for await (const event of this.engine.stream(req)) {
      events.push(event);
      await onEvent?.(event);
    }
    const out = outcome(req.messageId, events);
    this.messages = [...this.messages, this.message('assistant', out.text, { id: req.messageId, status: out.error ? 'error' : 'complete', error: out.error ?? null, ...(out.meta ? { engineMeta: out.meta } : {}) })];
    return out;
  }

  /** A reply of Claude's. */
  claude(question: string, answer: string): void {
    this.messages = [...this.messages, this.message('user', question)];
    this.messages = [...this.messages, this.message('assistant', answer, { engineMeta: { engine: 'claude_code', sessionId: 's1', backend: 'claude', cwd: this.hooks.work } })];
  }

  async clean(): Promise<void> {
    this.engine.dispose();
    await new Promise((resolve) => setTimeout(resolve, 50));
    this.hooks.clean();
  }
}

export function outcome(id: string, events: EngineEvent[]): Outcome {
  return {
    id,
    events,
    text: events.flatMap((e) => (e.type === 'text-delta' ? [e.text] : [])).join(''),
    meta: events.flatMap((e) => (e.type === 'engine-meta' ? [e.meta] : [])).at(-1),
    error: events.flatMap((e) => (e.type === 'error' ? [e.error] : []))[0],
  };
}
