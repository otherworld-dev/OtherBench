import { chatLockOf } from '@otherbench/core/domain/chat-lock.js';
import { canCarryOn, carryOnPrompt, chatEngineGroup, ENGINE_GROUP_NAMES, engineGroupOfReply } from '@otherbench/core/domain/engine-traits.js';
import { contextLineOf } from '@otherbench/core/domain/context-lines.js';
import { isHandoverRequest } from '@otherbench/core/domain/handover.js';
import { workspaceUnresolvedMessage } from '@otherbench/core/domain/turn.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { BACKGROUND_RUNNING, BackgroundRunningError, stopThenStart } from './background-switch.js';
import { continued, NOT_HERE } from './claude-accounts/switcher.js';
import type { Container } from './container.js';
import { HANDOVER_RUNNING } from './handover/service.js';
import { resolveProfile } from './profile-resolution.js';
import { NOTES_WAITING } from './routes/turns.js';
import { startTurn } from './turn-start.js';
import { workspaceResolver } from './workspace-view.js';

/** Why a reply can't be carried on, with the status and the rest of the body the route answers with. Nothing was changed. */
export class CarryOnError extends Error {
  override readonly name = 'CarryOnError';
  constructor(
    readonly status: 404 | 409,
    message: string,
    readonly extras: { kind?: string; [k: string]: unknown } = {}
  ) {
    super(message);
  }
}

export const ALREADY_CARRIED_ON = 'That reply has been carried on already.';

type Produced = CanonMessage & { producedBy: NonNullable<CanonMessage['producedBy']> };

/** The failed (or refused) reply, when it can be carried on as things stand now; throws a `CarryOnError` when not. */
function failedReply(container: Container, chatId: string, messageId: string): Produced {
  const { store } = container;
  const chat = store.chats.get(chatId);
  if (!chat) throw new CarryOnError(404, `Chat "${chatId}" not found.`);
  if (chat.runsOn !== store.nodes.self().id) throw new CarryOnError(409, NOT_HERE, { kind: 'not_here' });
  // A job and a guided chat run by their own rules, on the profile they were given. Their lock counts without the local row.
  const lock = chatLockOf(chat.locked);
  if (lock?.kind === 'job' || store.jobChats.folderFor(chatId) !== null) throw new CarryOnError(409, "A job chat can't be carried on with another AI.", { kind: 'job_chat' });
  if (lock?.kind === 'guided' || lock?.kind === 'unknown' || store.guidedChats.get(chatId) !== null) {
    throw new CarryOnError(409, "A guided chat can't be carried on with another AI.", { kind: 'guided_chat' });
  }
  if (container.handover?.isRunning(chatId)) throw new CarryOnError(409, HANDOVER_RUNNING, { kind: 'handover_running' });

  const message = store.messages.get(messageId);
  if (!message) throw new CarryOnError(404, `Message "${messageId}" not found.`);
  if (message.chatId !== chatId) throw new CarryOnError(409, `Message "${messageId}" belongs to another chat.`);
  if (!message.producedBy || !canCarryOn(message)) {
    throw new CarryOnError(409, "Only a reply that stopped on a limit, a sign-in problem, service trouble or a refusal can be carried on.");
  }
  const parent = message.parentId ? store.messages.get(message.parentId) : null;
  if (parent && isHandoverRequest(parent)) throw new CarryOnError(409, "A handover summary can't be carried on with another AI. Use Start fresh chat again.", { kind: 'handover' });
  // A compact's reply only ever holds a summary, and the next AI would be told to carry that on.
  if (parent && contextLineOf(parent)?.kind === 'compact') throw new CarryOnError(409, "A compact can't be carried on with another AI. Send /compact again.", { kind: 'compact' });
  // Also what says so after a restart, which forgets `continued`.
  if (store.messages.children(messageId).length > 0) throw new CarryOnError(409, ALREADY_CARRIED_ON);

  const workspaceStatus = workspaceResolver(container)(chat.workspace);
  if (workspaceStatus.status === 'unresolved') throw new CarryOnError(409, workspaceUnresolvedMessage(workspaceStatus), { kind: 'workspace_unresolved', workspaceStatus });
  if (container.notes?.hasWaiting(chatId)) throw new CarryOnError(409, NOTES_WAITING, { kind: 'notes-waiting' });
  return message as Produced;
}

/** Refuses a profile that can't carry `message` on: gone, archived, no chat model, or the AI that wrote it. */
function assertAnotherAi(container: Container, message: Produced, profileId: string): void {
  const { store } = container;
  const profile = store.profiles.get(profileId);
  if (!profile) throw new CarryOnError(404, `Profile "${profileId}" not found.`);
  if (profile.archivedAt !== null) throw new CarryOnError(409, `Profile "${profile.name}" is archived: choose another.`);
  const connection = store.connections.get(profile.connectionId);
  const group = connection ? chatEngineGroup(connection) : null;
  if (group === null) throw new CarryOnError(409, `Profile "${profile.name}" can't answer in a chat: choose another.`);
  if (group === engineGroupOfReply(message, (id) => store.connections.get(id))) {
    throw new CarryOnError(409, `That reply was written by ${ENGINE_GROUP_NAMES[group]}: choose another AI.`);
  }
}

/**
 * "Carry on with...": carries failed reply `messageId` on as `profileId`, a
 * profile of another AI (switchable-engines design, 6.5). A new user message
 * under the reply asks for it, and the chat moves to that profile in the same
 * update as its head (`startTurn`), so a turn that can't start changes nothing.
 * The failed reply stays as it is. Only ever the user's own click.
 *
 * Shares `continued` with the Claude account switcher: a reply is carried on
 * once, whichever asks first. Throws a `CarryOnError` when it can't be, and an
 * HTTPException for a profile that can't be resolved here.
 */
export async function carryOn(container: Container, i: { chatId: string; messageId: string; profileId: string; stopBackground: boolean }): Promise<{ userMessageId: string; assistantMessageIds: string[] }> {
  const failed = failedReply(container, i.chatId, i.messageId);
  assertAnotherAi(container, failed, i.profileId);
  const done = continued(container);
  if (done.has(failed.id)) throw new CarryOnError(409, ALREADY_CARRIED_ON);
  // Taken before the first await, so a second call for the same reply can't slip in while this one runs.
  done.add(failed.id);
  try {
    const profile = await resolveProfile(container, i.profileId);
    return await stopThenStart(container, { chatId: i.chatId, profiles: [profile], stopBackground: i.stopBackground }, async () => {
      // Looked at again, in the step that writes the message: the reply may have been retried or answered meanwhile, or the profile changed.
      const now = failedReply(container, i.chatId, i.messageId);
      assertAnotherAi(container, now, i.profileId);
      const { userMessageId, assistantMessageIds } = await startTurn(container, {
        chatId: i.chatId,
        parentId: now.id,
        userParts: [{ type: 'text', text: carryOnPrompt(now.producedBy.profileName, profile.name) }],
        profiles: [profile],
      });
      return { userMessageId, assistantMessageIds };
    });
  } catch (err) {
    // Nothing was carried on, so it may be tried again.
    done.delete(failed.id);
    if (err instanceof BackgroundRunningError) throw new CarryOnError(409, BACKGROUND_RUNNING, { kind: 'background-running' });
    throw err;
  }
}
