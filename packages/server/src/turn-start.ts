import { contextLineOf } from '@otherbench/core/domain/context-lines.js';
import type { TurnInput, TurnResult } from '@otherbench/core/domain/turn.js';
import type { SelfStart } from '@otherbench/core/ports/chat-engine.js';
import type { ResolvedProfile } from '@otherbench/core/types/config.js';
import type { Container } from './container.js';
import { BackgroundRunningError, backgroundBlocksSwitch, movedToAnotherEngine, switchesEngine, switchStarted } from './background-switch.js';
import { ChatBusyError, type TurnClaim } from './turn-gate.js';

/** What starting a turn needs from the container. */
export type TurnStartDeps = Pick<Container, 'store' | 'turnRunner' | 'streamRegistry' | 'memory' | 'events' | 'turnGate'>;

/**
 * Starts a turn the way `POST /chats/:id/turns` does once its body is valid,
 * so a scheduled turn (schedule/service.ts) is announced, streamed and
 * summarised like any other: project memory hears the chat isn't quiet, the
 * runner creates the rows, the stream registry gets their buffers before any
 * client can subscribe, the head moves to the new user message in the same
 * update that marks the chat active, and `turn-started` goes out.
 * Rethrows whatever `turnRunner.run` throws (the route maps
 * `InvalidAttachmentReferenceError` to a 400), after re-arming memory.
 *
 * The chat is held in the turn gate (turn-gate.ts) from the first line here
 * until `turn-started` is out, so nothing that asks the gate finds it free
 * while the rows are made. A starter that must have the chat to itself passes
 * the `claim` it took when it looked: it is checked here, in the same
 * synchronous step that makes the rows, and a `ChatBusyError` is thrown,
 * with nothing written, when something else started there meanwhile. Without
 * one the start is never refused for being busy (a person's send). Either way
 * the hold ends here.
 *
 * A turn on another engine while Claude Code works in the background in the
 * chat throws a `BackgroundRunningError`, whoever starts it: looked at in the
 * step that writes the message, so no helper can appear in between. From there
 * until the new reply is on the chat's branch the chat counts as being
 * switched, and a turn Claude Code starts by itself is declined.
 */
export async function startTurn(container: TurnStartDeps, input: TurnInput, claim?: TurnClaim): Promise<TurnResult> {
  const gate = container.turnGate;
  const held = claim ?? gate?.hold(input.chatId);
  let switched: (() => void) | undefined;
  try {
    if (claim && gate && !gate.holdsAlone(claim)) throw new ChatBusyError();
    if (switchesEngine(input.profiles)) {
      if (backgroundBlocksSwitch(container, input.chatId, input.profiles)) throw new BackgroundRunningError();
      switched = switchStarted(container.store, input.chatId);
    }
    return await startHeld(container, input);
  } finally {
    switched?.();
    held?.release();
  }
}

async function startHeld(container: TurnStartDeps, input: TurnInput): Promise<TurnResult> {
  // The chat isn't quiet any more (project memory, spec §2). Before run(), so a fast reply's new quiet timer is never cancelled.
  container.memory?.noteTurnStarted(input.chatId);
  let result: TurnResult;
  try {
    result = await container.turnRunner.run(input);
  } catch (err) {
    // Nothing started, so the chat is quiet again.
    container.memory?.noteTurnCompleted(input.chatId);
    throw err;
  }
  // Seeds the registry's buffers *before* any client can subscribe, so a
  // `GET /stream` racing this response never sees "unknown message" -- see
  // the StreamRegistry class doc for why this ordering matters.
  container.streamRegistry.registerTurn(input.chatId, result.assistantMessageIds);
  // The head goes to the new user message (what every client does next
  // anyway) in the same update that marks the chat active, so the
  // chat-updated event this sends never carries a stale head that would
  // undo a client's own move (Task 34). The chat also takes the profile the
  // message was sent with (a compare turn's first), so it opens on that
  // model next time, here and on every paired machine. A scheduled run keeps
  // the chat's own: it runs as the schedule's profile, not one the user chose.
  const primary = input.unattended ? undefined : input.profiles[0]?.id;
  const changesProfile = primary !== undefined && container.store.chats.get(input.chatId)?.profileId !== primary;
  container.store.chats.update(input.chatId, { headMessageId: result.userMessageId, updatedAt: Date.now(), ...(changesProfile ? { profileId: primary } : {}) });
  container.events?.emit({ type: 'turn-started', chatId: input.chatId, messageIds: result.assistantMessageIds });
  return result;
}

/**
 * Runs a turn the engine's agent started by itself (spec
 * 2026-10-17-claude-background-helpers-design) as a reply after the one it
 * continues: announced, streamed and summarised like any other. The chat's
 * head stays where it is; the thread follows on to the new reply by itself.
 * A chat or reply that's gone, or a profile that can't be resolved, declines it,
 * as does a /clear or /compact line on the chat's thread after that reply: the
 * conversation it would carry on has been put aside (spec 2026-10-17-claude-slash-commands).
 * So does another engine's reply after it (background-switch.ts).
 */
export async function startSelfStartedTurn(container: TurnStartDeps & { resolveProfile: (id: string) => Promise<ResolvedProfile> }, start: SelfStart): Promise<void> {
  const chat = container.store.chats.get(start.chatId);
  const after = container.store.messages.get(start.afterMessageId);
  if (!chat || !after || after.chatId !== chat.id || lineAfter(container, chat.headMessageId, after.id)) {
    start.decline();
    return;
  }
  let profile: ResolvedProfile;
  try {
    profile = await container.resolveProfile(start.profileId);
  } catch {
    start.decline();
    return;
  }
  // Checked again: a /clear or the chat deleted while the profile resolved (a secret read) puts it aside too. So does
  // another engine's reply, looked for only here: `handleBackground` did just before, and nothing has started since.
  const now = container.store.chats.get(chat.id);
  if (!now || lineAfter(container, now.headMessageId, after.id) || movedToAnotherEngine(container.store, chat.id, after.id)) {
    start.decline();
    return;
  }
  // Claude Code is already running this turn, so it is never refused for a busy chat: held in the gate until it is announced.
  const held = container.turnGate?.hold(chat.id);
  try {
    container.memory?.noteTurnStarted(chat.id);
    // A reply that ended without running Claude Code's turn (its folder isn't on this machine, say) declines it, so the turn is read and dropped.
    let ran = false;
    const { assistantMessageId } = await container.turnRunner.runSelfStarted({
      chatId: chat.id,
      parentId: after.id,
      profile,
      notice: start.notice,
      unattended: start.unattended,
      unattendedAuto: start.unattendedAuto === true,
      stream: (req) => {
        ran = true;
        return start.run(req);
      },
      onEnd: () => {
        if (!ran) start.decline();
      },
    });
    container.streamRegistry.registerTurn(chat.id, [assistantMessageId]);
    container.events?.emit({ type: 'turn-started', chatId: chat.id, messageIds: [assistantMessageId], selfStarted: true });
  } finally {
    held?.release();
  }
}

/** Whether the thread to `headId` has a context line (/clear, /compact) after message `afterId` on it. */
export function lineAfter(container: Pick<TurnStartDeps, 'store'>, headId: string | null, afterId: string): boolean {
  if (!headId) return false;
  const path = container.store.messages.pathToRoot(headId);
  const at = path.findIndex((m) => m.id === afterId);
  return at !== -1 && path.slice(at + 1).some((m) => contextLineOf(m) !== null);
}
