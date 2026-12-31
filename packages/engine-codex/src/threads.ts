import { samePath } from '@otherbench/core/domain/engine-session.js';
import { CodexRequestError } from './app-server.js';
import { trustHook } from './hook-trust.js';
import { answered, type LiveCodex } from './live-codex.js';
import type { Waits } from './deps.js';
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse.js';
import { PERMISSION_PROFILE } from './start-config.js';
import { changedInstructions } from './user-input.js';

export interface ThreadInput {
  live: LiveCodex;
  /** startConfig's: in another folder Codex would read other settings. */
  cwd: string;
  model: string;
  instructions: { text: string; hash: string };
}

const LIMITS = { approvalPolicy: 'on-request', approvalsReviewer: 'user' } as const;

/** Starts a thread, and gives its id. `ephemeral`: Codex keeps nothing of it. */
export async function startThread({ live, cwd, model, instructions }: ThreadInput, ephemeral = false): Promise<string> {
  await trustHook(live.server, cwd, live.hook.hook);
  const answer = await live.server.request('thread/start', { cwd, model, developerInstructions: instructions.text, ...LIMITS, ...(ephemeral ? { ephemeral } : {}) });
  await refuseOtherLimits(live, cwd, answer);
  live.loaded.add(answer.thread.id);
  return answer.thread.id;
}

/**
 * Makes sure a process has a thread, with the instructions as they are now; `told` is the hash of those it has. False
 * when Codex doesn't have the thread any more. Each thing asked has a time limit, the opening a longer one.
 */
export async function resumeThread({ live, cwd, model, instructions }: ThreadInput, threadId: string, told: string | undefined, { answerMs, resumeMs }: Pick<Waits, 'answerMs' | 'resumeMs'>, signal: AbortSignal): Promise<boolean> {
  const { server, hook, loaded } = live;
  if (!loaded.has(threadId)) {
    await answered(trustHook(server, cwd, hook.hook), answerMs, signal);
    let answer: ThreadStartResponse;
    try {
      answer = await answered(server.request('thread/resume', { threadId, cwd, model, ...LIMITS, excludeTurns: true }), resumeMs, signal);
    } catch (err) {
      if (err instanceof CodexRequestError) return false;
      throw err;
    }
    await refuseOtherLimits(live, cwd, answer);
    if (answer.thread.id !== threadId) return false;
    loaded.add(threadId);
  }
  // Resuming takes instructions too, but leaves the thread with those it began with.
  if (told !== instructions.hash) await answered(server.request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: changedInstructions(instructions.text) }] }] }), answerMs, signal);
  return true;
}

/** Ends the process and throws unless the thread is held to the limits it was started with. */
async function refuseOtherLimits({ server }: LiveCodex, cwd: string, { activePermissionProfile, approvalPolicy, approvalsReviewer, cwd: folder }: ThreadStartResponse): Promise<void> {
  if (activePermissionProfile?.id === PERMISSION_PROFILE && approvalPolicy === LIMITS.approvalPolicy && approvalsReviewer === LIMITS.approvalsReviewer && samePath(folder, cwd)) return;
  await server.close();
  throw new Error("Nothing was run, because Codex did not take on this chat's limits.");
}
