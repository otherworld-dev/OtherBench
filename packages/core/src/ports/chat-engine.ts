import type { CanonMessage, EngineMeta, NoteAttachment, SerializedError } from '../types/messages.js';
import type { CommandRow } from '../domain/context-lines.js';
import type { EngineId } from '../domain/engine-traits.js';
import type { SubagentEvent } from '../domain/parts.js';
import type { BackgroundHelper } from '../types/background.js';
export type { BackgroundHelper } from '../types/background.js';
import type { ClaudeAccountRef } from '../types/claude-accounts.js';
import type { ClaudeEffort, Connection, ResolvedProfile } from '../types/config.js';
import type { PlanUsage, Usage } from '../types/usage.js';
import type { ResolvedFolder } from '../types/workspace.js';
import type { PlanGate } from '../types/thread.js';
import type { ReplySkills, SubagentHost, SubagentTag, ToolSpec } from './tool-provider.js';

/**
 * Loads the bytes of an image a tool result in the history refers to.
 * The reference is named with the chat and the message that holds it, and the
 * loader answers `null` unless that attachment was stored for exactly that
 * chat and message: an id that came from tool output, MCP, a sub-agent or
 * another chat's history gets no bytes. It is the only way an engine turns a
 * stored tool image back into bytes (`loadAttachment` is for what the user
 * attached, and is never used for these).
 */
export type ToolImageLoader = (ref: { chatId: string; messageId: string; attachmentId: string }) => Promise<Buffer | null>;

/**
 * The size a stored tool image's row states, in bytes, for the same reference a
 * `ToolImageLoader` is given; `null` when it isn't stored for that chat and
 * message (then nothing is loaded). It lets an engine decide what a request may
 * carry before it reads any bytes.
 */
export type ToolImageSizer = (ref: { chatId: string; messageId: string; attachmentId: string }) => number | null;

