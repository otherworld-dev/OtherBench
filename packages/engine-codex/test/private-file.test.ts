import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { writePrivateFile } from '../src/private-file.js';
import { HookChat } from './hook-helpers.js';

let chat: HookChat;
beforeEach(() => (chat = new HookChat()));
afterEach(() => chat.clean());

it('writes a new file, and never into one that is there', async () => {
  const path = join(chat.base, 'a b.json');
  await writePrivateFile(path, 'größe');
  expect(readFileSync(path, 'utf8')).toBe('größe');
  await expect(writePrivateFile(path, 'x')).rejects.toThrow();
  expect(readFileSync(path, 'utf8')).toBe('größe');
  const planted = join(chat.base, 'planted');
  writeFileSync(planted, 'old');
  await expect(writePrivateFile(planted, 'secret')).rejects.toThrow();
  expect(readFileSync(planted, 'utf8')).toBe('old');
  expect(existsSync(join(chat.base, 'none'))).toBe(false);
  await expect(writePrivateFile(join(chat.base, 'none', 'a'), 'x')).rejects.toThrow();
});
