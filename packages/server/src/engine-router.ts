import type { CommandRow } from '@otherbench/core/domain/context-lines.js';
import { isGenerationKind } from '@otherbench/core/domain/media.js';
import type { ChatEngine, ConnectionTestResult, DiscoveredModel, EngineEvent, EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ClaudeAccountRef } from '@otherbench/core/types/claude-accounts.js';
import type { Connection } from '@otherbench/core/types/config.js';
import type { PlanUsage } from '@otherbench/core/types/usage.js';
import { engineTraits, usesClaudeLogin } from '@otherbench/core/domain/engine-traits.js';

/**
 * Sends `claude_code` connections to the Claude Code engine and everything else to the AI SDK engine.
 * A Claude-login request that names no account (a title or memory call, which has no chat turn to
 * resolve one) runs on `defaultClaudeAccount()`, so a maxed main doesn't stop it either.
 */
export class RoutingChatEngine implements ChatEngine {
  constructor(
    private readonly aisdk: ChatEngine,
    private readonly claudeCode: ChatEngine,
    private readonly defaultClaudeAccount?: () => ClaudeAccountRef
  ) {}

  private pick(kind: Connection['kind']): ChatEngine {
    if (isGenerationKind(kind)) throw new Error(`"${kind}" is a generation connection, not a chat model.`);
    return engineTraits({ kind }).engine === 'claude_code' ? this.claudeCode : this.aisdk;
  }

  stream(req: EngineRequest): AsyncIterable<EngineEvent> {
    const { connection } = req.profile;
    if (usesClaudeLogin(connection) && req.claudeAccount === undefined && this.defaultClaudeAccount) {
      return this.claudeCode.stream({ ...req, claudeAccount: this.defaultClaudeAccount() });
    }
    return this.pick(connection.kind).stream(req);
  }

  async listCommands(input: Parameters<NonNullable<ChatEngine['listCommands']>>[0]): Promise<CommandRow[]> {
    return engineTraits(input.profile.connection).runsOwnTools && this.claudeCode.listCommands ? this.claudeCode.listCommands(input) : [];
  }

  listModels(conn: Connection, apiKey: string | null): Promise<DiscoveredModel[]> {
    return this.pick(conn.kind).listModels(conn, apiKey);
  }

  testConnection(conn: Connection, apiKey: string | null): Promise<ConnectionTestResult> {
    return this.pick(conn.kind).testConnection(conn, apiKey);
  }

  onBackground(handler: Parameters<NonNullable<ChatEngine['onBackground']>>[0]): void {
    this.aisdk.onBackground?.(handler);
    this.claudeCode.onBackground?.(handler);
  }

  /** Notes go into a running Claude Code reply; no other engine takes one, so the first that does is asked. */
  async sendToReply(messageId: string, note: Parameters<NonNullable<ChatEngine['sendToReply']>>[1]): Promise<boolean> {
    if (this.claudeCode.sendToReply && (await this.claudeCode.sendToReply(messageId, note))) return true;
    return this.aisdk.sendToReply ? this.aisdk.sendToReply(messageId, note) : false;
  }

  async withdrawNote(noteId: string): Promise<boolean> {
    if (this.claudeCode.withdrawNote && (await this.claudeCode.withdrawNote(noteId))) return true;
    return this.aisdk.withdrawNote ? this.aisdk.withdrawNote(noteId) : false;
  }

  /** An engine that takes notes but can't say which it has is taken to have them. */
  knowsNote(noteId: string): boolean {
    return [this.claudeCode, this.aisdk].some((e) => (e.knowsNote ? e.knowsNote(noteId) : e.withdrawNote !== undefined));
  }

  async stopHelper(chatId: string, taskId: string): Promise<boolean> {
    if (this.claudeCode.stopHelper && (await this.claudeCode.stopHelper(chatId, taskId))) return true;
    return this.aisdk.stopHelper ? this.aisdk.stopHelper(chatId, taskId) : false;
  }

  refreshChatSettings(chatId?: string): void {
    this.aisdk.refreshChatSettings?.(chatId);
    this.claudeCode.refreshChatSettings?.(chatId);
  }

  closeChats(gone: (chatId: string) => boolean): void {
    this.aisdk.closeChats?.(gone);
    this.claudeCode.closeChats?.(gone);
  }

  async planUsage(conn: Connection, account?: ClaudeAccountRef): Promise<PlanUsage | null> {
    const engine = this.pick(conn.kind);
    return engine.planUsage ? engine.planUsage(conn, account) : null;
  }

  dispose(): void {
    this.aisdk.dispose?.();
    this.claudeCode.dispose?.();
  }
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
