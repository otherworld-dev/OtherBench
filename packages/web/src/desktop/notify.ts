import type { ScheduleRunStatus } from '@otherbench/core/domain/schedule.js';
import type { AppEvent } from '@otherbench/core/types/events.js';

/** localStorage key for the notification toggles. Per device, like the window it notifies from. */
export const NOTIFY_STORAGE_KEY = 'otherbench.notifications';

/** Which events raise a desktop notification (Settings → Desktop). */
export interface NotifyPrefs {
  /** A reply finished (or failed). */
  replies: boolean;
  /** A tool call, question or plan is waiting for the user. */
  approvals: boolean;
  /** A scheduled run ended or didn't start; shown even while OtherBench is focused. */
  scheduled: boolean;
}

export const DEFAULT_NOTIFY_PREFS: NotifyPrefs = { replies: true, approvals: true, scheduled: true };

export function loadNotifyPrefs(): NotifyPrefs {
  try {
    const raw = window.localStorage.getItem(NOTIFY_STORAGE_KEY);
    if (!raw) return DEFAULT_NOTIFY_PREFS;
    const parsed = JSON.parse(raw) as Partial<NotifyPrefs>;
    return {
      replies: typeof parsed.replies === 'boolean' ? parsed.replies : DEFAULT_NOTIFY_PREFS.replies,
      approvals: typeof parsed.approvals === 'boolean' ? parsed.approvals : DEFAULT_NOTIFY_PREFS.approvals,
      scheduled: typeof parsed.scheduled === 'boolean' ? parsed.scheduled : DEFAULT_NOTIFY_PREFS.scheduled,
    };
  } catch {
    return DEFAULT_NOTIFY_PREFS;
  }
}

export function saveNotifyPrefs(prefs: NotifyPrefs): void {
  try {
    window.localStorage.setItem(NOTIFY_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // storage blocked or full -- the toggle still applies until the app restarts.
  }
}

/**
 * How long the end of a self-started reply waits before saying so: Claude Code
 * runs the next queued task report straight after a turn, so a chat that goes
 * on working has announced its next reply by then.
 */
export const SETTLE_MS = 3000;

export interface NotifierDeps {
  /** Whether the window holding `chatId` has focus right now; nothing is shown while it does. */
  isFocused(chatId: string): Promise<boolean>;
  /** Whether `chatId` still has a reply or a background task running. */
  isBusy(chatId: string): boolean;
  /** `chatId` lets a click open the chat (Windows); null opens just OtherBench. */
  show(title: string, body: string, chatId: string | null): Promise<void>;
  /** The chat's title for the notification's heading, or null if it isn't loaded. */
  chatTitle(chatId: string): string | null;
  prefs(): NotifyPrefs;
}

/** The body of a scheduled run's notification, desktop or browser (`lib/browserNotify.ts`). */
export function scheduledRunBody(status: ScheduleRunStatus, detail: string | null): string {
  switch (status) {
    case 'complete':
      return 'Finished';
    case 'error':
      return `Failed: ${detail ?? 'the reply failed.'}`;
    case 'timed_out':
      // The detail names the limit: "Stopped at the schedule's time limit of 30 minutes."
      return detail ? `Timed out. ${detail}` : 'Timed out';
    case 'cancelled':
      return 'Stopped';
    case 'not_started':
      return `Didn't run: ${detail ?? 'it could not start.'}`;
    case 'running':
      return 'Running';
  }
}

/**
 * Turns app-wide events into desktop notifications (v2 plan, Task 38): a
 * reply finishing or failing, and a tool call needing approval, only while
 * the window isn't focused, once per message or request. A scheduled run
 * ending (or not starting) is shown even while the window is focused, since
 * nobody was watching it, once per run; the run's own reply doesn't also
 * raise "Reply finished". A reply the agent started by itself after a
 * background task finished is only worth a look once the chat has settled, so
 * its end says nothing while the chat has anything else running; its failures
 * and approvals are shown as usual. On Windows clicking
 * the notification opens its chat; elsewhere clicks aren't reported, so it
 * also remembers the last chat it notified about, and opening OtherBench from the
 * tray goes there (`takeLastChat`).
 */
export class Notifier {
  private readonly sent = new Set<string>();
  private lastChatId: string | null = null;
  /** Replies written by scheduled runs: their own notification says the run ended, so the plain "Reply finished" is skipped. */
  private readonly scheduledMessages = new Set<string>();
  /** Replies the agent started by itself. */
  private readonly selfStartedMessages = new Set<string>();

  constructor(private readonly deps: NotifierDeps) {}

  async handle(e: AppEvent): Promise<void> {
    if (e.type === 'turn-started') {
      if (e.selfStarted) for (const id of e.messageIds) this.selfStartedMessages.add(id);
      return;
    }
    if (e.type === 'schedule-run-started') {
      this.scheduledMessages.add(e.messageId);
      return;
    }
    if (e.type === 'schedule-run-finished') {
      if (e.messageId) this.scheduledMessages.add(e.messageId);
      if (!this.deps.prefs().scheduled) return;
      const runKey = `schedule-run:${e.runId}`;
      if (this.sent.has(runKey)) return;
      this.sent.add(runKey);
      if (e.chatId) this.lastChatId = e.chatId;
      // Shown whether or not the window has focus: nobody was watching this run.
      await this.deps.show(e.scheduleName, scheduledRunBody(e.status, e.detail), e.chatId);
      return;
    }
    if (e.type === 'chat-send-held') {
      // A send waits for a machine that is off: its card asks Run here, Wait or Cancel.
      if (!this.deps.prefs().approvals) return;
      const key = `chat-send:${e.sendId}`;
      if (this.sent.has(key) || (await this.deps.isFocused(e.chatId)) || this.sent.has(key)) return;
      this.sent.add(key);
      this.lastChatId = e.chatId;
      await this.deps.show(this.deps.chatTitle(e.chatId) ?? 'OtherBench', e.reason, e.chatId);
      return;
    }
    if (e.type === 'turn-finished' && this.scheduledMessages.has(e.messageId)) return;
    let key: string;
    let body: string;
    if (e.type === 'turn-finished' && (e.status === 'complete' || e.status === 'error')) {
      if (!this.deps.prefs().replies) return;
      key = `message:${e.messageId}`;
      body = e.status === 'complete' ? 'Reply finished' : 'Reply failed';
      if (e.status === 'complete' && this.selfStartedMessages.has(e.messageId)) {
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
        if (this.deps.isBusy(e.chatId)) return;
      }
    } else if (e.type === 'approval-requested') {
      if (!this.deps.prefs().approvals) return;
      key = `request:${e.requestId}`;
      body = e.kind === 'question' ? 'Waiting for your answer' : e.kind === 'plan' ? 'Plan waiting for your approval' : e.kind === 'generation' ? 'Prompt waiting for you to generate' : e.kind === 'browser' ? 'Needs you in the browser' : e.kind === 'command' ? 'Command waiting for you to look at' : `Approval needed: ${e.toolName}`;
    } else {
      return;
    }
    if (this.sent.has(key) || (await this.deps.isFocused(e.chatId)) || this.sent.has(key)) return;
    this.sent.add(key);
    this.lastChatId = e.chatId;
    await this.deps.show(this.deps.chatTitle(e.chatId) ?? 'OtherBench', body, e.chatId);
  }

  /** The chat last notified about, once: opening from the tray consumes it. */
  takeLastChat(): string | null {
    const id = this.lastChatId;
    this.lastChatId = null;
    return id;
  }
}
