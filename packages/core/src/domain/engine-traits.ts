/**
 * What the engine behind a connection does, so call sites ask for the
 * behaviour they mean instead of naming a connection kind. Pure, and
 * browser-safe: the web UI imports it.
 */
import type { AppSettings } from '../ports/store.js';
import { isClaudeLogin } from '../types/claude-accounts.js';
import type { Connection, ConnectionKind, Profile } from '../types/config.js';
import type { CanonMessage, EngineMeta, ErrorKind } from '../types/messages.js';
import { availableOn } from './availability.js';
import { isPublicAddress, normaliseHost } from './browser-hosts.js';
import { isGenerationKind } from './media.js';
import { isLocalOrPrivateHost } from './network-hosts.js';

/** Which engine runs a connection's turns: the AI SDK ('api'), Claude Code or Codex. */
export type EngineId = 'api' | 'claude_code' | 'codex';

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
  /** Is given OtherBench's list of tools for the turn (`EngineRequest.tools`), and told their names. */
  takesListedTools: boolean;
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
  takesListedTools: true,
  readsProjectFiles: false,
  mayRunJobs: true,
  mayRunGuidedChats: true,
};

/** Generation connections (images and video) are never a chat model, so nothing is on. */
const GENERATION: EngineTraits = { ...API, takesListedTools: false, mayRunJobs: false, mayRunGuidedChats: false };

const TRAITS: Record<ConnectionKind, EngineTraits> = {
  claude_code: {
    engine: 'claude_code',
    runsOwnTools: true,
    keepsSessions: true,
    compactsItself: true,
    takesMidReplyMessages: true,
    offersAuto: true,
    offersEffort: true,
    takesListedTools: false,
    readsProjectFiles: true,
    mayRunJobs: true,
    mayRunGuidedChats: true,
  },
  codex: {
    engine: 'codex',
    runsOwnTools: true,
    keepsSessions: true,
    compactsItself: true,
    takesMidReplyMessages: false,
    offersAuto: false,
    offersEffort: true,
    takesListedTools: true,
    readsProjectFiles: false,
    mayRunJobs: false,
    mayRunGuidedChats: false,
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

/** Why a connection can't run a job or a guided chat, in words; null when it can. */
export function engineRefusal(c: Pick<Connection, 'kind'>, what: 'jobs' | 'guided chats'): string | null {
  const traits = engineTraits(c);
  if (what === 'jobs' ? traits.mayRunJobs : traits.mayRunGuidedChats) return null;
  return `${c.kind === 'codex' ? 'Codex' : 'This profile'} can't run ${what} yet. Choose another profile.`;
}

export const CODEX_NO_SCHEDULES = "Codex can't run schedules yet. Choose another profile.";
export const CODEX_NO_PLAN_MODE = 'Codex has no Plan mode yet. Turn Plan mode off, or choose another profile.';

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
    case 'codex':
      return 'codex';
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
export function engineOfMessage(m: Pick<CanonMessage, 'role' | 'producedBy'> & { engineMeta?: Pick<EngineMeta, 'engine'> }, kindOf: (connectionId: string) => ConnectionKind | null): EngineId | null {
  if (m.role !== 'assistant') return null;
  if (m.engineMeta) return m.engineMeta.engine;
  const kind = m.producedBy ? kindOf(m.producedBy.connectionId) : null;
  return kind === null ? null : engineTraits({ kind }).engine;
}

/** The groups in the order the UI lists them. */
export const ENGINE_GROUPS = Object.keys(ENGINE_GROUP_NAMES) as EngineGroup[];

/** The group a connection's chats belong to; null when it can't chat (image and video generators, a kind this build doesn't know). */
export function chatEngineGroup(c: Pick<Connection, 'kind' | 'baseUrl'>): EngineGroup | null {
  return isKnownKind(c.kind) && !isGenerationKind(c.kind) ? engineGroup(c) : null;
}

/** Who wrote a reply: its Claude login session's group, else its connection's; null when neither can be told. */
export function engineGroupOfReply(m: CanonMessage, connectionOf: (id: string) => Pick<Connection, 'kind' | 'baseUrl'> | null | undefined): EngineGroup | null {
  if (m.engineMeta && isClaudeLogin(m.engineMeta.backend)) return 'claude';
  const connection = m.producedBy ? connectionOf(m.producedBy.connectionId) : null;
  return connection ? engineGroup(connection) : null;
}

/** The chat profiles usable on this machine, by group, in the order given; a group with none is left out. */
export function engineProfiles(i: { profiles: Profile[]; connections: Connection[]; selfNodeId: string }): { group: EngineGroup; profiles: Profile[] }[] {
  const groupOf = new Map(i.connections.map((c) => [c.id, availableOn(c, i.selfNodeId) ? chatEngineGroup(c) : null]));
  const live = i.profiles.filter((p) => p.archivedAt === null);
  return ENGINE_GROUPS.map((group) => ({ group, profiles: live.filter((p) => groupOf.get(p.connectionId) === group) })).filter((g) => g.profiles.length > 0);
}

/** The failures "Carry on with..." is offered for: a limit, a sign-in problem, service trouble, a refusal. */
export const CARRY_ON_KINDS: readonly ErrorKind[] = ['rate_limit', 'auth', 'transient', 'content_filter'];

/** Whether the reply's own model declined to go on: the mark TurnRunner puts on its note. */
export function wasRefused(m: CanonMessage): boolean {
  return m.parts.some((p) => p.type === 'notice' && p.refused === true);
}

/** Whether a reply ended in a way "Carry on with..." is offered for: a failure of `CARRY_ON_KINDS`, or a refusal, which most engines finish as `complete`. */
export function canCarryOn(m: CanonMessage): boolean {
  if (m.role !== 'assistant') return false;
  if (m.status === 'error') return m.error !== null && CARRY_ON_KINDS.includes(m.error.kind);
  return m.status === 'complete' && wasRefused(m);
}

/**
 * Who a failed reply can be carried on with: one profile for each group but
 * its own. That is the default set for the group, or its first profile when
 * none is set or the one set can't be used. A connection whose last test
 * failed is left out.
 */
export function carryOnTargets(i: {
  failed: CanonMessage;
  profiles: Profile[];
  connections: Connection[];
  defaults: AppSettings['engineDefaults'];
  selfNodeId: string;
}): { group: EngineGroup; profile: Profile }[] {
  const own = engineGroupOfReply(i.failed, (id) => i.connections.find((c) => c.id === id));
  return engineProfiles({ ...i, connections: i.connections.filter((c) => c.status !== 'error') })
    .filter((g) => g.group !== own)
    .map(({ group, profiles }) => ({ group, profile: profiles.find((p) => p.id === i.defaults?.[group]) ?? profiles[0]! }));
}

/** The message that carries a failed reply on as another profile; `from` and `to` are profile names. */
export function carryOnPrompt(from: string, to: string): string {
  return `[OtherBench] Carry on from where this stopped. The last reply, by ${from}, stopped before it was finished, and you're now answering as ${to}. Don't start over: check what's already been done (files changed, commands run) first.`;
}
