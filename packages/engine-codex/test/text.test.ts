import { describe, expect, it } from 'vitest';
import { LineReader } from '../src/line-reader.js';
import { redactor, secretValues, StderrTail, withoutTokens } from '../src/stderr-tail.js';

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
    const tail = new StderrTail(100, redactor(['plainvalue']));
    tail.push(Buffer.from('said plainvalue'));
    expect(tail.text()).toBe('said [removed]');
  });

  it.each([
    'proxy http://ann:hunter2@proxy.corp:8080/ refused',
    'via http://ann:hunter2@proxy.corp:8080',
    'socks5h://ann:hunter2@10.0.0.1:1080: timed out',
    'cloning "https://hunter2@github.com/a/b.git"',
    'odd http://ann:p@hunter2@proxy.corp',
    'HTTPS_PROXY=HTTP://ann:hunter2@proxy.corp,next',
    String.raw`{\"url\":\"http://ann:hunter2@proxy.corp\"}`,
    'Url { scheme: "http", username: "ann", password: Some("hunter2"), host: Some(Domain("proxy.corp")) }',
    String.raw`Url { username: "ann", password: Some("it's\\\\hunter2"), host: "proxy.corp" }`,
  ])('takes the user name and password out of the address in %s', (text) => {
    const clean = withoutTokens(text);
    expect(clean).toContain('[removed]');
    expect(clean).toContain(text.includes('github') ? 'github.com' : text.includes('10.0') ? '10.0.0.1' : 'proxy.corp');
    expect(clean).not.toMatch(/hunter2|\bann\b/);
  });

  it('leaves other addresses alone', () => {
    const text = 'see https://chatgpt.com/settings/usage, http://127.0.0.1:4747/a?b=c and mail me@a.com; password: wrong';
    expect(withoutTokens(text)).toBe(text);
  });

  it("knows a proxy's address for a secret, but not the list of what goes past it", () => {
    expect(secretValues({ HTTPS_PROXY: 'ann:hunter2@proxy.corp', all_proxy: 'http://p.corp', NO_PROXY: 'internal.corp', no_proxy: 'internal.corp', PATH: 'C:/Windows' })).toEqual(['ann:hunter2@proxy.corp', 'ann:hunter2', 'ann', 'hunter2', 'YW5uOmh1bnRlcjI=', 'http://p.corp']);
  });

  const HARD: [string, string][] = [
    ['an apostrophe', "it's-hunter2-x"],
    ['an escaped quote', 'say"hunter2"-x'],
    ['an @', 'at@hunter2@x'],
    ['a slash and a space', 'a/hunter2 b'],
  ];
  it.each(HARD)("takes a known proxy's password with %s in it out in every form", (_name, password) => {
    for (const value of [`http://ann:${encodeURIComponent(password)}@proxy.corp:80`, `ann:${password}@proxy.corp:80`]) {
      const secrets = secretValues({ HTTPS_PROXY: value });
      const forms = [value, password, encodeURIComponent(password), JSON.stringify({ password }), JSON.stringify(JSON.stringify({ password })), `http://ann:${encodeURIComponent(password)}@proxy.corp/`, `Url { username: "ann", password: Some(${JSON.stringify(password)}), port: None }`, `Basic ${Buffer.from(`ann:${password}`).toString('base64')}`];
      for (const form of forms) expect(withoutTokens(`Codex said ${form} and stopped`, secrets), form).not.toMatch(/hunter2|\bann\b|YW5u|-x\b/);
    }
  });

  it.each(HARD.slice(0, 3))('takes out one nobody told of, with %s in it', (_name, password) => {
    const address = `http://ann:${password.replaceAll('"', '%22')}@proxy.corp/`;
    for (const form of [address, JSON.stringify(JSON.stringify({ url: address })), `password: Some(${JSON.stringify(password)})`, JSON.stringify({ password }), JSON.stringify(JSON.stringify({ password })), `password: '${password}'`]) expect(withoutTokens(form), form).not.toMatch(/hunter2|-x\b/);
  });

  it('takes a short secret out only as a word', () => {
    expect(withoutTokens('ann planned it', ['ann'])).toBe('[removed] planned it');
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
