import { randomBytes } from 'node:crypto';
import { link, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { CopyProblem, dataFolder, move, statOf } from './claude-copies.js';

const FILE = 'install-id';

/**
 * Which OtherBench this is, for the copies it makes for Claude Code: a random id kept in `<data folder>/library`,
 * beside the skills the copies are of. Not one from the database: a server run on a copy of that, with no library
 * beside it, would take the real one's copies for its own and delete them all.
 *
 * Made once, whole or not at all. Throws a `CopyProblem` when it can't be read or made: it is never made anew over one
 * that is there, as every copy would then be a stranger's.
 */
export async function installId(dataDir: string): Promise<string> {
  const path = join(dataDir, 'library', FILE);
  try {
    // Refuses a link on the way, too.
    await dataFolder(dataDir, ['library']);
    const known = await read(path);
    if (known !== null) return known;
    await make(path);
    const made = await read(path);
    if (made !== null) return made;
  } catch (err) {
    if (err instanceof CopyProblem) throw err;
    throw new CopyProblem(`${path} couldn't be read or made (${(err as NodeJS.ErrnoException).code ?? 'error'}), so Claude Code's copies stay as they are.`);
  }
  throw new CopyProblem(`${path} couldn't be made, so Claude Code's copies stay as they are.`);
}

/** The id there, or null when nothing is. */
async function read(path: string): Promise<string | null> {
  const stat = await statOf(path);
  if (stat === null) return null;
  const id = stat.isFile() && stat.size < 100 ? /^([0-9a-f]{32})\n$/.exec(await readFile(path, 'utf8'))?.[1] : undefined;
  if (id === undefined) throw new CopyProblem(`${path} isn't what OtherBench wrote, so Claude Code's copies stay as they are.`);
  return id;
}

/** Written beside its place and then linked there, which never replaces one another server made meanwhile. */
async function make(path: string): Promise<void> {
  const ready = `${path}-${randomBytes(6).toString('hex')}`;
  const file = await open(ready, 'wx');
  try {
    try {
      await file.writeFile(`${randomBytes(16).toString('hex')}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await link(ready, path).catch(async (err: NodeJS.ErrnoException) => {
      // A drive without such links (exFAT): moved there, if still nothing is.
      if (err.code !== 'EEXIST') await move(ready, path);
    });
  } finally {
    await unlink(ready).catch(() => undefined);
  }
}
