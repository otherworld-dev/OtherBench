import type { ErrorKind, SerializedError } from '@otherbench/core/types/messages.js';
import { CodexExitError, CodexRequestError, CodexStartTimeout } from './app-server.js';
import type { TurnError } from './protocol/v2/TurnError.js';
import type { Redact } from './stderr-tail.js';

/** Where a person sees how much of their plan is left. Codex gives no time for when it is back that can be trusted. */
export const USAGE_URL = 'https://chatgpt.com/settings/usage';

/** A code Codex passes on from OpenAI as it came, wherever in the error it is. */
const USED_UP = /usage_?limit_?(exceeded|reached)|subscription_sharing_usage_limit/i;
/** A ChatGPT plan doesn't take something in the thread, so it never will again. */
const REFUSED_THREAD = /subscription_sharing_unsupported_capability/i;
const SPEND_LIMITS = ['apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded', 'sessionBudgetExceeded'];
const POLICY = ['cyberPolicy', 'bioPolicy', 'misalignmentPolicyViolation'];
const BUSY = ['serverOverloaded', 'internalServerError', 'policyCapacityUnavailable', 'flexUnavailable'];
const MAX_WORDS = 600;

const clipped = (text: string): string => (text.length > MAX_WORDS ? `${text.slice(0, MAX_WORDS)}...` : text);

/** Codex passes on what OpenAI answered as it came, at times between words of its own: the message in it, for its JSON. */
function inWords(message: string): string {
  const at = message.search(/\{\s*"/);
  const end = message.lastIndexOf('}') + 1;
  if (at === -1) return message;
  try {
    const { error, detail, message: plain } = JSON.parse(message.slice(at, end)) as { error?: { message?: unknown } | null; detail?: unknown; message?: unknown };
    const found = [error?.message, detail, plain].filter((words) => typeof words === 'string');
    // An empty one doesn't hide a filled one.
    const said = found.find((words) => words.trim() !== '') ?? found[0];
    return said === undefined ? message : message.slice(0, at) + said + message.slice(end);
  } catch {
    return message;
  }
}

/** Whether a reply failed because of what its thread holds: the next one needs another thread. */
export const isRefusedThread = (error: SerializedError | null | undefined): boolean => (error?.detail as { refusedThread?: unknown } | null | undefined)?.refusedThread === true;

/**
 * Why a turn failed, for the user, by the code Codex gives; its words are only read for a used-up plan and a thread the
 * plan refuses. `fresh`: the thread was new, so another new one is no way out.
 */
export function classifyTurnError({ message, codexErrorInfo: info, additionalDetails }: TurnError, modelId: string, redact: Redact, fresh = false): SerializedError {
  const [code, value] = typeof info === 'string' ? [info, null] : (Object.entries(info ?? {})[0] ?? ['', null]);
  const status = typeof value === 'object' && value !== null && 'httpStatusCode' in value && typeof value.httpStatusCode === 'number' ? value.httpStatusCode : null;
  const overHttp = typeof info === 'object' && info !== null && /^(http|response)/.test(code);
  const words = clipped(redact(inWords(message)).trim());
  const error = (kind: ErrorKind, retryable: boolean, text: string, detail?: object): SerializedError => ({ kind, retryable, message: text, ...(detail ? { detail } : {}) });
  const andWhy = (text: string): string => (words ? `${text} Codex said: ${words}` : text);

  if (USED_UP.test(code) || USED_UP.test(message) || USED_UP.test(additionalDetails ?? '')) return error('rate_limit', true, `Your ChatGPT plan's Codex usage is used up. See ${USAGE_URL} for when it is back.`, { usageLimit: true });
  if ([code, message, additionalDetails ?? ''].some((text) => REFUSED_THREAD.test(text))) {
    const next = fresh ? 'This was a fresh Codex thread already, so try another model, another AI, or an OpenAI API key.' : 'Your next message will start a fresh Codex thread with the whole conversation. If that is refused too, use an OpenAI API key.';
    return error('unknown', !fresh, andWhy(`ChatGPT's plan doesn't accept part of this chat. ${next}`), { refusedThread: true });
  }
  if (SPEND_LIMITS.includes(code)) return error('rate_limit', false, andWhy('A spending limit on this account has been reached.'));
  if (code === 'rateLimitExceeded' || status === 429) return error('rate_limit', true, `OpenAI is limiting requests right now. Try again in a moment. If it goes on, your plan may be used up: see ${USAGE_URL}.`);
  if (code === 'unauthorized' || status === 401) return error('auth', false, "OpenAI didn't accept this ChatGPT sign-in. Sign in again in Settings.");
  if (code === 'contextWindowExceeded') return error('context_overflow', false, "This chat no longer fits in the model's context. Send /compact, or start a new chat.");
  if (POLICY.includes(code)) return error('content_filter', false, words || 'OpenAI refused to answer this.');
  if (code === 'modelNotFound') return error('model_not_found', false, `Model not found: ${modelId}.`);
  if (code === 'serverOverloaded') return error('transient', true, 'OpenAI is overloaded right now. Try again in a moment.');
  if (BUSY.includes(code) || (status !== null && status >= 500)) return error('transient', true, andWhy('OpenAI had a server error. Try again in a moment.'));
  if (overHttp && status === null) return error('transient', true, andWhy("Codex lost its connection to OpenAI. Try again in a moment."));
  return error('unknown', false, words || 'Codex failed without an error message.');
}

/** There is a sign-in, but OpenAI couldn't be asked for a new token. */
export class SignInUnavailable extends Error {}

/** What was thrown before or around a turn. Never CodexRequestError's `data`: it isn't checked for tokens. */
export function classifyThrown(err: unknown, redact: Redact): SerializedError {
  const exited = err instanceof CodexExitError;
  // Of what a process wrote before it ended, the last lines say why.
  const words = exited && err.exit.stderr ? `${err.message.split(':')[0]}: ${err.exit.stderr.split('\n').slice(-3).join('\n')}` : err instanceof Error ? err.message : String(err);
  const message = clipped(redact(inWords(words))).trim() || 'Codex failed without an error message.';
  // By name: the class is the server's.
  if (err instanceof Error && err.name === 'CodexSignedOut') return { kind: 'auth', retryable: false, message };
  if (exited || err instanceof CodexStartTimeout || err instanceof SignInUnavailable) return { kind: 'transient', retryable: true, message };
  if (err instanceof CodexRequestError) return { kind: 'unknown', retryable: false, message: `Codex refused ${err.method}: ${message}` };
  return { kind: 'unknown', retryable: false, message };
}
