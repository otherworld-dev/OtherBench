// A stand-in for `codex app-server`: JSON lines over stdio, no Codex, no network. `node app-server -c ...` runs it
// through the one-line file helpers.ts puts in the start folder. What it does is chosen by FAKE_CODEX (JSON) and by
// the `test/*` requests below.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const options = JSON.parse(process.env.FAKE_CODEX ?? '{}');
if (options.pidFile) writeFileSync(options.pidFile, String(process.pid));
if (options.stderr) process.stderr.write(options.stderr);
if (options.exitAtStart !== undefined) {
  process.exitCode = options.exitAtStart;
} else {
  const received = [];
  const asked = new Map();
  let nextAsk = 1;
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const sleeper = 'setInterval(() => {}, 1000)';

  const answers = {
    initialize: () => ({ userAgent: 'fake/0.0.0', codexHome: process.env.CODEX_HOME, platformFamily: 'windows', platformOs: 'windows' }),
    'model/list': () => ({ data: [], nextCursor: null }),
    'test/received': () => received,
    'test/process': () => ({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }),
    // Writes each piece as its own chunk, base64 so a character can be cut in half.
    'test/write': async ({ pieces }) => {
      for (const piece of pieces) {
        process.stdout.write(Buffer.from(piece, 'base64'));
        await new Promise((r) => setTimeout(r, 30));
      }
      return null;
    },
    'test/ask': ({ id, method, params }) => new Promise((resolve) => {
      const askId = id ?? `ask-${nextAsk++}`;
      asked.set(askId, resolve);
      send({ id: askId, method, params });
    }),
    'test/fail': () => { throw Object.assign(new Error(`refused with Bearer abcdefgh12345678 and ${process.env.OB_TOOLS_TOKEN}`), { data: { sent: 'Bearer abcdefgh12345678' } }); },
    'test/hang': () => new Promise(() => {}),
    'test/exit': ({ code, stderr }) => new Promise(() => process.stderr.write(stderr ?? '', () => process.exit(code))),
    // A child with a child of its own, both holding this process's stdout and stderr open. Detached on Windows, or Node
    // ends them with this process whatever the caller does, which Codex's commands can't count on.
    'test/family': () => new Promise((resolve) => {
      const script = `const c = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { stdio: ['ignore', 'inherit', 'inherit'], detached: process.platform === 'win32', windowsHide: true }); process.send(c.pid); ${sleeper}`;
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], detached: process.platform === 'win32', windowsHide: true });
      child.once('message', (grandchild) => resolve([child.pid, grandchild]));
    }),
  };

  createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line);
    received.push(message);
    if (message.method === undefined) {
      asked.get(message.id)?.(message);
      asked.delete(message.id);
      return;
    }
    if (message.id === undefined || (options.silent && message.method === 'initialize')) return;
    void (async () => {
      try {
        const answer = answers[message.method];
        if (!answer) throw new Error(`no such method ${message.method}`);
        const result = JSON.stringify({ id: message.id, result: await answer(message.params ?? {}) });
        // In one write, so both arrive together.
        process.stdout.write(`${result}\n${message.method === 'initialize' && options.afterInitialize ? options.afterInitialize : ''}`);
      } catch (err) {
        send({ id: message.id, error: { code: -32600, message: err.message, data: err.data } });
      }
    })();
  });
  // A silent one also ignores the end of its input, so only being killed ends it.
  if (options.silent) setInterval(() => {}, 1000);
}
