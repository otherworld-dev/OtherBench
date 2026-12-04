import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path/win32';

/**
 * The Windows trap this module exists to close: `child_process.spawn('npx', ...,
 * { shell: false })` fails with ENOENT on Windows, even when `npx` is genuinely
 * on PATH. `npx`/`npm`/`uvx`-style tool launchers installed via npm or a Python
 * toolchain ship as `.cmd` (npm) or `.exe` (uv/uvx, pipx) shims on Windows, never
 * as a bare extensionless executable -- and Windows' `CreateProcess` (what
 * Node's non-shell spawn ultimately calls) does not consult `PATHEXT` itself
 * the way `cmd.exe` does. Passing the bare name through with `shell: false`
 * therefore never finds it; the fix is to resolve the real, extensioned
 * executable path ourselves, over PATH and `PATHEXT`, and hand that
 * fully-resolved path to `spawn`, never the bare name.
 *
 * The search is done here rather than by `where`: `where` looks in the working
 * folder before PATH, and Windows finds `where` itself there first too, so a
 * `git.exe` or `where.exe` in the folder the server was started from was run.
 *
 * POSIX has no equivalent trap: `execvp`-style PATH search (what Node's spawn
 * uses there) resolves a bare command name on its own, and there is no
 * extension-based dispatch to get wrong -- so this function is a no-op there.
 *
 * Note this is a deliberate defense-in-depth layer, not a workaround for a gap
 * in `@modelcontextprotocol/sdk`: `StdioClientTransport` already spawns via
 * `cross-spawn`, which independently resolves `PATHEXT` via the `which`
 * package and auto-wraps a resolved `.cmd`/`.bat` target through `cmd.exe`.
 * Pre-resolving here and handing `client.ts` an already-absolute path is
 * additionally safe with that: `cross-spawn`'s own resolution step
 * (`resolveCommand` -> `which.sync`) treats an already-absolute input as a
 * direct existence/executability check rather than a fresh PATH search, so
 * nothing about its `.cmd`-wrapping behaviour changes -- verified by reading
 * cross-spawn@7's `lib/util/resolveCommand.js` and `lib/parse.js` (installed
 * as a transitive dependency of `@modelcontextprotocol/sdk`).
 */
export class ExecutableNotFoundError extends Error {
  constructor(public readonly command: string) {
    super(`Could not resolve executable "${command}" on PATH.`);
    this.name = 'ExecutableNotFoundError';
  }
}

export interface ResolveExecutableOptions {
  /** Overridable for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Overridable for tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolves `command` to an absolute, extensioned executable path on Windows;
 * returns it unchanged everywhere else, and unchanged anywhere it already
 * looks like a path (contains a path separator) rather than a bare command
 * name -- nothing to search for in that case.
 *
 * On Windows: PATH's folders in order, and in each the name with every
 * `PATHEXT` ending in order (the name as it is first, when it already ends in
 * one). Only full paths on PATH count: an empty, relative or `.` entry would
 * be the working folder, which is never looked in.
 *
 * Throws `ExecutableNotFoundError` if there is none (fails closed:
 * callers must not silently fall through to a bare-name spawn that would hit
 * the exact ENOENT trap this function exists to avoid).
 */
export function resolveExecutable(command: string, options: ResolveExecutableOptions = {}): string {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return command;
  if (/[\\/]/.test(command)) return command;
  // Nothing a file can be called, or that names another drive's folder (C:git) or a stream.
  if (command.trim() === '' || /[<>:"|?*\0]/.test(command)) throw new ExecutableNotFoundError(command);

  const env = options.env ?? process.env;
  const extensions = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.trim()).filter((e) => /^\.[^\\/:.]+$/.test(e));
  const named = extensions.some((e) => command.toLowerCase().endsWith(e.toLowerCase()));
  const names = [...(named ? [command] : []), ...extensions.map((e) => command + e.toLowerCase())];
  for (const entry of envValue(env, 'PATH').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(dir)) continue;
    for (const name of names) {
      const file = join(dir, name);
      if (isProgram(file)) return file;
    }
  }
  throw new ExecutableNotFoundError(command);
}

/** A variable whatever the case of its name: Windows has it as `Path`, and only `process.env` itself doesn't mind. */
function envValue(env: NodeJS.ProcessEnv, name: string): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return (key !== undefined && env[key]) || '';
}

function isProgram(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    // A Windows Store program (an app execution alias): it can be run, and not be looked into.
    try {
      return !lstatSync(file).isDirectory();
    } catch {
      return false;
    }
  }
}
