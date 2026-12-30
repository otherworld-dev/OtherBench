import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { writePrivateFile } from '../src/private-file.js';
import { HookChat, windows } from './hook-helpers.js';

let chat: HookChat;
beforeEach(() => (chat = new HookChat()));
afterEach(() => chat.clean());

it('writes a new file in a new folder that only this user can open, before the file is there', async () => {
  const folder = join(chat.base, 'own');
  const path = join(folder, 'a b.json');
  await writePrivateFile(path, 'größe');
  expect(readFileSync(path, 'utf8')).toBe('größe');
  if (!windows) return expect([folder, path].map((p) => statSync(p).mode & 0o777)).toEqual([0o700, 0o600]);
  for (const [of, inherited] of [[folder, false], [path, true]] as const) {
    const rights = execFileSync('icacls', [of], { encoding: 'utf8' }).split(/\r?\n/).filter((line) => /:\(/.test(line));
    expect(rights).toHaveLength(1);
    expect(rights[0]!.toLowerCase()).toContain(process.env.USERNAME!.toLowerCase());
    // The file has its rights from the folder: none of its own were ever set on it.
    expect(rights[0]!.includes('(I)')).toBe(inherited);
  }
});
it('never writes in a folder that is there, whatever is in it, and makes one folder only', async () => {
  const folder = join(chat.base, 'planted');
  mkdirSync(folder);
  await expect(writePrivateFile(join(folder, 'a'), 'secret')).rejects.toThrow('for this user alone');
  expect(readdirSync(folder)).toEqual([]);
  writeFileSync(join(folder, 'a'), 'old');
  await expect(writePrivateFile(join(folder, 'a'), 'secret')).rejects.toThrow();
  expect(readFileSync(join(folder, 'a'), 'utf8')).toBe('old');
  await expect(writePrivateFile(join(chat.base, 'none', 'b', 'a'), 'x')).rejects.toThrow();
  expect(existsSync(join(chat.base, 'none'))).toBe(false);
});
it('leaves nothing behind when the file cannot be written', async () => {
  await expect(writePrivateFile(join(chat.base, 'own', 'a\0b'), 'x')).rejects.toThrow();
  expect(existsSync(join(chat.base, 'own'))).toBe(false);
});
