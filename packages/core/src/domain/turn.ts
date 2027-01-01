import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { jobProfile } from './job.js';
import { guidedEndedReason, guidedProfile } from './guided.js';
import { chatLockOf, isAppIncognito, isIncognito, lockedTurnProblem } from './chat-lock.js';
import type { ChatEngine, EngineEvent, EngineRequest, ToolImageLoader, ToolImageSizer } from '../ports/chat-engine.js';
import type { Chat, Store } from '../ports/store.js';
import type { ToolProvider } from '../ports/tool-provider.js';
import type { CanonMessage, MessageStatus, Part, SerializedError, UserNotePart } from '../types/messages.js';
import type { ResolvedProfile } from '../types/config.js';
import type { Usage } from '../types/usage.js';
import type { ClaudeAccountRef } from '../types/claude-accounts.js';
import { recordUsage } from './usage-record.js';
import { classifyProviderError } from '../types/errors.js';
import { isCompareSet } from './tree.js';
import { translateForNode } from './path-translate.js';
import { PROPOSE_COMMAND_TOOL } from './propose-command.js';
import { PLAN_MODE_NOTE, PLAN_TOOL, createPlanGate } from './thread-tools.js';
import { isHandoverRequest, unfinishedHandovers } from './handover.js';
import { AGENDA_TOOL, chatOriginOf } from './chat-agenda-tool.js';
import { mergeFolders, resolveFolders, resolveWorkspace, sameWorkspace } from './workspace.js';
import { withNotesFolder } from './notes-folder.js';
import { createReplySkills } from './reply-skills.js';
import { appendDelta, applySubagentEvent } from './parts.js';
import type { SubagentEvent } from './parts.js';
import { SubagentRunner } from './subagent.js';
import { attachmentBound, bindHistoryAttachments, chatAttachment, MAX_HISTORY_ATTACHMENT_BYTES } from './attachment-binding.js';
import { bindToolImages, keepToolImages, MAX_TOOL_IMAGE_BYTES, toolImageBound, type SaveToolImage } from './tool-images.js';
import { attachmentIdsIn, cutFilesNotice, degradedAttachmentsNotice, degradeImagesForVision, filesForModel, seededNotice, unreadFilesNotice } from './turn-attachments.js';
import { seedLongAttachments } from './attachment-artifacts.js';
import { branchOf } from './artifacts.js';
import { ClaudeAccountUnavailableError, InvalidAttachmentReferenceError, RegenerateError, WorkspaceUnresolvedError } from './turn-errors.js';
import { TurnPromptBuilder } from './turn-prompt.js';
import { cutAtContextLine } from './context-lines.js';
import { openHistoryView, retryOnOverflow, sessionHistory } from './turn-history.js';
import type { HistorySummaryPart } from './history-summary.js';
import type { GuidedTurn, ProjectFiles, TurnEvent, TurnInput, TurnResult, TurnRunnerOptions } from './turn-types.js';
import { toolsForEngine, usesCodexShell } from './engine-tools.js';
import { engineOfMessage, engineRefusal, engineTraits, usesClaudeLogin } from './engine-traits.js';
import { foreignToolsAsNotes, withOthersWorkedHere } from './engine-switch.js';

// `appendDelta` lives in parts.ts now (the web folds with it too); kept exported here for peer/forward.ts.
export { appendDelta } from './parts.js';
// The turn's types, errors and attached-file text live beside it; exported here too, where callers import them from.
export type { GuidedTurn, ProjectFiles, TurnEvent, TurnInput, TurnResult, TurnRunnerOptions } from './turn-types.js';
export { ClaudeAccountUnavailableError, InvalidAttachmentReferenceError, RegenerateError, type RegenerateErrorCode, workspaceUnresolvedMessage } from './turn-errors.js';
export { fencedFileText } from './turn-attachments.js';


const DEFAULT_CHECKPOINT_INTERVAL_MS = 500;

