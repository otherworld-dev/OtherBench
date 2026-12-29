import type { ScheduleRunStatus } from '../domain/schedule.js';
import type { Chat } from '../ports/store.js';
import type { MessageStatus } from './messages.js';

/** The Inspector's sections that are each machine's own and never sync. */
export type ToolStateSection = 'mcp' | 'grants' | 'audit';

/** How a computer-use start a paired machine asked for ended without a session (`peer-computer-start`). */
export type ComputerStartOutcome = 'declined' | 'unanswered' | 'not_started';
export const COMPUTER_START_OUTCOMES: readonly ComputerStartOutcome[] = ['declined', 'unanswered', 'not_started'];

/**
 * App-wide events (v2 plan, Task 34): what changed anywhere in the app, as
 * opposed to one chat's turn stream. `GET /api/events` sends them so every
 * window (and the tray) stays current without polling.
 *
 * `/api/events` isn't on the peer listener, and none of these events is sent
 * to a paired machine as it is. What a paired machine needs to know live goes
 * over its own `/peer/events` stream instead, as the `activity` announcement
 * (`PeerService.activity`): the ids of the chats with a reply running, with
 * background tasks, waiting on a card (and since when), and controlling this
 * computer with their last action, whole each time; it arrives here as
 * `peer-activity`, and `GET /api/peers` carries it. Its schedules go the same way as the `schedules`
 * announcement, whole each time they change, and arrive as `peer-schedules` (`GET /api/peers/schedules`,
 * read-only). Synced rows arrive by
 * sync (`sync-applied`). Grants, the audit trail and MCP health never sync: a
 * paired machine reads them over the peer listener for a chat that runs here
 * (`chatToolStateRoutes`), and is told when they change by the `tool-state`
 * announcement (which section, and the chat), arriving as `peer-tool-state`.
 * A computer-use start a machine asked another for that didn't start there is
 * told to the machine that asked alone, as the `computer-start` announcement
 * (the chat and one word), arriving as `peer-computer-start`.
 */
