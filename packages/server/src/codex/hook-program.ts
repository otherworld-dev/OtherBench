import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Where the program is that Codex runs before each call (engine-codex's hook-program.ts), nearest first. In the desktop
 * app this module is part of `cli.js` and scripts/bundle.mjs puts `hook-program.js` beside it. From a checkout it is in
 * the package's own `dist`, or, run from the TypeScript as tests are, its source, which Node runs as it is.
 */
export function hookProgramCandidates(moduleUrl: string): string[] {
  const fromSource = /\/src\/codex\/[^/]+\.ts$/.test(new URL(moduleUrl).pathname);
  const inPackage = fromSource ? '../../../engine-codex/src/hook-program.ts' : '../../../engine-codex/dist/hook-program.js';
  return ['./hook-program.js', inPackage].map((path) => fileURLToPath(new URL(path, moduleUrl)));
}

/** The program's full path. When it is nowhere, the first place it should be: the engine then refuses to run, naming it. */
export function hookProgramPath(moduleUrl: string = import.meta.url): string {
  const candidates = hookProgramCandidates(moduleUrl);
  return candidates.find((path) => existsSync(path)) ?? candidates[0]!;
}
