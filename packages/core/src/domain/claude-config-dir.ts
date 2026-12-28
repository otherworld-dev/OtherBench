import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** The Claude config folder: `CLAUDE_CONFIG_DIR`, or `.claude` in the home folder. */
export function claudeConfigDir(env: NodeJS.ProcessEnv, home: string = homedir()): string {
  // A relative CLAUDE_CONFIG_DIR would resolve against the server's working folder, not Claude Code's: ignored.
  const set = env['CLAUDE_CONFIG_DIR']?.trim();
  return set && isAbsolute(set) ? set : join(home, '.claude');
}