export type AppEvent =
  | { type: 'chat-created' | 'chat-updated'; chat: Chat }
  | { type: 'chat-deleted'; chatId: string }
  /** `selfStarted`: nobody asked for this reply, the agent carried on by itself after a background task finished. */
  | { type: 'turn-started'; chatId: string; messageIds: string[]; selfStarted?: boolean }
  | { type: 'turn-finished'; chatId: string; messageId: string; status: MessageStatus }
  /** A chat-to-chat send from or to these chats changed (spec 2026-11-06-chat-to-chat-design): re-read their sends. */
  | { type: 'chat-sends-changed'; chatIds: string[] }
  /** A setup change started or stopped waiting for the user (docs/features/setup-changes.md). */
  | { type: 'setup-changes-changed' }
  /**
   * A send from `chatId` waits because the machine its target runs on is off or busy (spec
   * 2026-11-13-chat-sends-across-machines-design): the send card offers Run here, Wait and Cancel. Once per hold.
   */
  | { type: 'chat-send-held'; chatId: string; sendId: string; machine: string; reason: string }
  /** `at`: when the card started waiting (ms), stamped by the server's event bus if the emitter didn't. */
  | { type: 'approval-requested'; chatId: string; messageId: string; requestId: string; toolName: string; kind?: 'question' | 'plan' | 'generation' | 'browser' | 'command'; at?: number }
  | { type: 'approval-resolved'; chatId: string; requestId: string }
  /** A chat moved to another Claude account after the first hit its usage limit. `from`/`to` are display names; `resetsAt` is ms epoch. */
  | { type: 'claude-account-switched'; chatId: string; from: string; to: string; resetsAt: number | null; midReply: boolean }
  /** A chat was handed over to a fresh chat (spec 2026-11-06-fresh-chat-handover-design): the window that asked opens it, the rest say so. */
  | { type: 'chat-handed-over'; fromChatId: string; toChatId: string; title: string }
  /** Every Claude account is out of usage; `resets` says when each is back. */
  | { type: 'claude-accounts-exhausted'; chatId: string; resets: { name: string; resetsAt: number | null }[] }
  /** A machine was paired, renamed or removed: re-read the list. */
  | { type: 'peers-changed' }
  /** A paired machine became reachable or unreachable; `since` is when. */
  | { type: 'peer-status'; nodeId: string; status: 'reachable' | 'unreachable'; since: number }
  | { type: 'sync-applied'; nodeId: string; changed: number }
  /** A paired machine said which of its chats have a reply running: re-read the list (#790). */
  | { type: 'peer-activity'; nodeId: string }
  /** A paired machine said what its schedules are now (read-only here): re-read `GET /api/peers/schedules`. */
  | { type: 'peer-schedules'; nodeId: string }
  /**
   * A computer-use start this machine asked a paired machine for didn't start there: its person said no
   * (`declined`), nobody answered its dialog in time (`unanswered`), or it couldn't start for another reason
   * (`not_started`). Only the outcome: the reason in that machine's words stays in its log.
   */
  | { type: 'peer-computer-start'; nodeId: string; chatId: string; outcome: ComputerStartOutcome }
  /** A paired machine's grants, audit trail or MCP health changed there: re-read that section for a chat running there. `chatId` null: any chat. */
  | { type: 'peer-tool-state'; nodeId: string; section: ToolStateSection; chatId: string | null }
  /** A schedule was made, changed or deleted: re-read the list (spec 2026-10-12-scheduled-tasks-design). */
  | { type: 'schedules-changed' }
  /** A scheduled run's reply has started. */
  | { type: 'schedule-run-started'; scheduleId: string; scheduleName: string; runId: string; chatId: string; messageId: string }
  /**
   * A scheduled run ended (or never started). `chatId` is the run's chat, else
   * the schedule's own chat, else null; `messageId` is null when no reply was made.
   */
  | {
      type: 'schedule-run-finished';
      scheduleId: string;
      scheduleName: string;
      runId: string;
      chatId: string | null;
      messageId: string | null;
      status: ScheduleRunStatus;
      detail: string | null;
    }
  /**
   * A chat started or stopped controlling this computer, or acted (computer use); `lastAction` is a one-line summary,
   * and `startedFrom` the name of the paired machine the session was started from, when it was.
   */
  | { type: 'computer-session'; chatId: string; active: boolean; lastAction?: string; startedFrom?: string }
  /** How many background tasks a chat's agent has running now (spec 2026-10-17-claude-background-helpers-design); 0 when none. */
  | { type: 'background-tasks'; chatId: string; count: number }
  /** An app or app folder was made, changed or deleted on this machine: re-read both lists, as an undocked window holds its own. */
  | { type: 'apps-changed' }
  /** An app's terminals were opened, renamed, ended or closed (spec 2026-10-21-code-terminal-design): re-read its list. */
  | { type: 'terminals-changed'; appId: string }
  /** The Overview's GitHub and Deck check started or finished, or something was ticked off: re-read it (spec 2026-10-26-overview-design). */
  | { type: 'overview-changed' }
  /** A skill was switched on or off for a profile: re-read that profile, as each window holds its own. */
  | { type: 'profile-changed'; profileId: string }
  /** What is offered of skills or commands changed (a project's allowed or taken back, a command saved or deleted): re-read what a chat has, and what waits. */
  | { type: 'project-skills-changed' }
  /** GitHub or Nextcloud was turned on or off (Settings, Features): re-read the settings, as each window holds its own. */
  | { type: 'settings-changed' }
  /** Something an add-on shows changed (docs/features/addons.md): its settings page re-reads. */
  | { type: 'addon-changed'; id: string }
  /**
   * An MCP server's health may have changed (its status, error, tool count or sign-in state), or a server was added,
   * edited or deleted: re-read `GET /api/mcp-servers`. `serverId` is null when it could be any of them.
   */
  | { type: 'mcp-changed'; serverId: string | null }
  /** A grant was made, used up or revoked: re-read the chat's grants. `chatId` is null for an "always" grant, which every chat lists. */
  | { type: 'grants-changed'; chatId: string | null }
  /** A gated tool call was audited in this chat: re-read its audit trail. */
  | { type: 'audit-changed'; chatId: string };

/** A tool call waiting for the user's approval, as the app-wide stream reports it. */
export interface PendingApprovalSummary {
  chatId: string;
  messageId: string;
  requestId: string;
  toolName: string;
  /** Set for a question or plan card (spec 2026-10-12-thread-cards-design); absent for a tool approval. */
  kind?: 'question' | 'plan' | 'generation' | 'browser' | 'command';
  /**
   * When the card started waiting (ms), so the sidebar's Needs you list keeps a chat's place across reloads. Always
   * set by the server; optional only so older objects type-check.
   */
  at?: number;
}

/** A reply still being written, as the app-wide stream reports it. */
export interface RunningTurnSummary {
  chatId: string;
  messageId: string;
}

/** A chat that is controlling this computer, as the app-wide stream reports it. */
export interface ComputerSessionSummary {
  chatId: string;
  lastAction?: string;
  /** The paired machine the session was started from, by name; absent for one started here. */
  startedFrom?: string;
}

/** A chat with background tasks running, as the app-wide stream reports it. */
export interface BackgroundChatSummary {
  chatId: string;
  count: number;
}

/** The `hello` that opens `GET /api/events`: the state a new subscriber can't rebuild from later events. */
export interface AppEventsHello {
  pendingApprovals: PendingApprovalSummary[];
  /** Replies started and not yet finished, so a window opened mid-reply knows which chats are working (#824). */
  runningTurns: RunningTurnSummary[];
  /** Chats controlling this computer right now (computer use), so a window opened mid-session shows the banner. */
  computerSessions?: ComputerSessionSummary[];
  /** Chats with background tasks running, so a window opened meanwhile marks them in the sidebar. */
  backgroundChats?: BackgroundChatSummary[];
}
