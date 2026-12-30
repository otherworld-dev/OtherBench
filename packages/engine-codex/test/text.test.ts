import { describe, expect, it } from 'vitest';
import { LineReader } from '../src/line-reader.js';
import { StderrTail, withoutTokens } from '../src/stderr-tail.js';

describe('LineReader', () => {
  it('gives whole lines, however they arrive', () => {
    const lines: string[] = [];
    const reader = new LineReader((l) => lines.push(l), () => {}, 100);
    for (const part of ['a', 'b\nc\n\nd', 'e\r\n', 'unfinished']) reader.push(Buffer.from(part));
    expect(lines).toEqual(['ab', 'c', '', 'de\r']);
  });

  it('stops at a line over the limit and holds none of it', () => {
    const lines: string[] = [];
    let over = 0;
    const reader = new LineReader((l) => lines.push(l), () => over++, 10);
    reader.push(Buffer.from('ok\n12345'));
    reader.push(Buffer.from('678901'));
    reader.push(Buffer.from('2\nlater\n'));
    expect(lines).toEqual(['ok']);
    expect(over).toBe(1);
  });

  it('reads a long line in many chunks quickly', () => {
    let length = 0;
    const reader = new LineReader((l) => (length = l.length), () => {}, 64 * 1024 * 1024);
    const chunk = Buffer.alloc(64 * 1024, 'x');
    for (let i = 0; i < 512; i++) reader.push(chunk);
    reader.push(Buffer.from('\n'));
    expect(length).toBe(32 * 1024 * 1024);
  });
});

describe('stderr', () => {
  it.each([
    'Authorization: Bearer abc.DEF_123-x',
    'key sk-proj-abcdefgh12345678',
    'token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl',
    '{"refresh_token":"rt_abcdefgh"}',
    'access_token=opaque123&x=1',
    'Tokens { refresh_token: Some("opaque123.more-of-it"), n: 1 }',
    String.raw`body: "{\"refresh_token\":\"opaque123\"}"`,
    String.raw`twice: {\\\"id_token\\\": \\\"opaque123\\\"}`,
    'used rt_opaque123456 again',
    'used rt.1.opaque123456 again',
  ])('takes the token out of %s', (text) => {
    const clean = withoutTokens(text);
    expect(clean).toContain('[removed]');
    expect(clean).not.toMatch(/abc\.DEF|abcdefgh|eyJ|c2lnb|opaque123/);
  });

  it('takes out the secrets it was told of, longest first', () => {
    expect(withoutTokens('got plainvalue-long and plainvalue', ['plainvalue', 'plainvalue-long'])).toBe('got [removed] and [removed]');
    const tail = new StderrTail(100, ['plainvalue']);
    tail.push(Buffer.from('said plainvalue'));
    expect(tail.text()).toBe('said [removed]');
  });

  it('takes out the colours', () => {
    const tail = new StderrTail(200);
    tail.push(Buffer.from('\u001b[31mERROR\u001b[0m \u001b[2mit broke\u001b[0m'));
    expect(tail.text()).toBe('ERROR it broke');
  });

  it('leaves ordinary text alone', () => {
    const text = 'error: task-something-longer failed at desk-abcdefghij, token count 12, start_time: 3, part.1.of-the-thing';
    expect(withoutTokens(text)).toBe(text);
  });

  it('keeps the end only, and never the second half of a token cut in two', () => {
    const tail = new StderrTail(40);
    tail.push(Buffer.from(`sk-${'a'.repeat(60)} tail one\n`));
    expect(tail.text()).toBe('');
    tail.push(Buffer.from('last words\n'));
    expect(tail.text()).toBe('last words');
  });
});
