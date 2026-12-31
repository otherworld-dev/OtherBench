// Regenerates src/protocol from Codex's own type generator, keeping only what this package's source imports from it
// (and what those files import). Usage:
//
//   node packages/engine-codex/scripts/generate-protocol.mjs --codex <full path of codex.exe>
//   node packages/engine-codex/scripts/generate-protocol.mjs --types <folder generate-ts --experimental already wrote>
//
// Changes made to the generated files:
// - ServerNotification keeps only the notifications named in src/requests.ts, or it would bring in 150 more files;
// - `bigint` becomes `number`: the messages are read with JSON.parse, which never makes a bigint;
// - imports end in `.js`, as in the rest of the repo.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(packageDir, 'src');
const out = join(src, 'protocol');

const [flag, value] = process.argv.slice(2);
if ((flag !== '--codex' && flag !== '--types') || !value) {
  console.error('Usage: generate-protocol.mjs --codex <codex.exe> | --types <folder>');
  process.exit(1);
}

let temp = null;
try {
  let from = resolve(value);
  if (flag === '--codex') {
    temp = mkdtempSync(join(tmpdir(), 'codex-types-'));
    from = join(temp, 'types');
    // A home of its own: without one Codex makes ~/.codex.
    const home = join(temp, 'home');
    mkdirSync(home);
    const made = spawnSync(resolve(value), ['app-server', 'generate-ts', '--experimental', '--out', from], { stdio: 'inherit', windowsHide: true, env: { ...process.env, CODEX_HOME: home } });
    if (made.status !== 0) throw new Error(`codex could not generate its types (${made.error?.message ?? `code ${made.status}`})`);
  }
  generate(from);
} finally {
  if (temp) rmSync(temp, { recursive: true, force: true });
}

function generate(from) {
  const roots = new Set();
  for (const file of readdirSync(src).filter((f) => f.endsWith('.ts'))) {
    for (const [, name] of readFileSync(join(src, file), 'utf8').matchAll(/from '\.\/protocol\/([^']+)\.js'/g)) roots.add(name);
  }
  const record = /const NOTIFICATIONS[^{]*\{([^}]*)\}/.exec(readFileSync(join(src, 'requests.ts'), 'utf8'));
  if (!record) throw new Error('src/requests.ts has no NOTIFICATIONS');
  const wanted = [...record[1].matchAll(/^\s*'?([\w/]+)'?: true,$/gm)].map((m) => m[1]);

  const files = new Map();
  const queue = [...roots];
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (files.has(name)) continue;
    let text = readFileSync(join(from, `${name}.ts`), 'utf8');
    if (name === 'ServerNotification') text = onlyNotifications(text, wanted);
    text = text.replace(/\bbigint\b/g, 'number').replace(/(from "\.[^"]+)"/g, '$1.js"');
    files.set(name, text);
    for (const [, path] of text.matchAll(/from "(\.[^"]+)\.js"/g)) queue.push(posix.join(posix.dirname(name), path));
  }

  // Written only once everything was read, so a failure leaves the old files.
  rmSync(out, { recursive: true, force: true });
  for (const [name, text] of files) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, `${name}.ts`), text);
  }
  console.log(`${files.size} files in src/protocol`);
}

/** The union with only `wanted` in it, and only the imports it still uses. */
function onlyNotifications(text, wanted) {
  const members = new Map([...text.matchAll(/\{ "method": "([^"]+)", "params": (\w+) \}/g)].map((m) => [m[1], m]));
  const missing = wanted.filter((method) => !members.has(method));
  if (missing.length > 0) throw new Error(`Codex no longer has the notifications ${missing.join(', ')}`);
  const kept = wanted.map((method) => members.get(method));
  const types = new Set(kept.map((m) => m[2]));
  const head = text.slice(0, text.indexOf('export type ServerNotification')).split('\n').filter((line) => {
    const name = /^import type \{ (\w+) \}/.exec(line)?.[1];
    return name === undefined || types.has(name);
  });
  return `${head.join('\n')}export type ServerNotification = ${kept.map((m) => m[0]).join(' | ')};\n`;
}
