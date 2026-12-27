/**
 * What the engine behind a connection does, so call sites ask for the
 * behaviour they mean instead of naming a connection kind. Pure, and
 * browser-safe: the web UI imports it.
 */
import type { Connection, ConnectionKind } from '../types/config.js';
import type { CanonMessage } from '../types/messages.js';
import { isPublicAddress, normaliseHost } from './browser-hosts.js';
import { isGenerationKind } from './media.js';
import { isLocalOrPrivateHost } from './network-hosts.js';

/** Which engine runs a connection's turns: the AI SDK ('api') or Claude Code. */
export type EngineId = 'api' | 'claude_code';

/** Who runs the model, for grouping in the UI. */
export type EngineGroup = 'claude' | 'codex' | 'gemini' | 'openai' | 'local' | 'other';

export interface EngineTraits {
  engine: EngineId;
  /** Runs its own tools, sub-agents and slash commands, not OtherBench's tool layer. */
  runsOwnTools: boolean;
  /** Holds the history in a session of its own, so a turn sends only what is new. */
  keepsSessions: boolean;
  /** Fits a long chat into the model's window itself, and takes /compact and /clear. */
  compactsItself: boolean;
  takesMidReplyMessages: boolean;
  offersAuto: boolean;
  offersEffort: boolean;
  /** Reads the folder's own instruction files (CLAUDE.md) itself. */
  readsProjectFiles: boolean;
  mayRunJobs: boolean;
  mayRunGuidedChats: boolean;
}

const API: EngineTraits = {
  engine: 'api',
  runsOwnTools: false,
  keepsSessions: false,
  compactsItself: false,
  takesMidReplyMessages: false,
  offersAuto: false,
  offersEffort: false,
  readsProjectFiles: false,
  mayRunJobs: true,
  mayRunGuidedChats: true,
};

/** Generation connections (images and video) are never a chat model, so nothing is on. */
const GENERATION: EngineTraits = { ...API, mayRunJobs: false, mayRunGuidedChats: false };

const TRAITS: Record<ConnectionKind, EngineTraits> = {
  claude_code: {
    engine: 'claude_code',
    runsOwnTools: true,
    keepsSessions: true,
    compactsItself: true,
    takesMidReplyMessages: true,
    offersAuto: true,
    offersEffort: true,
    readsProjectFiles: true,
    mayRunJobs: true,
    mayRunGuidedChats: true,
  },
  anthropic: API,
  openai: API,
  openai_compatible: API,
  google: API,
  ollama: API,
  lmstudio: API,
  mock: API,
  comfyui: GENERATION,
  a1111: GENERATION,
  openai_images: GENERATION,
};

/** A kind this build doesn't know (synced from a newer paired machine) supports nothing. */
function isKnownKind(kind: ConnectionKind): boolean {
  return Object.hasOwn(TRAITS, kind);
}

export function engineTraits(c: Pick<Connection, 'kind'>): EngineTraits {
  return isKnownKind(c.kind) ? TRAITS[c.kind] : GENERATION;
}

/** True for Claude Code on the Claude login: a `claude_code` connection with no endpoint. */
export function usesClaudeLogin(c: Pick<Connection, 'kind' | 'baseUrl'>): boolean {
  return c.kind === 'claude_code' && !c.baseUrl;
}

/** Whether a base URL is on this machine or a private network; false for one that can't be read. */
function isLocalUrl(baseUrl: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    return false;
  }
  const host = normaliseHost(hostname);
  if (host === null) return false;
  // An IPv6 address has no dot, so the name rule would call every one local.
  return host.includes(':') ? !isPublicAddress(host) : isLocalOrPrivateHost(host);
}

export function engineGroup(c: Pick<Connection, 'kind' | 'baseUrl'>): EngineGroup {
  if (!isKnownKind(c.kind) || isGenerationKind(c.kind)) return 'other';
  if (c.kind === 'ollama' || c.kind === 'lmstudio' || (c.baseUrl && isLocalUrl(c.baseUrl))) return 'local';
  switch (c.kind) {
    case 'claude_code':
      // Another service's Anthropic-compatible endpoint isn't Claude.
      return c.baseUrl ? 'other' : 'claude';
    case 'anthropic':
      return 'claude';
    case 'google':
      return 'gemini';
    case 'openai':
      return 'openai';
    default:
      return 'other';
  }
}

export const ENGINE_GROUP_NAMES: Record<EngineGroup, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  openai: 'OpenAI',
  local: 'Local',
  other: 'Other',
};

/**
 * The engine a reply ran on: its session's, or, when it failed before one
 * started, its connection's. Null for a message that isn't a reply, or whose
 * connection is gone.
 */
export function engineOfMessage(m: CanonMessage, kindOf: (connectionId: string) => ConnectionKind | null): EngineId | null {
  if (m.role !== 'assistant') return null;
  if (m.engineMeta) return m.engineMeta.engine;
  const kind = m.producedBy ? kindOf(m.producedBy.connectionId) : null;
  return kind === null ? null : engineTraits({ kind }).engine;
}
