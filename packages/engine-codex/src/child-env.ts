import { isServerOnlyEnvVar } from '@otherbench/core/domain/child-env.js';

/**
 * What Codex gets from OtherBench's own environment: only what programs need to run. Anything else (a key of the
 * user's, a Claude Code session OtherBench was started from) stays out, since the commands Codex runs could read it.
 * No name starting CLAUDE, ANTHROPIC, OTHERBENCH, OPENAI or CODEX may ever be listed. Proxy settings aren't either:
 * their addresses can hold a password.
 */
const INHERITED: ReadonlySet<string> = new Set([
  // Windows
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATH', 'PATHEXT', 'PSMODULEPATH', 'OS',
  'TEMP', 'TMP', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'PUBLIC',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'COMMONPROGRAMFILES(X86)', 'COMMONPROGRAMW6432',
  'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'LOGONSERVER', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
  // Elsewhere
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
]);

/**
 * The environment of one Codex: the names above from `inherited`, then `given`, then CODEX_HOME, which is always
 * `home` (without it Codex makes `~/.codex`). Names are matched in any letter case, as Windows treats them.
 */
export function codexEnv(inherited: Readonly<Record<string, string | undefined>>, given: Readonly<Record<string, string>>, home: string): Record<string, string> {
  const env = new Map<string, [name: string, value: string]>();
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && INHERITED.has(name.toUpperCase())) env.set(name.toUpperCase(), [name, value]);
  }
  for (const [name, value] of Object.entries(given)) {
    if (!isServerOnlyEnvVar(name)) env.set(name.toUpperCase(), [name, value]);
  }
  env.set('CODEX_HOME', ['CODEX_HOME', home]);
  return Object.fromEntries(env.values());
}
