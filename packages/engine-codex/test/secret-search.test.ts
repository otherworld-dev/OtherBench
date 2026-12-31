import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { holdsNoSecret } from '../src/secret-search.js';
import { HookChat, windows } from './hook-helpers.js';

let chat: HookChat;
beforeEach(() => (chat = new HookChat()));
afterEach(() => chat.clean());

it('counts every entry, and gives up at its limit', async () => {
  chat.folder('project', 'a', 'b');
  writeFileSync(join(chat.work, 'a', 'b', 'c.txt'), '');
  expect(await holdsNoSecret(chat.work, [], 3)).toBe(true);
  expect(await holdsNoSecret(chat.work, [], 2)).toBe(false);
});
it.each(['.env', '.ENV.local', 'x/y/.env', '.claude/certificates/k.pem'])('finds %s', async (name) => {
  mkdirSync(join(chat.work, name, '..'), { recursive: true });
  // The certificates folder is one by itself, an empty one too.
  expect(await holdsNoSecret(chat.work, [])).toBe(!name.includes('certificates'));
  writeFileSync(join(chat.work, name), 'made up');
  expect(await holdsNoSecret(chat.work, [])).toBe(false);
});
it("is false for OtherBench's own folders, .claude itself, and what isn't there", async () => {
  expect(await holdsNoSecret(chat.base, [join(chat.base, 'data')])).toBe(false);
  if (windows) expect(await holdsNoSecret(chat.base, [join(chat.base, 'DATA').replace(/^[A-Z]:/, (drive) => drive.toLowerCase())])).toBe(false);
  expect(await holdsNoSecret(chat.home, [join(chat.base, 'data')])).toBe(true);
  expect(await holdsNoSecret(chat.work, [join(chat.base, 'data')])).toBe(true);
  expect(await holdsNoSecret(chat.folder('project', '.claude'), [])).toBe(false);
  expect(await holdsNoSecret(join(chat.work, 'none'), [])).toBe(false);
});
it('follows no link, as ripgrep does not', async () => {
  writeFileSync(join(chat.folder('elsewhere'), '.env'), 'made up');
  symlinkSync(join(chat.base, 'elsewhere'), join(chat.work, 'link'), 'junction');
  expect(await holdsNoSecret(chat.work, [])).toBe(true);
});
