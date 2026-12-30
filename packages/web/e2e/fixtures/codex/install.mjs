// Puts the stand-in for Codex (app-server.mjs) where OtherBench looks for the real one. Nothing is downloaded.
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const PROGRAM = new URL('./app-server.mjs', import.meta.url).href;

/** Makes `<folder>\codex-<version>` as an install does, with Node as its codex.exe. */
export function installFakeCodex(folder, { version, integrity }) {
  const target = join(folder, `codex-${version}`);
  const exe = join(target, 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
  mkdirSync(dirname(exe), { recursive: true });
  try {
    linkSync(process.execPath, exe);
  } catch {
    copyFileSync(process.execPath, exe);
  }
  writeFileSync(join(target, '.otherbench-codex.json'), JSON.stringify({ version, integrity }));
  return exe;
}

/** `codex app-server` started in `cwd` is then the stand-in, which writes to `log`. */
export function fakeCodexStartsIn(cwd, log) {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'app-server'), `import(${JSON.stringify(PROGRAM)}).then(({ runFakeCodex }) => runFakeCodex(${JSON.stringify({ log })}));\n`);
}

/** What it wrote so far: one of `started`, `request`, `hook` or `signIn` in each. */
export function readFakeCodex(log) {
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}