export interface EngineRequest {
  profile: ResolvedProfile;
  messages: CanonMessage[];
  tools: ToolSpec[];
  signal: AbortSignal;
  /** The chat this turn belongs to -- every message in `messages` shares it. */
  chatId: string;
  /**
   * The id of the assistant message this stream is producing. The caller
   * (the TurnRunner) allocates this id and persists the row *before*
   * calling `stream()`, so it is always available here -- unlike `chatId`,
   * it cannot be derived from `messages` (the message doesn't exist yet).
   * Tool executions need this for `ToolContext.messageId` correlation.
   */
  messageId: string;
  /**
   * The chat's configured workspace root (`Chat.workspaceRoot`), or `null`
   * if none is set. Threaded through so the engine can populate
   * `ToolContext.workspaceRoot` for every tool execution -- fs/shell tools
   * (and `PermissionBroker.decide()`) require this to be non-null to operate
   * at all (see `containPath`/`PermissionBroker`). Added alongside
   * `chatId`/`messageId` for the same reason: tool execution needs it and it
   * cannot be derived from `messages`.
   */
  workspaceRoot: string | null;
  /** The chat's extra folders on this machine, for `ToolContext.folders` (and Claude Code's additional directories). */
  folders?: ResolvedFolder[];
  /**
   * Loads an attachment's raw bytes by id, for `toModelMessages`
   * (engine-aisdk/convert.ts) to embed real image/file content when the
   * target model's declared capabilities allow it. Optional -- and
   * deliberately never called when it's absent -- because plenty of callers
   * (every pre-task-21 test, any request whose messages carry no `image`/
   * `file` parts) have no attachments to load at all. Populated by whoever
   * assembles the request (`TurnRunner`, via `TurnRunnerOptions.loadAttachment`)
   * from the same `AttachmentRepo` + content-addressed blob store that
   * `routes/attachments.ts` writes to on upload.
   */
  loadAttachment?: (id: string) => Promise<Buffer>;
  /** Loads a stored tool image for replay, checked against this chat and thread (see `ToolImageLoader`). Absent: stored tool images are replayed as a text note. */
  loadToolImage?: ToolImageLoader;
  /** The size of a stored tool image (see `ToolImageSizer`), so the engine can budget a request without reading bytes. */
  toolImageSize?: ToolImageSizer;
  /** The size of a user's attachment in this chat, or null when it isn't available here: the same use, for `loadAttachment`. */
  attachmentSize?: (id: string) => number | null;
  /**
   * `'utility'` marks a tool-less side call (auto-title, summaries) that must
   * not create a resumable session or load user settings. Default `'turn'`.
   */
  purpose?: 'turn' | 'utility';
  /**
   * The id of the newest message in this chat whose `engineMeta.sessionId`
   * equals `sessionId`, or null. Lets a session-keeping engine tell whether
   * the message it continues from is still that session's tip.
   */
  latestMessageForSession?: (sessionId: string) => string | null;
  /** The engine a reply ran on (`engineOfMessage`), so a history block can tell another engine's work from the reader's. Set by `TurnRunner`. */
  engineOf?: (m: CanonMessage) => EngineId | null;
  /**
   * The id of every message from the root to the new user message, not cut at
   * a /clear or /compact line as `messages` is. Set by `TurnRunner`.
   */
  branchIds?: () => ReadonlySet<string>;
  /**
   * Whether a failed reply on this path is no longer as it was when this
   * request was made (a retry rewrites one in place), so an engine that told
   * its session about it knows the session has the old one. Set by
   * `TurnRunner`, only for an engine that keeps sessions, and never on a turn
   * the engine started by itself. Holds no message, so it may be kept.
   */
  failedRepliesChanged?: () => boolean;
  /**
   * The newest stored summary of this path's start that still matches the
   * stored messages it covers, never one from above a /clear or /compact line;
   * for a history block that has to leave something out. Reads the whole
   * history again, so asked only then. Set by `TurnRunner` as
   * `failedRepliesChanged` is, and only when the path has a stored summary.
   */
  historySummary?: () => { uptoMessageId: string; text: string } | null;
  /**
   * The chat's Auto toggle (`Chat.autoMode`), read fresh for every turn, so a
   * change applies from the next turn and never mid-turn. Only the Claude Code
   * engine reads it (Claude login only, never for utility calls); every other
   * engine ignores it. On an `unattended` request it is the schedule's Auto
   * (`TurnInput.unattendedAuto`), never the chat's.
   */
  autoMode?: boolean;
  /** The chat's effort (`Chat.effort`), read fresh for every turn. The Claude Code and Codex engines read it; unset follows the user's Claude Code settings, or the Codex model's own. */
  effort?: ClaudeEffort;
  /** The Claude account this turn runs on (`Chat.claudeAccount`, resolved). Only the Claude Code engine reads it; unset is main. */
  claudeAccount?: ClaudeAccountRef;
  /**
   * Offer `set_chat_agenda` (spec 2026-12-07-chat-agenda-design). Set only by `TurnRunner`: Settings has the agenda on
   * and the chat wasn't made by another chat's agent. API engines get it as a listed tool instead; Claude Code reads this.
   */
  agenda?: boolean;
  /** This reply's plan approval when the chat's Plan mode is on (TurnRunner makes one per reply); copied onto every ToolContext. */
  plan?: PlanGate;
  /**
   * A scheduled run with nobody watching: every engine copies it onto each
   * tool call's `ToolContext.unattended` (Claude Code onto its gate's
   * context), so a call that would need a card is refused instead.
   */
  unattended?: boolean;
  /**
   * A turn in a job chat (docs/features/jobs.md). Set only by
   * `TurnRunner`, from its `jobFolderFor` (the local job table), never from
   * a request body. Every engine copies it onto each `ToolContext.job`; the
   * Claude Code engine also loads no settings from the folder, keeps git on
   * this machine from running the folder's hooks, and offers no tool that
   * reaches past the folder.
   */
  job?: boolean;
  /**
   * A turn in a guided chat (docs/features/guided-chats.md). Set only by `TurnRunner`, from its `guidedFor` (the local
   * guided table), never from a request body. `tools` are the names of the chat's own add-on tools, copied onto each
   * `ToolContext.guided`; `relay` are those tools ungated, for the Claude Code engine's relay (its gate decides each
   * call through the broker first, as for an MCP tool). The Claude Code engine then offers no built-in tool, loads no
   * settings, and relays these tools and nothing else; `tools` on the request are the same tools, gated, for an API
   * engine.
   */
  guided?: { tools: readonly string[]; relay: ToolSpec[] };
  /**
   * A turn in an app's incognito chat (docs/features/incognito-chat.md). Set only by `TurnRunner`, on a sub-agent's request
   * too. `closedFolders` are where notes about the folder are kept, there or not: no file tool opens anything in them
   * (`ToolContext.closedNotes`). An engine that reads the folder's rules, settings or memory by itself reads none of it.
   */
  incognito?: { closedFolders: readonly string[] };
  /** The project's notes folder when this turn may save notes there (`ToolContext.notesRoot`). Set only by `TurnRunner`, never on a sub-agent's request. */
  notesRoot?: string;
  /** The skills this turn may load (`ToolContext.skills`). Set only by `TurnRunner`, never on a sub-agent's request. */
  skills?: ReplySkills;
  /**
   * A handover summary (the message answered holds a `handover-request` part): an engine that writes
   * handovers (`EngineTraits.writesHandovers`) sends its fixed prompt and refuses every tool call, so the reply can
   * never stop on a card. The others ignore it.
   */
  handover?: boolean;
  /**
   * On a handover: this summary and the earlier ones of the same reply that failed or were stopped. A session that holds
   * only these after that reply can still sum the chat up. Set by `TurnRunner`; only the Codex engine reads it.
   */
  unfinishedHandovers?: () => ReadonlySet<string>;
  /** The reply's sub-agent runner, handed to tools on `ToolContext.subagents`. Absent: the `subagent` tool says sub-agents aren't available. */
  subagents?: SubagentHost;
  /** Set on a sub-agent's own request: every tool call it makes carries it. */
  subagent?: SubagentTag;
}

