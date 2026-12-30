import { execFile } from 'node:child_process';
import { open, rm } from 'node:fs/promises';
import { win32 } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const system32 = (program: string): string => win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', program);

let ownSid: Promise<string> | null = null;

/** The Windows id of the user this runs as: unlike a name it can't stand for another account. */
async function userSid(): Promise<string> {
  const { stdout } = await run(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 10_000 });
  const sid = /"(S-1-[\d-]+)"/.exec(stdout)?.[1];
  if (sid === undefined) throw new Error('Windows did not say who the current user is.');
  return sid;
}

/**
 * Writes a new file that only this user can read. A folder off the user's own profile usually lets every account on
 * the machine read what is in it, and Node's file mode does nothing about that on Windows. The text goes in once
 * nobody else can open the file. Leaves no file behind when it fails.
 */
export async function writePrivateFile(path: string, text: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    if (process.platform === 'win32') {
      ownSid ??= userSid();
      // Asked again next time, should it have failed.
      ownSid.catch(() => (ownSid = null));
      await run(system32('icacls.exe'), [path, '/inheritance:r', '/grant:r', `*${await ownSid}:F`], { windowsHide: true, timeout: 10_000 });
    }
    await file.writeFile(text, 'utf8');
    await file.close();
  } catch (err) {
    await file.close().catch(() => {});
    await rm(path, { force: true }).catch(() => {});
    throw new Error(`OtherBench could not write ${path} for this user alone.`, { cause: err });
  }
}