/** The same folder, as Windows compares paths (without case) and ignoring a trailing separator. An empty path is no folder. */
function sameFolder(a: string, b: string): boolean {
  if (a === '' || b === '') return false;
  const norm = (p: string): string => {
    const r = resolvePath(p).replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * Written for a variant cancelled before the engine ever reported usage --
 * see the comment at this file's only use site (the end of `runVariant`) for
 * why zero, rather than an estimate, is the honest answer here.
 */
const ZERO_USAGE: Usage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 };

/**
 * What to say under a reply whose engine finished it early, or null for one
 * that finished by itself. Without it such a reply is stored `complete` and
 * looks like a full answer. Three reasons are known:
 *
 *   - `tool-calls`: the AI SDK's reason when the LAST step was tool calls, which
 *     only happens when the engine's step cap stopped the loop before the model
 *     wrote its answer (sub-agents read it the same way, `subagentResult`).
 *     Claude Code's own `tool_use` is not this: it has no step cap of ours.
 *   - `length` / `max_tokens`: the model's output limit, as the AI SDK and as
 *     Claude Code spell it.
 *   - `content-filter` / `refusal`: the model declined, spelled the same two
 *     ways. This note is also marked `refused` (see `Part`).
 *
 * Kept as a `notice` part: it says what OtherBench did, shows under the reply,
 * and is never replayed to a model.
 */
export function stoppedEarlyNotice(finishReason: string): string | null {
  if (finishReason === 'tool-calls') return 'This reply stopped at its limit of tool steps before it finished. Send a message to carry on.';
  if (finishReason === 'length' || finishReason === 'max_tokens') return "This reply was cut off at the model's length limit. Send a message to carry on.";
  if (isRefusal(finishReason)) return 'The model declined to go on with this.';
  return null;
}

const isRefusal = (finishReason: string): boolean => finishReason === 'content-filter' || finishReason === 'refusal';

/**
 * Runs the lifecycle of one user turn: persists the user message, fans it
 * out to one assistant message per profile (a "compare turn" when there is
 * more than one), and streams each variant from the `ChatEngine`
 * independently -- one variant erroring, being cancelled, or running slow
 * never affects its siblings, because each is its own `AbortController` and
 * its own unawaited async task. `run()` itself only awaits the synchronous
 * bookkeeping (creating the rows); the actual streaming continues in the
 * background and is observed via `on()`.
 */
export class TurnRunner {
  private readonly now: () => number;
  private readonly generateId: () => string;
  private readonly checkpointIntervalMs: number;
  private readonly toolProvider?: ToolProvider;
  private readonly resolveProfile?: (id: string) => Promise<ResolvedProfile>;
  private readonly loadAttachment?: (id: string) => Promise<Buffer>;
  private readonly pathExists: (path: string) => boolean;
  private readonly canonicalPath: (path: string) => string;
  private readonly saveToolImage?: SaveToolImage;
  private readonly claudeAccountFor?: (chatId: string, profile: ResolvedProfile) => ClaudeAccountRef | undefined;
  private readonly settleSetup?: TurnRunnerOptions['settleSetup'];
  private readonly jobFolderFor?: (chatId: string) => string | null;
  private readonly jobAppContextFor?: (chatId: string) => boolean;
  private readonly guidedFor?: (chatId: string) => GuidedTurn | null;
  private readonly projectFiles?: TurnRunnerOptions['projectFiles'];
  private readonly notesPlaces?: TurnRunnerOptions['notesPlaces'];
  private readonly listeners = new Set<(e: TurnEvent) => void>();
  private readonly controllers = new Map<string, AbortController>();
  /** messageId -> the notice `cancel` was given, for the reply to end with (a scheduled run's time limit). */
  private readonly stopNotices = new Map<string, string>();
  /** Running variants' chat and unattended flag, kept and cleared with `controllers`. */
  private readonly running = new Map<string, { chatId: string; unattended: boolean }>();
  /** The same running variants by chat, in start order, so `runningIn` doesn't scan every chat's. */
  private readonly runningByChat = new Map<string, Set<string>>();
  private readonly takeNote?: (messageId: string, noteId: string) => UserNotePart | null;
  private readonly heldAttachment?: (attachmentId: string, chatId: string) => boolean;
  /** The system prompt's blocks and the user message's notes, with the memory blocks and notes it holds steady. */
  private readonly prompts: TurnPromptBuilder;

  constructor(
    private readonly store: Store,
    private readonly engine: ChatEngine,
    options: TurnRunnerOptions = {}
  ) {
    this.now = options.now ?? Date.now;
    this.generateId = options.generateId ?? randomUUID;
    this.checkpointIntervalMs = options.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
    this.toolProvider = options.toolProvider;
    this.takeNote = options.takeNote;
    this.heldAttachment = options.heldAttachment;
    this.resolveProfile = options.resolveProfile;
    this.loadAttachment = options.loadAttachment;
    this.pathExists = options.pathExists ?? existsSync;
    this.canonicalPath = options.canonicalPath ?? ((p) => p);
    this.saveToolImage = options.saveToolImage;
    this.claudeAccountFor = options.claudeAccountFor;
    this.settleSetup = options.settleSetup;
    this.jobFolderFor = options.jobFolderFor;
    this.jobAppContextFor = options.jobAppContextFor;
    this.guidedFor = options.guidedFor;
    this.projectFiles = options.projectFiles;
    this.notesPlaces = options.notesPlaces;
    this.prompts = new TurnPromptBuilder(store, this.now, this.canonicalPath);
    this.toolProvider?.onApprovalEvent((event) => {
      switch (event.type) {
        case 'request':
          this.emit({ messageId: event.request.messageId, type: 'approval-request', request: event.request });
          break;
        case 'resolved':
          this.emit({ messageId: event.messageId, type: 'approval-resolved', requestId: event.requestId, choice: event.choice });
          break;
        case 'ask':
          this.emit({ messageId: event.ask.messageId, type: 'ask-request', ask: event.ask });
          break;
        case 'ask-resolved':
          this.emit({ messageId: event.messageId, type: 'ask-resolved', askId: event.askId });
          break;
        case 'progress':
          this.emit({ messageId: event.messageId, type: 'tool-progress', callId: event.callId, progress: event.progress });
          break;
      }
    });
  }

  /**
   * The chat's job folder, or null when it isn't a job chat. A lookup
   * that fails counts as a job chat with no folder (''), which then refuses to
   * run: a job chat must never run as an ordinary one because a read failed.
   */
  /**
   * Whether this chat's turns are offered `set_chat_agenda`: the Settings switch is on, and the chat wasn't made by
   * another chat's agent (its first message isn't a `message_chats` delivery). A read that fails counts as no.
   */
  private agendaOffered(chatId: string): boolean {
    try {
      if (this.store.settings.get().chatAgenda !== true) return false;
      return chatOriginOf(this.store.messages.roots(chatId).slice(0, 1))?.kind !== 'sent';
    } catch (err) {
      console.error(`[TurnRunner] could not tell whether chat ${chatId} gets the agenda tool:`, err);
      return false;
    }
  }

  /** Whether a job chat's prompt gets its app's knowledge. A lookup that fails counts as no. */
  private jobAppContextOf(chatId: string): boolean {
    try {
      return this.jobAppContextFor?.(chatId) === true;
    } catch (err) {
      console.error(`[TurnRunner] could not tell whether job chat ${chatId} gets its app's knowledge:`, err);
      return false;
    }
  }

  /**
   * The chat's guided row and tools, null when it isn't a guided chat, or 'failed' when the lookup threw: a guided
   * chat must never run as an ordinary one because a read failed, so that refuses the turn.
   */
  private guidedOf(chatId: string): GuidedTurn | null | 'failed' {
    if (!this.guidedFor) return null;
    try {
      return this.guidedFor(chatId);
    } catch (err) {
      console.error(`[TurnRunner] could not tell whether chat ${chatId} is a guided chat:`, err);
      return 'failed';
    }
  }

  /**
   * A chat's folder. An app's incognito chat works in its app's: one that changed without the chat, on a paired machine
   * whose build doesn't know these chats or before the chat synced, is followed here, as nobody can set it by hand.
   */
  private workspaceOf(chat: Chat | null): Chat['workspace'] {
    const folder = chat && isAppIncognito(chat) && chat.appId ? (this.store.apps.get(chat.appId)?.workspace ?? null) : null;
    if (chat && folder !== null && (chat.workspace === null || !sameWorkspace(chat.workspace, folder))) return this.store.chats.update(chat.id, { workspace: folder }).workspace;
    return chat?.workspace ?? null;
  }

  /** What an app's incognito chat's turn needs (`EngineRequest.incognito`), once its folder is known to be its app's. Throws when it may not run. */
  private incognitoFolder(chat: Chat, workspaceRoot: string | null): { closedFolders: readonly string[] } {
    const app = chat.appId ? this.store.apps.get(chat.appId) : null;
    if (!app) throw new Error("This incognito chat's app has gone, so it has no folder to work in.");
    if (workspaceRoot === null || app.workspace === null) throw new Error("This incognito chat's app has no folder, so it can't run.");
    try {
      if (this.notesPlaces) return { closedFolders: this.notesPlaces({ workspaceRoot }) };
    } catch (err) {
      console.error('[core] could not tell where the notes of a folder are kept:', err);
    }
    throw new Error("OtherBench couldn't tell where this folder's notes are kept, so it won't run an incognito chat here.");
  }

  /** The project's own rules and the skills for this turn, or null when there are none. A load that fails never stops the turn: it goes on without them, and says so. */
  private async projectFilesOf(chat: Chat, profile: ResolvedProfile, workspaceRoot: string | null): Promise<ProjectFiles | null> {
    if (!this.projectFiles) return null;
    try {
      return await this.projectFiles({ chat, profile, workspaceRoot });
    } catch (err) {
      console.error(`[TurnRunner] could not read the project rules for chat ${chat.id}:`, err);
      if (workspaceRoot === null) return null;
      return { prompt: '', notice: "The project rules couldn't be read, so this reply was written without them." };
    }
  }

  private jobFolderOf(chatId: string): string | null {
    if (!this.jobFolderFor) return null;
    try {
      return this.jobFolderFor(chatId);
    } catch (err) {
      console.error(`[TurnRunner] could not tell whether chat ${chatId} is a job:`, err);
      return '';
    }
  }

  /** Subscribes to every `TurnEvent` this runner emits, across every turn/chat it drives. Returns an unsubscribe function. */
  on(cb: (e: TurnEvent) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /**
   * Each listener is invoked in its own try/catch: `emit()` is called from
   * inside `runVariant`'s own try block (see `run()`'s call site below), so
   * an uncaught throw from any one subscriber -- plausibly `controller.enqueue()`
   * in the SSE transport when a client disconnect races its unsubscribe --
   * would otherwise propagate out of `emit()`, be caught by `runVariant`'s
   * `catch`, and mis-persist that variant as a provider error via
   * `classifyProviderError`. A broadcast fault must never corrupt the
   * variant's own state, nor stop the remaining listeners from seeing the
   * event.
   */
  private emit(event: TurnEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(event);
      } catch (err) {
        console.error(`[TurnRunner] listener threw while handling '${event.type}' for message ${event.messageId}:`, err);
      }
    }
  }

  async run(input: TurnInput): Promise<TurnResult> {
    // Validated BEFORE the user message is created, so a bad reference
    // rejects the whole turn rather than leaving a half-created row behind
    // -- see InvalidAttachmentReferenceError's doc.
    const referencedAttachments = attachmentIdsIn(input.userParts).map((id) => {
      const attachment = this.store.attachments.get(id);
      if (!attachment || attachment.chatId !== input.chatId) {
        throw new InvalidAttachmentReferenceError(id, input.chatId);
      }
      return attachment;
    });

    const userMessage = this.store.messages.create({
      id: this.generateId(),
      chatId: input.chatId,
      parentId: input.parentId,
      role: 'user',
      parts: input.userParts,
      status: 'complete',
      error: null,
      producedBy: null,
    });

    // Binds each referenced attachment to the message that just carried it
    // -- the "sent" mark DELETE /api/attachments/:id checks (routes/
    // attachments.ts decision #1). An attachment already bound to an
    // EARLIER message (e.g. editing an earlier user message creates a
    // sibling that reuses the same upload) keeps that first binding rather
    // than being rebound here -- it only needs to stay non-null, not point
    // at the most recent message.
    for (const attachment of referencedAttachments) {
      if (attachment.messageId === null) {
        this.store.attachments.update(attachment.id, { messageId: userMessage.id });
      }
    }

    // Before any variant starts, so they all find the same artifact.
    await this.seedLongFiles(input, userMessage.id);

    const variants: { message: CanonMessage; profile: ResolvedProfile }[] = [];
    for (const profile of input.profiles) {
      const assistantMessage = this.store.messages.create({
        id: this.generateId(),
        chatId: input.chatId,
        parentId: userMessage.id,
        role: 'assistant',
        parts: [],
        status: 'streaming',
        error: null,
        producedBy: {
          profileId: profile.id,
          profileName: profile.name,
          connectionId: profile.connectionId,
          modelId: profile.modelId,
        },
      });
      variants.push({ message: assistantMessage, profile });
    }

    // Fire-and-forget: `run()` returns as soon as the rows exist. Each
    // variant is its own independent async task from here on, so a
    // rejection or slow stream in one cannot block or fail the others --
    // `runVariant` itself never throws (it catches internally), but the
    // `.catch` here is a last-resort backstop against a bug in that catch
    // logic turning into an unhandled rejection.
    for (const { message, profile } of variants) {
      void this.runVariant(input.chatId, userMessage.id, message.id, profile, input.unattended === true, { unattendedAuto: input.unattendedAuto === true }).catch((err: unknown) => {
        console.error(`[TurnRunner] variant ${message.id} failed outside its own error handling:`, err);
      });
    }

    return {
      userMessageId: userMessage.id,
      assistantMessageIds: variants.map((v) => v.message.id),
    };
  }

  /**
   * Aborts one variant's stream. A no-op if `messageId` isn't currently
   * running (already finished, or unknown). `notice`, when given, says why in
   * the reply: a notice part added as it ends stopped (the schedule service's
   * time limit). Only the first stop's notice counts; a reply already
   * stopping keeps none.
   */
  cancel(messageId: string, notice?: string): void {
    const controller = this.controllers.get(messageId);
    if (!controller) return;
    if (notice !== undefined && !controller.signal.aborted) this.stopNotices.set(messageId, notice);
    controller.abort();
  }

  /**
   * Copies the new message's long text files into artifacts
   * (attachment-artifacts.ts) when a model here could use them: an attended
   * turn in a chat that isn't locked (a job's or a guided chat's tools are
   * its own), with a profile that may be offered the artifact tool. A
   * schedule makes a fresh attachment row for every run, so an unattended
   * run would add a copy each time. It never fails the turn: without the
   * artifact the model gets the cut text, as it always did.
   */
  private async seedLongFiles(input: TurnInput, userMessageId: string): Promise<void> {
    const load = this.loadAttachment;
    if (!load || !this.toolProvider || input.unattended === true) return;
    if (!input.userParts.some((p) => p.type === 'file')) return;
    if (!input.profiles.some((p) => p.toolPolicy.artifacts !== false && p.model?.supportsTools !== false)) return;
    try {
      if (this.store.chats.get(input.chatId)?.locked) return;
      await seedLongAttachments(this.store, { chatId: input.chatId, userMessageId, parts: input.userParts, load, now: this.now, generateId: this.generateId });
    } catch (err) {
      console.error('[TurnRunner] copying long attached files into artifacts failed; the model gets their cut text:', err);
    }
  }

  /** The chat and unattended flag of a reply running now, or null when it isn't running here. */
  runningInfo(messageId: string): { chatId: string; unattended: boolean } | null {
    return this.running.get(messageId) ?? null;
  }

  /** The ids of the replies running here now in `chatId`, whether or not the chat still has a row. */
  runningIn(chatId: string): string[] {
    return [...(this.runningByChat.get(chatId) ?? [])];
  }

  /**
   * Re-runs one existing assistant message IN PLACE (same id, same
   * `parentId`) -- task 27's per-tab Retry on a failed compare variant.
   * Unlike `run()`, this never creates a new user message: the whole point
   * is that a retried variant stays the same sibling in its compare set,
   * not a duplicate turn hanging off a fresh (identical-text) user message.
   *
   * Resets the row's `parts`/`status`/`error` and emits a `status:
   * 'streaming'` event *synchronously*, before this function's first
   * `await` -- a caller (the turns route) that needs to reset a
   * `StreamRegistry` buffer for this message id can do so and then call
   * this, confident the reset lands before any new event does (same
   * ordering guarantee `registerTurn` relies on in `run()`, see
   * routes/turns.ts).
   *
   * Rejects if `messageId` is unknown, has no `parentId` to rebuild history
   * from (a retried message is always a reply, never a root), or is not
   * currently `'error'`. `'error'` is the only retryable status:
   *
   *   - `'streaming'` is already in flight -- retrying it makes no sense
   *     (cancel it first).
   *   - `'complete'` already holds a real answer with a real usage row; the
   *     defect this guard closes is exactly a retry silently discarding that
   *     content and writing a *second* usage row for the same logical
   *     variant, double-counting spend.
   *   - `'cancelled'` is deliberately excluded too, even though a user
   *     re-running a stream they themselves cancelled is a reasonable thing
   *     to want: a cancellation always writes a zeroed usage row (see
   *     `ZERO_USAGE` below) so the cancellation itself is never invisible to
   *     `usage.list()`. That row is keyed by this same `messageId`, and the
   *     usage rollup (`usage-rollup.ts`) attributes a usage row's bucket
   *     (measured vs. cancelled) from the *current* status of the message it
   *     points to, not from anything stored on the row itself. If retry
   *     reused this id and the message went on to complete, that old zeroed
   *     row would silently flip from "cancelled" into "measured" and inflate
   *     `completeCount` for a call that never happened -- not a cost error
   *     (the row is zero), but a phantom call. `'error'` doesn't have this
   *     problem: the ordinary error path (no `finish` ever raced the error)
   *     writes no usage row at all, so there is nothing stale left to
   *     misattribute. Re-running a cancelled turn is still possible -- it
   *     just goes through `run()` as a new turn, same as any other resend.
   */
  async retry(chatId: string, messageId: string, profile: ResolvedProfile): Promise<void> {
    const message = this.store.messages.get(messageId);
    if (!message) throw new Error(`retry: unknown message "${messageId}"`);
    if (!message.parentId) throw new Error(`retry: message "${messageId}" has no parent to rebuild history from`);
    if (message.status !== 'error') {
      throw new Error(`retry: message "${messageId}" is ${message.status}, not error -- only an errored message can be retried`);
    }

    // The images the failed run stored for this reply are tied to nothing once
    // its parts are cleared: they go with them, so a retry starts the reply's
    // image budget from zero without the old ones piling up behind it. (Blobs
    // nothing references any more are collected by the server's sweep.)
    for (const stranded of this.store.attachments.list(chatId)) {
      if (stranded.messageId === messageId) this.store.attachments.delete(stranded.id);
    }
    // The retry reuses this row, maybe under a new session: any session holding the old reply no longer matches it.
    this.store.engineSessions.markUnsafeHolding(messageId);
    this.store.messages.updateParts(messageId, []);
    this.store.messages.updateStatus(messageId, 'streaming'); // omitting `error` clears it -- see MessageRepo.updateStatus's doc.
    this.emit({ messageId, type: 'status', status: 'streaming' });

    await this.runVariant(chatId, message.parentId, messageId, profile);
  }

  /**
   * Adds one more assistant reply under the user message that `messageId`
   * answers, using `profile` -- the third use of the sibling mechanism next
   * to compare turns and edits. Never creates a user message: the new reply
   * is a sibling of `messageId`, which stays in the tree untouched. Any
   * reply that isn't mid-stream can be the seed (complete, errored or
   * cancelled); the profile defaults are the caller's business.
   *
   * Everything after the row is created is `runVariant`, so streaming,
   * checkpoints, usage, approvals and per-variant isolation are shared with
   * `run()`. Like `run()` it returns once the row exists and streams in the
   * background; it does not move `head_message_id`.
   */
  async regenerate(input: {
    chatId: string;
    messageId: string;
    profile: ResolvedProfile;
  }): Promise<{ userMessageId: string; assistantMessageId: string }> {
    const target = this.store.messages.get(input.messageId);
    if (!target) throw new RegenerateError('not_found', `Message "${input.messageId}" not found.`);
    if (target.chatId !== input.chatId) {
      throw new RegenerateError('wrong_chat', `Message "${input.messageId}" does not belong to chat "${input.chatId}".`);
    }
    if (target.role !== 'assistant') {
      throw new RegenerateError('not_assistant', `Message "${input.messageId}" is not an assistant reply.`);
    }
    if (target.status === 'streaming') {
      throw new RegenerateError('streaming', `Message "${input.messageId}" is still streaming; stop it first.`);
    }
    const parent = target.parentId ? this.store.messages.get(target.parentId) : null;
    if (!parent || parent.role !== 'user') {
      throw new RegenerateError('no_parent', `Message "${input.messageId}" has no user message to regenerate from.`);
    }

    // A compare turn's variant is picked by the user ("Keep"), never replaced
    // by regenerating: that would add a reply to the tabs and move the head.
    if (isCompareSet(this.store.messages.children(parent.id))) {
      throw new RegenerateError('compare', `Message "${input.messageId}" is a variant of a compare turn; keep one instead of regenerating.`);
    }

    const profile = input.profile;
    const assistantMessage = this.store.messages.create({
      id: this.generateId(),
      chatId: input.chatId,
      parentId: parent.id,
      role: 'assistant',
      parts: [],
      status: 'streaming',
      error: null,
      producedBy: {
        profileId: profile.id,
        profileName: profile.name,
        connectionId: profile.connectionId,
        modelId: profile.modelId,
        regenerated: true,
      },
    });

    void this.runVariant(input.chatId, parent.id, assistantMessage.id, profile).catch((err: unknown) => {
      console.error(`[TurnRunner] variant ${assistantMessage.id} failed outside its own error handling:`, err);
    });

    return { userMessageId: parent.id, assistantMessageId: assistantMessage.id };
  }

  /**
   * A reply nobody sent a message for: the engine's agent carried on by
   * itself (Claude Code after a background helper reported back, spec
   * 2026-10-17-claude-background-helpers-design). It follows `parentId` (the
   * reply it continues), starts with `notice`, and runs like any reply, but
   * from `stream` (the engine's own turn) rather than a new engine call. It
   * gets a fresh, closed plan gate when the chat is in plan mode, so it can't
   * change anything before a plan is approved.
   */
  async runSelfStarted(input: {
    chatId: string;
    parentId: string;
    profile: ResolvedProfile;
    notice: string;
    unattended: boolean;
    /** Carried over with `unattended`: the schedule that started the run allows auto mode. */
    unattendedAuto?: boolean;
    stream: (req: EngineRequest) => AsyncIterable<EngineEvent>;
    /** Called once the reply has ended, however it ended (also when it ended before `stream` was called). */
    onEnd?: () => void;
  }): Promise<{ assistantMessageId: string }> {
    const { profile } = input;
    const message = this.store.messages.create({
      id: this.generateId(),
      chatId: input.chatId,
      parentId: input.parentId,
      role: 'assistant',
      parts: [],
      status: 'streaming',
      error: null,
      producedBy: { profileId: profile.id, profileName: profile.name, connectionId: profile.connectionId, modelId: profile.modelId },
    });
    void this.runVariant(input.chatId, input.parentId, message.id, profile, input.unattended, { stream: input.stream, notice: input.notice, unattendedAuto: input.unattendedAuto === true })
      .catch((err: unknown) => {
        console.error(`[TurnRunner] self-started reply ${message.id} failed outside its own error handling:`, err);
      })
      .finally(() => input.onEnd?.());
    return { assistantMessageId: message.id };
  }

  /**
   * A user turn the engine runs itself: the notes the user sent mid-reply,
   * which Claude Code carries on with after the reply ended. Makes the user
   * message (`userParts`) under `parentId` and a reply under it, then runs the
   * reply from `stream` like `runSelfStarted`; attended, with no notice.
   */
  async runFollowOn(input: {
    chatId: string;
    parentId: string;
    userParts: Part[];
    profile: ResolvedProfile;
    stream: (req: EngineRequest) => AsyncIterable<EngineEvent>;
    /** Called once the reply has ended, however it ended. */
    onEnd?: () => void;
  }): Promise<{ userMessageId: string; assistantMessageId: string }> {
    const { profile } = input;
    const userMessage = this.store.messages.create({
      id: this.generateId(),
      chatId: input.chatId,
      parentId: input.parentId,
      role: 'user',
      parts: input.userParts,
      status: 'complete',
      error: null,
      producedBy: null,
    });
    // Its attachments are bound to it as run() binds a turn's (the notes' attachments were held unsent until now).
    for (const id of attachmentIdsIn(input.userParts)) {
      const attachment = this.store.attachments.get(id);
      if (attachment?.chatId === input.chatId && attachment.messageId === null) this.store.attachments.update(id, { messageId: userMessage.id });
    }
    const message = this.store.messages.create({
      id: this.generateId(),
      chatId: input.chatId,
      parentId: userMessage.id,
      role: 'assistant',
      parts: [],
      status: 'streaming',
      error: null,
      producedBy: { profileId: profile.id, profileName: profile.name, connectionId: profile.connectionId, modelId: profile.modelId },
    });
    void this.runVariant(input.chatId, userMessage.id, message.id, profile, false, { stream: input.stream })
      .catch((err: unknown) => {
        console.error(`[TurnRunner] follow-on reply ${message.id} failed outside its own error handling:`, err);
      })
      .finally(() => input.onEnd?.());
    return { userMessageId: userMessage.id, assistantMessageId: message.id };
  }

  private async runVariant(
    chatId: string,
    userMessageId: string,
    messageId: string,
    givenProfile: ResolvedProfile,
    unattended = false,
    variant: { stream?: (req: EngineRequest) => AsyncIterable<EngineEvent>; notice?: string; unattendedAuto?: boolean } = {}
  ): Promise<void> {
    // A job chat (docs/features/jobs.md) runs as the job profile, whatever profile the turn was sent with.
    const jobFolder = this.jobFolderOf(chatId);
    // A guided chat (docs/features/guided-chats.md) runs as the guided profile, whatever profile the turn was sent with.
    const guidedLookup = this.guidedOf(chatId);
    const guided = guidedLookup === 'failed' ? null : guidedLookup;
    // An incognito chat (docs/features/incognito-chat.md) can't reach other chats: no recall, and no chat-to-chat tool,
    // which lists other chats by name. Switched off on the profile, so Claude Code's own server and the relay drop them
    // too. Its lock is written once when the chat is made and never changes, so reading it here is as good as later.
    const incognito = isIncognito(this.store.chats.get(chatId));
    const roleProfile = guided !== null ? guidedProfile(givenProfile, guided.chat) : jobFolder !== null ? jobProfile(givenProfile) : givenProfile;
    const profile = incognito ? { ...roleProfile, toolPolicy: { ...roleProfile.toolPolicy, recall: false, chatMessages: false } } : roleProfile;
    const controller = new AbortController();
    this.controllers.set(messageId, controller);
    this.running.set(messageId, { chatId, unattended });
    const inChat = this.runningByChat.get(chatId) ?? new Set<string>();
    this.runningByChat.set(chatId, inChat.add(messageId));
    const startedAt = this.now();

    let parts: Part[] = [];
    const imageBudget = { kept: 0 };
    let lastCheckpointAt = this.now();
    let status: MessageStatus = 'complete';
    let error: SerializedError | null = null;
    let usage: Usage | null = null;
    // Whether the signal was aborted by someone else (cancel()) BEFORE the
    // teardown abort below -- that one must not turn a clean finish into a
    // cancellation.
    let cancelled = false;
    // Why it was stopped, when whoever stopped it said (`cancel`'s notice).
    let stopNotice: string | null = null;
    // This reply's sub-agent runner, when it offers the subagent tool.
    let subagents: SubagentRunner | null = null;

    const checkpoint = (force: boolean): void => {
      const nowTs = this.now();
      if (force || nowTs - lastCheckpointAt >= this.checkpointIntervalMs) {
        this.store.messages.updateParts(messageId, parts);
        lastCheckpointAt = nowTs;
      }
    };

    try {
      // Read fresh per variant: a workspace, Auto or project-memory change
      // made between turns applies from the very next turn (and to a retry),
      // never mid-turn.
      const stored = this.store.chats.get(chatId);
      // A guided chat's app is only where it is listed, so its turn never sees one: nothing below can lend it the app's
      // notes, or its linked project's instructions, memory or folders.
      const chat = stored !== null && guidedLookup !== null ? { ...stored, appId: null, projectId: null } : stored;
      // Resolved on this machine at turn time, never read raw: a folder from
      // another machine, or a location with no path here, must not reach the
      // tools as if it were local (v2 spec §6).
      const selfNodeId = this.store.nodes.self().id;
      const locationPaths = this.store.locations.allPaths();
      const workspace = resolveWorkspace(this.workspaceOf(chat), selfNodeId, locationPaths, this.pathExists);
      if (workspace.status === 'unresolved') {
        // Yield first so the turns route has registered this reply's stream
        // and the failure reaches live subscribers (see the notice comment below).
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw new WorkspaceUnresolvedError(workspace);
      }
      const workspaceRoot = workspace.status === 'ok' ? workspace.root : null;
      // A job chat works in its job folder and nowhere else: a folder changed by any route, or by a paired machine's sync, stops it.
      if (jobFolder !== null && (workspaceRoot === null || !sameFolder(workspaceRoot, jobFolder))) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw new Error("This job chat's folder isn't its job folder, so it can't run.");
      }
      const job = jobFolder !== null;
      // A locked chat (core chat-lock.ts) runs only on the machine holding its local row: a paired machine sees the
      // chat and its lock, never the row, so there it is refused rather than run as an ordinary chat.
      const lockProblem = lockedTurnProblem(chatLockOf(chat?.locked), { jobFolder, guidedAddonId: guided?.chat.addonId ?? null });
      if (lockProblem !== null) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw new Error(lockProblem);
      }
      // A guided chat has no folder, is never a job, and stops for good once its add-on ended it.
      if (guidedLookup !== null) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (guided === null) throw new Error("OtherBench couldn't tell whether this is a guided chat, so it won't run it.");
        if (job) throw new Error("This chat is marked both as a job and as a guided chat, so it can't run.");
        if (guided.chat.endedReason !== null) throw new Error(guidedEndedReason(guided.chat.endedReason));
        if (workspaceRoot !== null) throw new Error("A guided chat has no folder, and this one was given one, so it can't run.");
      }
      const isGuided = guided !== null;
      // An app's incognito chat works in its app's folder and nowhere else, with the places notes on it are kept closed.
      let incognitoIn: { closedFolders: readonly string[] } | null = null;
      if (isAppIncognito(chat)) {
        try {
          incognitoIn = this.incognitoFolder(chat!, workspaceRoot);
        } catch (err) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          throw err;
        }
      }
      // Any other never has a folder: Claude Code would load the folder's CLAUDE.md and its own memory there.
      if ((incognito || isIncognito(chat)) && incognitoIn === null && workspaceRoot !== null) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw new Error("An incognito chat has no folder, and this one was given one, so it can't run.");
      }
      // Which Claude login this turn runs on, resolved fresh per variant (a
      // chat moved off a limited main stays moved). Endpoint backends have none.
      // A self-started or follow-on reply streams from a process already running,
      // on that process's own account: it is never asked, so it can't pin the chat.
      let claudeAccount: ClaudeAccountRef | undefined;
      if (usesClaudeLogin(profile.connection) && !variant.stream && this.claudeAccountFor) {
        try {
          claudeAccount = this.claudeAccountFor(chatId, profile);
        } catch (err) {
          // Yield first, as for an unresolved folder, so the failure reaches live subscribers.
          if (err instanceof ClaudeAccountUnavailableError) await new Promise((resolve) => setTimeout(resolve, 0));
          throw err;
        }
      }
      // Extra folders: a parent project's, the project's and the chat's, each
      // resolved here; one not on this machine is left out, and none apply
      // without a workspace (spec 2026-10-07-extra-folders).
      const projectFolders = this.prompts.projectChain(chat).map((p) => p.folders);
      // A job chat has none: its folder is the job's.
      const ownFolders = workspaceRoot === null || job ? [] : resolveFolders(mergeFolders(...projectFolders, chat?.folders), selfNodeId, locationPaths, this.pathExists, workspaceRoot);
      // Claude Code reads the folder's rules and notes itself, and has its own skills. A job gets its repository's own rules
      // from the job service, never the user's, and no skills; a guided or incognito chat gets none of it.
      const wantsRules = chat !== null && !job && !isGuided && !incognito && !engineTraits(profile.connection).readsProjectFiles;
      const projectFiles = wantsRules ? await this.projectFilesOf(chat, profile, workspaceRoot) : null;
      const { folders, notesRoot } = withNotesFolder(workspaceRoot, ownFolders, projectFiles?.notesRoot);
      // Nor Auto: Claude Code's classifier is no boundary for a job's untrusted instructions.
      // Nor in a guided chat, whose tools need no card anyway.
      const autoMode = job || isGuided ? false : (chat?.autoMode ?? false);
      const effort = chat?.effort ?? null;
      // A handover summary (spec 2026-11-06-fresh-chat-handover-design) uses no tools, so it never plans.
      const userMessage = this.store.messages.get(userMessageId);
      const handover = userMessage !== null && isHandoverRequest(userMessage);
      // A handover would start an ordinary chat from this one's history (the handover service refuses it first).
      if (handover && isGuided) throw new Error("A guided chat can't be handed over.");
      if (handover && incognito) throw new Error("An incognito chat can't be handed over.");
      // A self-started reply is held to the chat's plan mode like any other (a fresh, closed gate):
      // nothing changes before a plan is approved, however the turn began.
      const planMode = chat?.planMode === true && !handover && !job && !isGuided;
      // What this engine can't do yet is refused in words, never run without it.
      const { engine: reader, keepsSessions } = engineTraits(profile.connection);
      const refused =
        (job ? engineRefusal(profile.connection, 'jobs') : null) ??
        (isGuided ? engineRefusal(profile.connection, 'guided chats') : null);
      if (refused !== null) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        throw new Error(refused);
      }
      // Listed fresh per variant (not cached on the runner) so each variant's
      // request reflects THIS profile's own toolPolicy, and so a grant
      // revoked or an MCP server re-enabled between turns is picked up on
      // the very next call rather than requiring a restart -- ToolProvider
      // implementations are expected to keep their own MCP-connection state
      // long-lived internally; this call is just "what does this policy
      // currently allow", not "go reconnect everything".
      // A guided chat's tools are its add-on's own, from its row, and nothing else: the profile's are never listed.
      const listed = guided !== null ? (this.toolProvider ? this.toolProvider.gateGuidedTools(guided.tools, profile.toolPolicy) : []) : this.toolProvider ? await this.toolProvider.listTools(profile.toolPolicy) : [];
      // Artifacts, recall, the thread tools and sub-agents are offered by
      // the profile's switches (or on by default), so a model that can't use
      // tools (as its model row says) isn't sent a tool it would refuse the
      // whole request over.
      const usable =
        profile.model?.supportsTools === false
          ? listed.filter((t) => t.source !== 'artifact' && t.source !== 'recall' && t.source !== 'thread' && t.source !== 'subagent' && t.source !== 'chats' && t.source !== 'note' && t.source !== 'skill' && t.source !== 'addon')
          : listed;
      // And in case a tool provider lists them anyway (the profile above has both off).
      const offered = incognito ? usable.filter((t) => t.source !== 'recall' && t.source !== 'chats') : usable;
      // propose_plan only while the chat's Plan mode is on (spec 2026-10-12-thread-cards-design §4).
      // set_chat_agenda (spec 2026-12-07-chat-agenda-design) only while Settings has it on, and never in a job, guided
      // or handover summary turn, or in a chat another chat's agent made (that chat's agenda is its sender's).
      const agenda = !job && !isGuided && !handover && this.agendaOffered(chatId);
      // The list of skills and load_skill go together: neither without the other.
      const offeredSkills = offered.some((t) => t.source === 'skill') ? projectFiles?.skills : undefined;
      const skillsBlock = offeredSkills?.prompt ?? '';
      // save_note only where there is a notes folder it may write. propose_command never where what is said is not to
      // outlive the chat (incognito), nor in a job. A handover's summary keeps it: Claude Code's tools are part of what a
      // live process is known by, so without it a big chat would start another and lose its prompt cache; its gate
      // refuses every call there anyway.
      // What the engine isn't given goes last, before anything is made from the list: the prompt, the skills and the request name the same tools.
      const given = offered.filter((t) => !(t.source === 'note' && notesRoot === undefined) && !(t.source === 'skill' && skillsBlock === '') && !(t.source === 'thread' && ((t.name === PLAN_TOOL && !planMode) || (t.name === AGENDA_TOOL && !agenda) || (t.name === PROPOSE_COMMAND_TOOL && (job || incognito)))));
      const tools = toolsForEngine(profile.connection, given, profile.toolPolicy, workspaceRoot);
      // One gate per reply: compare variants, retries and the next message each start closed.
      const plan = planMode && tools.some((t) => t.source === 'thread' && t.name === PLAN_TOOL) ? createPlanGate() : undefined;
      const skills = offeredSkills && skillsBlock !== '' ? createReplySkills({ names: offeredSkills.names, projectNames: offeredSkills.projectNames, off: profile.skillsOff ?? [], tools, workspaceRoot, folders, codexShell: usesCodexShell(profile.connection, profile.toolPolicy, workspaceRoot) }) : undefined;
      const canRecall = tools.some((t) => t.source === 'recall');
      const prompts = this.prompts;
      // A job chat can sit in an app (so the Code tab lists it there), but its prompt gets none of the app's notes or
      // its linked project's instructions and memory: they are the user's own, and a job's brief is untrusted. Only a
      // job chat made with its app's knowledge gets them (the job profile still keeps global memory out).
      const promptChat = job && !this.jobAppContextOf(chatId) ? null : chat;
      // A guided chat's prompt is the guided one alone (core guided.ts): nothing of the user's own (no global memory or
      // About you, no app notes, project instructions or memory), only the note naming its tools an API model gets.
      const promptProfile = isGuided
        ? prompts.withTools(profile, tools)
        : prompts.withRecall(
        prompts.withArtifacts(prompts.withTools(prompts.withSandbox(prompts.withFolders(prompts.withProjectRules(prompts.withAppNotes(prompts.withProjectMemory(prompts.withProjectInstructions(prompts.withIncognitoNote(prompts.withGlobalMemory(profile, promptChat, canRecall), chat), promptChat), promptChat), promptChat), [projectFiles?.prompt ?? '', skillsBlock].filter((block) => block !== '').join('\n\n')), folders), workspaceRoot, folders), tools), tools),
        canRecall
      );
      // A model API is sent the real history, so it is told when another engine worked here, and that engine's
      // calls to tools it isn't offered go as text. An engine that keeps sessions gets the history block instead.
      const engineOf = (m: CanonMessage) => engineOfMessage(m, (id) => this.store.connections.get(id)?.kind ?? null);
      // Read once for all that is made from it: in a long chat each read holds the server up for over 100 ms.
      const branch = cutAtContextLine(this.store.messages.pathToRoot(userMessageId));
      // A turn the engine started by itself tells its session nothing.
      const told = keepsSessions && !variant.stream ? sessionHistory(this.store, userMessageId, branch) : {};
      const requestProfile = keepsSessions ? promptProfile : withOthersWorkedHere(promptProfile, branch, reader, engineOf);
      // Other machines' folder paths in tool calls and results, as they are
      // on this machine (spec §6); the stored messages are untouched.
      const local = translateForNode(prompts.buildRequestMessages(branch, requestProfile), selfNodeId, locationPaths);
      const translated = prompts.withNotes(
        keepsSessions ? local : foreignToolsAsNotes(local, new Set(tools.map((t) => t.name)), reader, engineOf),
        [...prompts.artifactsListNotes(tools, chatId, userMessageId), ...(plan !== undefined ? [PLAN_MODE_NOTE] : [])],
        userMessageId,
        profile
      );
      // The attachments the history names are checked LAST, after every rewrite
      // above (so nothing can change a reference once it has passed): an
      // image or file of the user's must be in this chat, and an image a tool
      // result refers to must be stored for this chat and the message that holds
      // it. Anything else is a note, and the turn goes on.
      const history = bindToolImages(
        bindHistoryAttachments(translated, (id) => this.attachmentInChat(id, chatId)),
        chatId,
        (id) => this.store.attachments.get(id)
      );
      // The only way an engine gets a stored tool image's bytes back: for this
      // chat, a message on this thread, and the row stored for exactly that
      // pair. Anything else (an id from tool output, another chat's history)
      // gets nothing, and no blob is read.
      const threadIds = new Set(history.map((m) => m.id));
      const loadStored = this.loadAttachment;
      const toolImageRow = (ref: { chatId: string; messageId: string; attachmentId: string }): { size: number } | null => {
        if (ref.chatId !== chatId || !threadIds.has(ref.messageId)) return null;
        const row = this.store.attachments.get(ref.attachmentId);
        return row && toolImageBound(row, chatId, ref.messageId) ? { size: row.size } : null;
      };
      const loadToolImage: ToolImageLoader | undefined = loadStored
        ? async (ref) => {
            if (toolImageRow(ref) === null) return null;
            const bytes = await loadStored(ref.attachmentId);
            return bytes.length > MAX_TOOL_IMAGE_BYTES ? null : bytes;
          }
        : undefined;
      const toolImageSize: ToolImageSizer | undefined = loadStored ? (ref) => toolImageRow(ref)?.size ?? null : undefined;
      const attachmentSize = loadStored ? (id: string): number | null => (this.attachmentLoadable(id, chatId) ? (this.store.attachments.get(id)?.size ?? null) : null) : undefined;

      // Capability fallback (task 21): degrade every `image` part in THIS
      // variant's own copy of history when its profile's model doesn't
      // declare vision support -- never mutates the messages another
      // variant's request (or the persisted conversation) sees, since
      // `buildRequestMessages` already returns a fresh array/clone per call.
      // Conservative default matches AiSdkChatEngine's own
      // (`model?.supportsVision ?? false`): an unknown model is assumed NOT
      // to accept images, since sending bytes it silently drops would be
      // worse than a placeholder it can at least read as text.
      const vision = profile.model?.supportsVision ?? false;
      const { messages: visionMessages, degraded } = degradeImagesForVision(this.store, history, vision);
      // Attached files (spec 2026-10-12-office-files §2): text for every
      // engine, except a PDF for one that takes PDFs.
      // A long file OtherBench copied into an artifact is sent as its first lines and where the rest is, to a variant that has the artifact tool.
      const { messages: requestMessages, unread, seeded, cut } = filesForModel(
        this.store,
        visionMessages,
        // Only the AI SDK engine sends a PDF as a document.
        engineTraits(profile.connection).engine === 'api',
        tools.some((t) => t.source === 'artifact') ? { chatId, onBranch: branchOf(this.store, userMessageId) } : undefined
      );
      // Said once, on the reply to the message that carried the file.
      const seededNow = seeded.filter((f) => f.messageId === userMessageId);
      const cutNow = cut.filter((f) => f.messageId === userMessageId);
      const unreadNow = unread.filter((f) => f.messageId === userMessageId);
      // The rules go with every turn, so what was left out of them is said once on a branch, and again when it changes.
      const rulesNotice = [projectFiles?.notice, offeredSkills?.notice].filter((notice) => notice).join(' ') || null;
      const rulesNoticeNow = rulesNotice !== null && !branch.some((m) => m.parts.some((p) => p.type === 'notice' && p.text.includes(rulesNotice)));
      // The LIVE emit of this notice is deliberately deferred to inside the
      // loop below (its first iteration), NOT fired here -- see the comment
      // at that call site for why emitting it this early loses a real race
      // against `routes/turns.ts`'s `registerTurn()`. The persisted copy
      // (`parts`/`checkpoint`) has no such race -- a direct store write, not
      // a broadcast -- so that part happens right away regardless.
      let pendingNoticeText: string | null = null;
      // A summary made for this request, to send live with the notice (same race, same fix).
      let pendingSummary: HistorySummaryPart | null = null;
      const notices = [
        ...(variant.notice ? [variant.notice] : []),
        ...(degraded.length > 0 ? [degradedAttachmentsNotice(degraded, profile.modelId)] : []),
        ...(unreadNow.length > 0 ? [unreadFilesNotice(unreadNow, profile.modelId)] : []),
        ...(seededNow.length > 0 ? [seededNotice(seededNow, profile.modelId)] : []),
        ...(cutNow.length > 0 ? [cutFilesNotice(cutNow, profile.modelId)] : []),
        ...(rulesNoticeNow ? [rulesNotice] : []),
      ];
      if (notices.length > 0) {
        // One notice holds both sentences when both apply.
        pendingNoticeText = notices.join(' ');
        parts = [{ type: 'notice', text: pendingNoticeText }];
        // Forced (not throttled): the disclosure must be visible even if the
        // stream that follows errors out before its first checkpoint-worthy
        // event -- see this method's `checkpoint` doc.
        checkpoint(true);
      }

      if (this.toolProvider && tools.some((t) => t.source === 'subagent')) {
        subagents = new SubagentRunner({
          store: this.store,
          engine: this.engine,
          toolProvider: this.toolProvider,
          ...(this.resolveProfile ? { resolveProfile: this.resolveProfile } : {}),
          canonicalPath: this.canonicalPath,
          // The reply's plan gate and unattended flag go with every sub-agent it starts.
          ...(plan ? { plan } : {}),
          ...(unattended ? { unattended: true } : {}),
          ...(incognito ? { noRecall: true } : {}),
          ...(incognitoIn ? { incognito: incognitoIn } : {}),
          // A sub-agent's tool images are kept like this reply's own, against it and under its one budget.
          keepImages: (result, toolName) => keepToolImages(result, this.saveToolImage, chatId, messageId, imageBudget, toolName),
          now: this.now,
          generateId: this.generateId,
          chatId,
          messageId,
          parent: profile,
          workspaceRoot,
          folders,
          signal: controller.signal,
          emit: (callId, event) => this.emit({ messageId, type: 'subagent', callId, event }),
          updateParts: (fn, force) => {
            parts = fn(parts);
            checkpoint(force);
          },
          writeUsage: (subProfile, subUsage, latencyMs, callId) => this.writeUsage(chatId, messageId, subProfile, subUsage, latencyMs, callId),
        });
      }

      // A chat on a model API sends its whole path every turn, so a long one outgrows the model's context
      // window. Its oldest messages are swapped, in the request only, for a summary
      // (docs/features/history-summary.md). Claude Code compacts for itself, and a handover or a reply
      // the engine started is its own session's business: none of them is touched.
      const view =
        !engineTraits(profile.connection).compactsItself && !variant.stream && !handover
          ? openHistoryView(this.store, this.engine, this.now, this.generateId, { chatId, messageId, userMessageId, profile, requestProfile, messages: requestMessages, tools, signal: controller.signal })
          : null;
      // The summary is kept as a part of this reply: the next turn on this path finds it there, and the thread draws its line from it.
      const keepSummary = (part: HistorySummaryPart | null): boolean => {
        if (part === null) return false;
        parts = [...parts, part];
        checkpoint(true);
        pendingSummary = part;
        return true;
      };
      if (view) keepSummary(await view.fitWindow());

      const buildRequest = (): EngineRequest => ({
        ...(view ? view.request() : { profile: requestProfile, messages: requestMessages }),
        tools,
        signal: controller.signal,
        chatId,
        messageId,
        workspaceRoot,
        ...(folders.length > 0 ? { folders } : {}),
        ...(notesRoot !== undefined ? { notesRoot } : {}),
        ...(skills ? { skills } : {}),
        ...(claudeAccount ? { claudeAccount } : {}),
        ...(subagents ? { subagents } : {}),
        ...(this.loadAttachment ? { loadAttachment: this.chatScopedLoader(this.loadAttachment, chatId) } : {}),
        ...(loadToolImage ? { loadToolImage } : {}),
        ...(toolImageSize ? { toolImageSize } : {}),
        ...(attachmentSize ? { attachmentSize } : {}),
        purpose: 'turn',
        // Nobody can catch what auto mode's classifier allows in a scheduled
        // run (the classifier isn't a security boundary), so it is used there
        // only when the schedule says so, never because of the chat's Auto.
        autoMode: job || isGuided ? false : unattended ? variant.unattendedAuto === true : autoMode,
        ...(unattended ? { unattended: true } : {}),
        ...(job ? { job: true } : {}),
        ...(incognitoIn ? { incognito: incognitoIn } : {}),
        // The names the broker's guided rule allows, and the same tools ungated for Claude Code's relay (its gate decides each call first).
        ...(guided !== null ? { guided: { tools: tools.map((t) => t.name), relay: guided.tools.filter((t) => t.source === 'addon' && tools.some((o) => o.name === t.name)) } } : {}),
        ...(effort ? { effort } : {}),
        ...(plan ? { plan } : {}),
        ...(handover ? { handover: true, unfinishedHandovers: () => unfinishedHandovers(this.store.messages, userMessageId, messageId) } : {}),
        ...(agenda ? { agenda: true } : {}),
        latestMessageForSession: (sessionId: string) => this.store.messages.latestBySession(chatId, sessionId)?.id ?? null,
        engineOf,
        branchIds: () => new Set(this.store.messages.pathIds(userMessageId)),
        ...told,
      });
      const request = buildRequest();
      const firstStream = variant.stream ? variant.stream(request) : this.engine.stream(request);
      // Refused as too long (the window wasn't known, or the estimate was wrong): summarise and send it once more.
      const events = view ? retryOnOverflow(firstStream, async () => (keepSummary(await view.afterOverflow()) ? this.engine.stream(buildRequest()) : null)) : firstStream;

      for await (const event of events) {
        if (pendingNoticeText !== null) {
          // Fired on this variant's FIRST live-emitted event, not
          // immediately after computing it above. `runVariant` reaches the
          // point above after just one microtask hop past
          // `toolProvider.listTools()` (which typically resolves with no
          // internal `await` of its own) -- comfortably BEFORE the turns
          // route's `await turnRunner.run(...)` continuation has had a
          // chance to call `registerTurn()`. `StreamRegistry.handleEvent`
          // silently drops any event for a message id it doesn't have a
          // buffer for yet (by design -- it has no chatId to file an
          // unknown message under, see registry.ts's class doc), so an
          // eager emit here doesn't error, it just silently vanishes from
          // every live subscriber. Every OTHER event type never had this
          // problem pre-task-21 because NOTHING was emitted until the
          // engine itself produced a value -- a real network call, or even
          // `MockChatEngine`'s own per-chunk delay, both genuinely slower
          // than a bare microtask hop -- which is exactly what this `for
          // await`'s first iteration also waits on, restoring the same
          // safety margin. Found via a real-browser Playwright test
          // (packages/web/e2e/attachments.spec.ts); the FakeChatEngine unit
          // tests in this file never exercise StreamRegistry at all, so
          // they could not have caught it.
          this.emit({ messageId, type: 'notice', text: pendingNoticeText });
          pendingNoticeText = null;
        }
        if (pendingSummary !== null) {
          this.emit({ messageId, type: 'history-summary', part: pendingSummary });
          pendingSummary = null;
        }
        if (event.type === 'engine-meta') {
          // Engine-owned state, persisted straight away (a cancelled turn
          // still records its session) and never broadcast: clients read it
          // from the message row.
          this.store.messages.updateEngineMeta(messageId, event.meta);
          continue;
        }
        if (event.type === 'note-picked') {
          // Claude read a note the user sent mid-reply: it becomes a part here, in order, and the client gets the part, not the pick.
          const part = this.takeNote?.(messageId, event.noteId) ?? null;
          if (part) {
            parts = [...parts, part];
            checkpoint(true);
            this.emit({ messageId, type: 'user-note', part });
          }
          continue;
        }
        // Images in a tool result go to the blob store before anyone sees
        // the result (spec 2026-10-12-computer-use-design section 6): base64
        // never reaches an SSE client or a message row.
        const out: EngineEvent =
          event.type === 'tool-result'
            ? { ...event, result: await keepToolImages(event.result, this.saveToolImage, chatId, messageId, imageBudget, event.name) }
            : event;
        this.emit({ messageId, ...out });

        switch (out.type) {
          case 'notice':
            parts = [...parts, { type: 'notice', text: out.text }];
            checkpoint(true);
            break;
          case 'context-summary':
            parts = [
              ...parts,
              {
                type: 'context-summary',
                text: out.text,
                ...(out.preTokens !== undefined ? { preTokens: out.preTokens } : {}),
                ...(out.postTokens !== undefined ? { postTokens: out.postTokens } : {}),
              },
            ];
            checkpoint(true);
            // The chat is that size now (or unknown): the fresh chat card mustn't go on showing the size before the compact.
            if (this.store.chats.get(chatId)) this.store.chats.update(chatId, { contextTokens: out.postTokens ?? null });
            break;
          case 'text-delta':
            parts = appendDelta(parts, 'text', out.text);
            checkpoint(false);
            break;
          case 'reasoning-delta':
            parts = appendDelta(parts, 'reasoning', out.text);
            checkpoint(false);
            break;
          case 'tool-call':
            parts = [...parts, { type: 'tool-call', id: out.id, name: out.name, args: out.args }];
            checkpoint(true);
            break;
          case 'tool-result':
            parts = [
              ...parts,
              { type: 'tool-result', id: out.id, name: out.name, result: out.result, isError: out.isError },
            ];
            checkpoint(true);
            break;
          case 'subagent':
            parts = applySubagentEvent(parts, out.callId, out.event);
            // A start, a tool call or result and the end are kept straight away; text can wait for the next checkpoint.
            checkpoint(out.event.type !== 'text-delta' && out.event.type !== 'reasoning-delta');
            break;
          case 'finish': {
            usage = out.usage;
            // A reply the step cap, the length limit or the model's refusal ended says so, stored and live like any other notice.
            const early = stoppedEarlyNotice(out.finishReason);
            if (early !== null) {
              const note = { type: 'notice' as const, text: early, ...(isRefusal(out.finishReason) ? { refused: true as const } : {}) };
              parts = [...parts, note];
              checkpoint(true);
              this.emit({ messageId, ...note });
            }
            break;
          }
          case 'error':
            status = out.error.kind === 'cancelled' ? 'cancelled' : 'error';
            error = out.error;
            break;
          default:
            break;
        }
      }
    } catch (err) {
      status = 'error';
      error =
        err instanceof WorkspaceUnresolvedError
          ? { kind: 'workspace_unresolved', message: err.message, retryable: false, detail: err.status }
          : err instanceof ClaudeAccountUnavailableError
            ? { kind: 'auth', message: err.message, retryable: false }
            : classifyProviderError(err);
    } finally {
      this.controllers.delete(messageId);
      stopNotice = this.stopNotices.get(messageId) ?? null;
      this.stopNotices.delete(messageId);
      this.running.delete(messageId);
      const inChat = this.runningByChat.get(chatId);
      inChat?.delete(messageId);
      if (inChat?.size === 0) this.runningByChat.delete(chatId);
      cancelled = controller.signal.aborted;
      // Whatever ended this variant (finish, error, throw, cancel), nothing
      // may still be waiting on it. Aborting releases anything tied to its
      // signal -- above all a tool call parked on an approval card, which the
      // tool provider settles as a denial and drops from the broker. Only this
      // variant's own controller: siblings have their own.
      controller.abort();
    }

    // Every sub-agent was told to stop by the abort above (or finished
    // before the stream did). Wait for each to send its `end` and write its
    // usage, so the stored parts never keep a running sub-agent and every
    // `end` goes out before this reply's terminal status.
    if (subagents) await subagents.settled();

    // Before the terminal status, so whoever acts on the reply's end finds its setup change waiting already.
    const settling = this.settleSetup?.(messageId) ?? null;
    if (settling) {
      const text = await settling.catch((err: unknown) => {
        console.error(`[TurnRunner] variant ${messageId} could not check its setup files:`, err);
        return null;
      });
      if (text !== null) {
        parts = [...parts, { type: 'notice', text }];
        this.emit({ messageId, type: 'notice', text });
      }
    }

    // A helper the engine started and never said had finished (the reply was
    // stopped, or the engine went away) can't finish now: it ends here as
    // stopped, so the stored card never shows it working.
    for (const part of parts) {
      if (part.type !== 'subagent' || (part.status !== 'queued' && part.status !== 'running')) continue;
      const end: SubagentEvent = { type: 'end', status: 'cancelled', at: this.now() };
      parts = applySubagentEvent(parts, part.callId, end);
      this.emit({ messageId, type: 'subagent', callId: part.callId, event: end });
    }

    // The engine can end a stream cleanly on abort (no `error` event at
    // all -- MockChatEngine and this package's own `FakeChatEngine` both
    // do this, mirroring `streamText`'s observed behaviour, see
    // task-14-15-report.md). If nothing else already classified the
    // outcome, an aborted signal means this was a cancellation.
    if (cancelled && status === 'complete' && error === null) {
      status = 'cancelled';
    }

    // Stopped with a reason: the reply says so, as a notice part like any other,
    // kept with the parts below and sent live before the terminal status.
    if (stopNotice !== null && status !== 'complete') {
      parts = [...parts, { type: 'notice', text: stopNotice }];
      this.emit({ messageId, type: 'notice', text: stopNotice });
    }

    // The end is announced even when these writes fail -- above all when the
    // chat was deleted mid-reply and its messages cascaded away. Listeners
    // (the stream registry, the schedule service) wait on this event to let
    // the reply go; without it they would wait until a restart.
    try {
      checkpoint(true);
      this.store.messages.updateStatus(messageId, status, error);
    } catch (err) {
      console.error(`[TurnRunner] variant ${messageId} could not record its end:`, err);
    }
    this.emit({ messageId, type: 'status', status });

    // Usage is recorded whenever the engine reported it, regardless of the
    // final status: a cancellation that happens to race a `finish` event
    // (or, in the ordinary case, a `complete` run) both keep whatever
    // usage the engine actually reported.
    //
    // A cancellation that DIDN'T race a `finish` -- the common case, since
    // an abort ends the stream cleanly with no terminal event at all (see
    // the comment above) -- has no usage to keep: the `ChatEngine` port has
    // no incremental-usage event, only a terminal `finish { usage }`, so
    // there is genuinely no partial token count available here. Rather than
    // silently writing nothing (which made every cancellation invisible to
    // `usage.list()`/billing views), a zeroed usage row is written instead
    // so the cancellation is still recorded. The zeros are a known,
    // documented limitation of the current engine port -- not an estimate
    // of tokens actually consumed -- and should be revisited if `ChatEngine`
    // ever grows a way to report partial usage before completion.
    if (usage) {
      this.writeUsage(chatId, messageId, profile, usage, this.now() - startedAt);
      // What the chat's calls read now, for the fresh chat card. A chat deleted mid-reply has nothing to keep it on.
      if (typeof usage.contextTokens === 'number' && this.store.chats.get(chatId)) this.store.chats.update(chatId, { contextTokens: usage.contextTokens });
    } else if (status === 'cancelled') {
      this.writeUsage(chatId, messageId, profile, ZERO_USAGE, this.now() - startedAt);
    }
  }

  /** Whether attachment `id` may be replayed in chat `chatId`: its row is in that chat, within the size cap, and was sent in a message of that chat. */
  private attachmentInChat(id: string, chatId: string): boolean {
    const row = chatAttachment(this.store, id, chatId);
    return row !== null && row.size >= 0 && row.size <= MAX_HISTORY_ATTACHMENT_BYTES;
  }

  /** Whether a reply in chat `chatId` may load attachment `id`: one it may replay, or one on a note waiting in that chat (in the chat, within the cap). */
  private attachmentLoadable(id: string, chatId: string): boolean {
    if (this.attachmentInChat(id, chatId)) return true;
    if (!this.heldAttachment?.(id, chatId)) return false;
    const row = this.store.attachments.get(id);
    return row !== null && row.chatId === chatId && row.size >= 0 && row.size <= MAX_HISTORY_ATTACHMENT_BYTES;
  }

  /** `load` for one chat: it refuses an attachment `attachmentLoadable` would not let through, and bytes over the cap, so no engine can read across chats by id. */
  private chatScopedLoader(load: (id: string) => Promise<Buffer>, chatId: string): (id: string) => Promise<Buffer> {
    return async (id) => {
      if (!this.attachmentLoadable(id, chatId)) throw new Error(`Attachment "${id}" is not available in this chat.`);
      const bytes = await load(id);
      if (bytes.length > MAX_HISTORY_ATTACHMENT_BYTES) throw new Error(`Attachment "${id}" is over the size limit.`);
      return bytes;
    };
  }

  /** Prices the row at finish time (see recordUsage) so pricing reflects whatever is current right now. */
  private writeUsage(
    chatId: string,
    messageId: string,
    profile: ResolvedProfile,
    usage: Usage,
    latencyMs: number,
    subagentCallId?: string
  ): void {
    recordUsage(this.store, { id: this.generateId(), chatId, messageId, profile, usage, latencyMs, ...(subagentCallId ? { subagentCallId } : {}) });
  }
}
