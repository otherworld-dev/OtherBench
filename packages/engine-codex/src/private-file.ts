import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, win32 } from 'node:path';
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
 * Writes a file that only this user can read, in a new folder of its own: `path`'s folder must not be there yet. A
 * folder off the user's own profile usually lets every account on the machine read what is in it, and Node's file mode
 * does nothing about that on Windows. The folder is closed to the others before the file is made, so there is no moment
 * at which another account can open the file and keep it open. Leaves nothing behind when it fails.
 */
export async function writePrivateFile(path: string, text: string): Promise<void> {
  const folder = dirname(path);
  const failed = (cause: unknown): Error => new Error(`OtherBench could not write ${path} for this user alone.`, { cause });
  try {
    await mkdir(folder, { mode: 0o700 });
  } catch (err) {
    throw failed(err);
  }
  try {
    if (process.platform === 'win32') {
      ownSid ??= userSid();
      // Asked again next time, should it have failed.
      ownSid.catch(() => (ownSid = null));
      await run(system32('icacls.exe'), [folder, '/inheritance:r', '/grant:r', `*${await ownSid}:(OI)(CI)F`], { windowsHide: true, timeout: 10_000 });
    }
    await writeFile(path, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err) {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw failed(err);
  }
}
