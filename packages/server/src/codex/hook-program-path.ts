import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * What the program is called beside `cli.js` in the desktop app, where this module is part of `cli.js` and
 * scripts/bundle.mjs puts it. No module of this server may have that name: from a checkout the file beside this one
 * would then be taken for the program, and Codex lets every call through when what it asks just ends with exit code 0.
 */
const BUNDLED = './codex-hook-program.js';

/**
 * Where the program is that Codex runs before each call (engine-codex's hook-program.ts), nearest first. From a checkout
 * it is in the package's own `dist`, or, run from the TypeScript as tests are, its source, which Node runs as it is.
 */
export function hookProgramCandidates(moduleUrl: string): string[] {
  const fromSource = /\/src\/codex\/[^/]+\.ts$/.test(new URL(moduleUrl).pathname);
  const inPackage = fromSource ? '../../../engine-codex/src/hook-program.ts' : '../../../engine-codex/dist/hook-program.js';
  return [BUNDLED, inPackage].map((path) => fileURLToPath(new URL(path, moduleUrl)));
}

/** The program's full path. Throws, in words for the user, when it is nowhere: Codex must not run without it. */
export function hookProgramPath(moduleUrl: string = import.meta.url): string {
  const candidates = hookProgramCandidates(moduleUrl);
  const found = candidates.find((path) => existsSync(path));
  if (found === undefined) throw new Error(`Codex can't be used: the program that checks what it does is missing (${candidates[0]}). Install OtherBench again.`);
  return found;
}