export type EngineEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  /**
   * The model started thinking at `since` (epoch ms), or stopped (null), with
   * an estimate of the tokens thought so far in this block when the engine
   * has one. Live only: replayed from the stream buffer, never stored. A model
   * whose thinking text isn't shown (Claude Code's) can think for minutes with
   * nothing else arriving; this is what says it is still working.
   */
  | { type: 'thinking'; since: number | null; tokens?: number }
  | { type: 'tool-call'; id: string; name: string; args: unknown }
  | { type: 'tool-result'; id: string; name: string; result: unknown; isError: boolean }
  | { type: 'finish'; usage: Usage; finishReason: string }
  | { type: 'error'; error: SerializedError }
  | { type: 'engine-meta'; meta: EngineMeta }
  | { type: 'notice'; text: string }
  | { type: 'context-summary'; text: string; preTokens?: number; postTokens?: number }
  /**
   * A helper the engine's own agent started (Claude Code's Task or Agent
   * tool), told the way an API sub-agent is: `callId` is the tool call that
   * started it. Folded into the reply's parts as a `subagent` part.
   */
  | { type: 'subagent'; callId: string; event: SubagentEvent }
  /** The engine's agent started reading a note the user sent mid-reply; the runner folds it into the reply at this point. */
  | { type: 'note-picked'; noteId: string };

