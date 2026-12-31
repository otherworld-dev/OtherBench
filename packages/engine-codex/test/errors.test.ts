import { describe, expect, it } from 'vitest';
import { CARRY_ON_KINDS } from '@otherbench/core/domain/engine-traits.js';
import { CodexExitError, CodexRequestError, CodexStartTimeout } from '../src/app-server.js';
import { classifyThrown, classifyTurnError, isRefusedThread, USAGE_URL } from '../src/errors.js';
import { withoutTokens } from '../src/stderr-tail.js';
import type { CodexErrorInfo } from '../src/protocol/v2/CodexErrorInfo.js';

const turn = (codexErrorInfo: CodexErrorInfo | null, message = 'It said so.', additionalDetails: string | null = null) => classifyTurnError({ message, codexErrorInfo, additionalDetails, misalignment: null }, 'gpt-x', withoutTokens);

describe('a failed Codex turn', () => {
  it.each(['usageLimitExceeded', 'subscription_sharing_usage_limit_exceeded'])('%s is a used-up plan, with where to look and no made-up time', (code) => {
    const error = turn(code);
    expect(error).toMatchObject({ kind: 'rate_limit', detail: { usageLimit: true } });
    expect(error.detail).not.toHaveProperty('resetsAt');
    expect(error.message).toContain('https://chatgpt.com/settings/usage');
    expect(USAGE_URL).toBe('https://chatgpt.com/settings/usage');
  });

  it('knows a used-up plan by the code in its text', () => {
    expect(turn({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, 'exceeded retry limit', '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}')).toMatchObject({ kind: 'rate_limit', detail: { usageLimit: true } });
  });

  it.each<[CodexErrorInfo, string]>([
    ['rateLimitExceeded', 'rate_limit'],
    [{ httpConnectionFailed: { httpStatusCode: 429 } }, 'rate_limit'],
    ['unauthorized', 'auth'],
    [{ httpConnectionFailed: { httpStatusCode: 401 } }, 'auth'],
    ['contextWindowExceeded', 'context_overflow'],
    ['cyberPolicy', 'content_filter'],
    ['bioPolicy', 'content_filter'],
    ['misalignmentPolicyViolation', 'content_filter'],
    ['serverOverloaded', 'transient'],
    ['internalServerError', 'transient'],
    [{ httpConnectionFailed: { httpStatusCode: null } }, 'transient'],
    [{ responseStreamConnectionFailed: { httpStatusCode: 502 } }, 'transient'],
    [{ responseStreamDisconnected: { httpStatusCode: null } }, 'transient'],
    ['modelNotFound', 'model_not_found'],
    ['badRequest', 'unknown'],
    ['somethingNew', 'unknown'],
  ])('%j is %s', (info, kind) => {
    const error = turn(info);
    expect(error.kind).toBe(kind);
    expect((error.detail as { usageLimit?: boolean } | undefined)?.usageLimit).toBeUndefined();
    expect(error.message).not.toBe('');
  });

  it('those another AI could carry on from are of the kinds that offer it', () => {
    for (const code of ['usageLimitExceeded', 'unauthorized', 'serverOverloaded', 'cyberPolicy']) expect(CARRY_ON_KINDS).toContain(turn(code).kind);
    expect(CARRY_ON_KINDS).not.toContain(turn('contextWindowExceeded').kind);
  });

  /** As Codex 0.180.0 passes on what the plan route answers. */
  const refusal = (code: string, message: string): string => JSON.stringify({ error: { message, type: 'invalid_request_error', param: 'input', code } });

  it("says OpenAI's own words, not its JSON", () => {
    const json = refusal('invalid_value', 'The input is wrong.');
    expect(turn('other', json).message).toBe('The input is wrong.');
    expect(turn('other', `Error running remote compact task: ${json}`).message).toBe('Error running remote compact task: The input is wrong.');
    expect(turn({ httpConnectionFailed: { httpStatusCode: 500 } }, json).message).toMatch(/Codex said: The input is wrong\.$/);
  });

  it.each([
    ['unexpected status 400: {"error":{"message":"No."}}, request id: abc', 'unexpected status 400: No., request id: abc'],
    ['{"detail":"Model not supported."}', 'Model not supported.'],
    ['{ "message": "Not now." }', 'Not now.'],
    ['turn {t-1} failed: {"error":{"message":"No."}}', 'turn {t-1} failed: No.'],
  ])('finds the words in %s', (words, said) => {
    expect(turn('other', words).message).toBe(said);
    expect(classifyThrown(new CodexRequestError('turn/start', -32600, words), withoutTokens).message).toBe(`Codex refused turn/start: ${said}`);
  });

  it.each([
    ['{"error":{"message":""},"detail":"Real."}', 'Real.'],
    ['{"error":{"message":"  "},"message":"Real."}', 'Real.'],
    ['{"detail":" ","message":"Real."}', 'Real.'],
  ])('takes the words that are filled in %s', (words, said) => {
    expect(turn('other', words).message).toBe(said);
    expect(classifyThrown(new Error(words), withoutTokens).message).toBe(said);
  });

  it.each(['', '  \n ', '{"message":" "}', '{"error":{"message":""}}'])('never shows a blank message for %j', (words) => {
    const none = 'Codex failed without an error message.';
    expect(turn('other', words).message).toBe(none);
    expect(classifyThrown(new Error(words), withoutTokens).message).toBe(none);
  });

  it.each(['{"error":{"message":7}}', '{"error":null}', '{"other":1}', '{not json', 'null', 'a {b} c'])('shows %s as it is', (words) => {
    expect(turn('other', words).message).toBe(words);
  });

  it("cleans OpenAI's words of tokens, also one that JSON writes otherwise", () => {
    const { message } = classifyTurnError({ message: refusal('x', 'sent Bearer abcdefgh12345678, a"b\\c'), codexErrorInfo: 'other', additionalDetails: null, misalignment: null }, 'gpt-x', (text) => withoutTokens(text).replaceAll('a"b\\c', '[secret]'));
    expect(message).not.toContain('abcdefgh12345678');
    expect(message).toContain('[secret]');
  });

  it.each(['', 'Error running remote compact task: '])('a chat the plan takes no more is said in words, and marked for a fresh thread (%s)', (lead) => {
    const words = lead + refusal('subscription_sharing_unsupported_capability', 'Remove unsupported input items.');
    const error = turn('other', words);
    expect(error).toMatchObject({ kind: 'unknown', retryable: true, message: expect.stringMatching(/plan doesn't accept part of this chat\. Your next message will start a fresh Codex thread.*OpenAI API key.*Codex said: .*Remove unsupported input items\.$/), detail: { refusedThread: true } });
    expect(error.message).not.toMatch(/[{}]/);
    expect(isRefusedThread(error)).toBe(true);
    expect(isRefusedThread(turn('other'))).toBe(false);
  });

  it('does not promise a fresh thread when it was one', () => {
    const error = classifyTurnError({ message: refusal('subscription_sharing_unsupported_capability', 'No.'), codexErrorInfo: 'other', additionalDetails: null, misalignment: null }, 'gpt-x', withoutTokens, true);
    expect(error).toMatchObject({ retryable: false, detail: { refusedThread: true } });
    expect(error.message).not.toContain('next message');
    expect(error.message).toMatch(/OpenAI API key.*Codex said: No\.$/);
  });

  it('never shows a token', () => {
    expect(turn('other', 'sent Bearer abcdefgh12345678').message).not.toContain('abcdefgh12345678');
  });
});

describe('what is thrown', () => {
  it('signed out is a sign-in error, in its own words', () => {
    const err = new Error('Sign in again.');
    err.name = 'CodexSignedOut';
    expect(classifyThrown(err, withoutTokens)).toEqual({ kind: 'auth', retryable: false, message: 'Sign in again.' });
  });

  it('a process that ended can be tried again', () => {
    expect(classifyThrown(new CodexExitError('Codex stopped (code 1)', { code: 1, stderr: 'boom' }), withoutTokens)).toMatchObject({ kind: 'transient', retryable: true, message: expect.stringContaining('boom') });
  });

  it('one that took too long to start can be tried again', () => {
    expect(classifyThrown(new CodexStartTimeout(30_000), withoutTokens)).toEqual({ kind: 'transient', retryable: true, message: 'Codex did not answer within 30 s.' });
  });

  it('says the last of what an ended process wrote', () => {
    const stderr = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const { message } = classifyThrown(new CodexExitError('Codex stopped (code 1)', { code: 1, stderr }), withoutTokens);
    expect(message).toBe('Codex stopped (code 1): line 197\nline 198\nline 199');
  });

  it("leaves out a refused request's details", () => {
    const error = classifyThrown(new CodexRequestError('turn/start', -32600, 'no', { secret: 'DETAILS' }), withoutTokens);
    expect(error.message).toContain('no');
    expect(JSON.stringify(error)).not.toContain('DETAILS');
  });
});

it('no failure shows the user name and password of an address', () => {
  const words = 'error sending request by http://ann:hunter2@proxy.corp:8080/';
  const shown = [
    turn(null, words),
    turn({ httpConnectionFailed: { httpStatusCode: null } }, words),
    classifyThrown(new Error(words), withoutTokens),
    classifyThrown(new CodexRequestError('turn/start', -32600, words), withoutTokens),
    classifyThrown(new CodexExitError('Codex stopped (code 1)', { code: 1, stderr: words }), withoutTokens),
  ];
  for (const { message } of shown) {
    expect(message).toContain('proxy.corp');
    expect(message).not.toMatch(/hunter2|ann:/);
  }
});
