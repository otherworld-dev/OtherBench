import { ApiError } from '../state/api.js';

/** A send the app itself holds back, its message written for the user. */
export class NotSentError extends Error {}

export const REPLY_RUNNING = 'A reply is being written in this chat now. Try again when it has finished.';
export const MESSAGE_CHANGED = 'That message has changed since. Cancel, and look at it again.';

/** Why a send failed, for the user: the message is still where it was written. */
export function sendFailure(err: unknown): string {
  if (err instanceof NotSentError) return err.message;
  if (err instanceof ApiError) return err.kind === 'command' ? err.message : `Couldn't send: ${err.message}`;
  // What fetch throws when no answer came at all.
  if (err instanceof TypeError) return "Couldn't reach OtherBench's server. Your message is still here: send it again once the server is back.";
  return "Couldn't send the message. Please try again.";
}