export interface DiscoveredModel {
  modelId: string;
  displayName: string;
  contextWindow: number | null;
  supportsVision: boolean | null;
  supportsTools: boolean | null;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

/**
 * A turn the engine's agent started by itself while no reply was running
 * (Claude Code carrying on after a background helper reported back, spec
 * 2026-10-17-claude-background-helpers-design). Whoever runs it makes the
 * reply and calls `run` once; nobody running it calls `decline`.
 */
export interface SelfStart {
  chatId: string;
  /** The newest reply of the session that started it: the new reply's parent. */
  afterMessageId: string;
  profileId: string;
  /** The notice at the top of the reply, e.g. 'Carried on after the helper "implementer" reported back.' */
  notice: string;
  /** Carried over from the reply before it: a scheduled run's helpers carry on unattended. */
  unattended: boolean;
  /** Carried over with `unattended`: the schedule allowed auto mode, so the self-started reply keeps it. */
  unattendedAuto?: boolean;
  /** Set when Claude Code is running notes the user sent mid-reply as their own turn (a follow-on); `notice` is '' then. */
  noteIds?: string[];
  /** Runs the turn for the reply `req` describes, gated like a reply the user asked for. Iterate once. */
  run(req: EngineRequest): AsyncIterable<EngineEvent>;
  /** Nobody will run it: the engine reads the turn to its end and discards it. */
  decline(): void;
}

/** Work an engine's agent does between replies, reported to whoever runs replies. */
export type EngineBackgroundEvent =
  | { type: 'self-start'; start: SelfStart }
  /** The chat's background tasks now (the whole set, replacing the last). */
  | { type: 'helpers'; chatId: string; helpers: BackgroundHelper[] }
  /** A change to a helper's card in an earlier reply `messageId`: it finished, or went back to work. */
  | { type: 'helper-event'; chatId: string; messageId: string; callId: string; event: SubagentEvent }
  /** Notes the user sent mid-reply that the agent never read: the reply ended, so they are the user's to resend. */
  | { type: 'notes-dropped'; chatId: string; noteIds: string[] };

/** A background task that is running but can't be stopped from here; its message says why, for the person who asked. */
export class HelperStopError extends Error {
  override readonly name = 'HelperStopError';
}

export interface ChatEngine {
  stream(req: EngineRequest): AsyncIterable<EngineEvent>;
  /** Where the engine reports work its agent does between replies (one handler; a later call replaces it). */
  onBackground?(handler: (event: EngineBackgroundEvent) => void): void;
  /** Pushes a note into the running reply `messageId`. False when that reply isn't running here or can't take one. */
  sendToReply?(messageId: string, note: { id: string; text: string; attachments: NoteAttachment[] }): Promise<boolean>;
  /** Takes back a note the agent hasn't started reading, where the engine still can. True when it was removed. */
  withdrawNote?(noteId: string): Promise<boolean>;
  /**
   * Whether the engine still has a note it took (queued, started or read).
   * False means nothing will ever fold it, run it or report it dropped, so
   * the note is the user's again.
   */
  knowsNote?(noteId: string): boolean;
  /** Stops one of a chat's background tasks; false when no such task is running. Throws HelperStopError when it can't be stopped. */
  stopHelper?(chatId: string, taskId: string): Promise<boolean>;
  /** A chat's settings changed (any chat's, with no id): what applies to work running now (Auto) is applied at once. */
  refreshChatSettings?(chatId?: string): void;
  /** Ends what the engine keeps running for the chats `gone` picks (they were deleted): their processes and background tasks. */
  closeChats?(gone: (chatId: string) => boolean): void;
  /** The slash commands the engine's agent offers in a chat, for the chat's slash menu. Only the Claude Code engine has any. */
  listCommands?(input: { chatId: string; profile: ResolvedProfile; workspaceRoot: string | null }): Promise<CommandRow[]>;
  listModels(conn: Connection, apiKey: string | null): Promise<DiscoveredModel[]>;
  testConnection(conn: Connection, apiKey: string | null): Promise<ConnectionTestResult>;
  /**
   * How much of the subscription's usage limits `conn`'s login has used, or
   * null when it has no plan limits (an API key or endpoint, or the engine
   * can't tell). Only the Claude Code engine (Deck #825) and Codex's answer. Rejects
   * when the reading fails.
   */
  planUsage?(conn: Connection, account?: ClaudeAccountRef): Promise<PlanUsage | null>;
  /** Stops anything the engine keeps running between turns (Claude Code's live processes). Called once, at shutdown. */
  dispose?(): void;
}
