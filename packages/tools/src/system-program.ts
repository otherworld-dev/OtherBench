import { statSync } from 'node:fs';
import { join } from 'node:path/win32';

/**
 * Windows' own programs by full path. Started by its bare name, one is looked for in the folder it is started in before
 * anywhere else, and that is a chat's folder: a `cmd.exe` in a project was run for every command.
 */

/** The Windows folder `env` names, when it is one; else the usual place. */
export function windowsFolder(env: NodeJS.ProcessEnv): string {
  for (const dir of [env['SystemRoot'], env['windir']]) {
    if (!dir || !/^[A-Za-z]:\\[^"<>|?*]+$/.test(dir) || dir.split('\\').includes('..')) continue;
    try {
      if (statSync(join(dir, 'System32', 'kernel32.dll')).isFile()) return dir;
    } catch {
      // Not one.
    }
  }
  return 'C:\\Windows';
}

/** As the server was started: nothing set later (or for a child) has a say. */
const SYSTEM32 = join(windowsFolder(process.env), 'System32');

/** `%SystemRoot%\System32\<name>`, for cmd.exe, taskkill.exe and the like. Windows only. */
export function systemProgram(name: 'cmd.exe' | 'taskkill.exe' | 'tasklist.exe' | 'tar.exe'): string {
  return join(SYSTEM32, name);
}
