import type { CommandRow } from '@otherbench/core/domain/context-lines.js';
import { isGenerationKind } from '@otherbench/core/domain/media.js';
import type { ChatEngine, ConnectionTestResult, DiscoveredModel, EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ClaudeAccountRef } from '@otherbench/core/types/claude-accounts.js';
import type { Connection } from '@otherbench/core/types/config.js';
import type { PlanUsage } from '@otherbench/core/types/usage.js';
import { SETUP_HELD_MESSAGE } from './shared/setup-watch.js';
import { engineTraits, usesClaudeLogin, type EngineId } from '@otherbench/core/domain/engine-traits.js';

/**
 * Sends each connection to the engine its kind runs on (`engineTraits`): Claude Code, Codex or the AI SDK.
 * A Claude-login request that names no account (a title or memory call, which has no chat turn to
 * resolve one) runs on `defaultClaudeAccount()`, so a maxed main doesn't stop it either.
 */
export class RoutingChatEngine implements ChatEngine {
  constructor(
    private readonly engines: Record<EngineId, ChatEngine>,
    private readonly defaultClaudeAccount?: () => ClaudeAccountRef,
    /** Whether a setup change in this folder holds Claude Code back; null when nothing is watched or waiting near it. */
    private readonly setupHeld?: (folder: string) => Promise<boolean> | null
  ) {}

  private pick(kind: Connection['kind']): ChatEngine {
    if (isGenerationKind(kind)) throw new Error(`"${kind}" is a generation connection, not a chat model.`);
    return this.engines[engineTraits({ kind }).engine];
  }

  /** Every engine, Claude Code first: it is the one that takes notes and runs helpers. */
  private all(): ChatEngine[] {
    const { claude_code, codex, api } = this.engines;
    return [claude_code, codex, api];
  }

  stream(req: EngineRequest): AsyncIterable<EngineEvent> {
    const { connection } = req.profile;
    if (usesClaudeLogin(connection) && req.claudeAccount === undefined && this.defaultClaudeAccount) {
      return this.startClaude({ ...req, claudeAccount: this.defaultClaudeAccount() });
    }
    const engine = this.pick(connection.kind);
    return engine === this.engines.claude_code ? this.startClaude(req) : engine.stream(req);
  }

  private startClaude(req: EngineRequest): AsyncIterable<EngineEvent> {
    return this.unlessHeld(req, () => this.engines.claude_code.stream(req));
  }

  /**
   * The one place every Claude Code turn passes: refuses it while a setup change waits in its folder
   * (docs/features/setup-changes.md). Side calls (titles, memory) run in a temporary folder and load no project setup.
   */
  private unlessHeld(req: EngineRequest, run: () => AsyncIterable<EngineEvent>, refuse?: () => void): AsyncIterable<EngineEvent> {
    const checking = req.purpose === 'utility' || !req.workspaceRoot ? null : (this.setupHeld?.(req.workspaceRoot) ?? null);
    // Nothing near it, so nothing waits here: a turn Claude Code started itself must be taken up at once.
    return checking === null ? run() : heldOr(checking, run, refuse);
  }

  async listCommands(input: Parameters<NonNullable<ChatEngine['listCommands']>>[0]): Promise<CommandRow[]> {
    const claude = this.engines.claude_code;
    return engineTraits(input.profile.connection).engine === 'claude_code' && claude.listCommands ? claude.listCommands(input) : [];
  }

  listModels(conn: Connection, apiKey: string | null): Promise<DiscoveredModel[]> {
    return this.pick(conn.kind).listModels(conn, apiKey);
  }

  testConnection(conn: Connection, apiKey: string | null): Promise<ConnectionTestResult> {
    return this.pick(conn.kind).testConnection(conn, apiKey);
  }

  onBackground(handler: Parameters<NonNullable<ChatEngine['onBackground']>>[0]): void {
    this.engines.api.onBackground?.(handler);
    this.engines.codex.onBackground?.(handler);
    this.engines.claude_code.onBackground?.((event) => {
      if (event.type !== 'self-start') return handler(event);
      const { start } = event;
      handler({ ...event, start: { ...start, run: (req) => this.unlessHeld(req, () => start.run(req), () => start.decline()), decline: () => start.decline() } });
    });
  }

  /** Notes go into a running reply; the engines are asked in turn until one takes it. */
  async sendToReply(messageId: string, note: Parameters<NonNullable<ChatEngine['sendToReply']>>[1]): Promise<boolean> {
    for (const engine of this.all()) {
      if (engine.sendToReply && (await engine.sendToReply(messageId, note))) return true;
    }
    return false;
  }

  async withdrawNote(noteId: string): Promise<boolean> {
    for (const engine of this.all()) {
      if (engine.withdrawNote && (await engine.withdrawNote(noteId))) return true;
    }
    return false;
  }

  /** An engine that takes notes but can't say which it has is taken to have them. */
  knowsNote(noteId: string): boolean {
    return this.all().some((e) => (e.knowsNote ? e.knowsNote(noteId) : e.withdrawNote !== undefined));
  }

  async stopHelper(chatId: string, taskId: string): Promise<boolean> {
    for (const engine of this.all()) {
      if (engine.stopHelper && (await engine.stopHelper(chatId, taskId))) return true;
    }
    return false;
  }

  refreshChatSettings(chatId?: string): void {
    for (const engine of this.all()) engine.refreshChatSettings?.(chatId);
  }

  closeChats(gone: (chatId: string) => boolean): void {
    for (const engine of this.all()) engine.closeChats?.(gone);
  }

  async planUsage(conn: Connection, account?: ClaudeAccountRef): Promise<PlanUsage | null> {
    const engine = this.pick(conn.kind);
    return engine.planUsage ? engine.planUsage(conn, account) : null;
  }

  dispose(): void {
    for (const engine of this.all()) engine.dispose?.();
  }
}

async function* heldOr(checking: Promise<boolean>, run: () => AsyncIterable<EngineEvent>, refuse?: () => void): AsyncIterable<EngineEvent> {
  // A check that fails holds: Claude Code would load whatever is there.
  if (await checking.catch(() => true)) {
    refuse?.();
    yield { type: 'error', error: { kind: 'unknown', message: SETUP_HELD_MESSAGE, retryable: false } };
    return;
  }
  yield* run();
}

/**
 * Model listing for a Claude Code endpoint backend. Claude Code wants the bare
 * Anthropic-compatible base (`http://localhost:11434`); the AI SDK engine's
 * Ollama path wants the OpenAI-compatible `/v1` base and also seeds
 * capabilities from Ollama's native API.
 */
export function endpointModelLister(aisdk: ChatEngine): (conn: Connection, token: string | null) => Promise<DiscoveredModel[]> {
  return (conn, token) => aisdk.listModels({ ...conn, kind: 'ollama', baseUrl: `${(conn.baseUrl ?? '').replace(/\/+$/, '')}/v1` }, token);
}
