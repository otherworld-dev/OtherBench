/**
 * The program Codex runs for OtherBench. It is one file of its own, run by OtherBench's Node, so it uses nothing but
 * Node's built-in modules and only TypeScript that can be stripped away.
 *
 *   node hook-program.js hook    before each call Codex makes: asks OtherBench whether it may run (hook-server.ts)
 *   node hook-program.js token   when Codex needs its sign-in: prints the token, and nothing else
 *
 * Where to ask, and the secret that lets it, are in the file HELPER_FILE_ENV names.
 *
 * Codex lets a call THROUGH when its hook fails in any way but one: exit code 2 blocks, and so does a printed "deny".
 * A crash, exit code 1, odd output and a timeout all let it run. So this exits 2 for everything but a clear yes, and
 * gives up before Codex would.
 */
import { readFileSync, writeSync } from 'node:fs';
import { request } from 'node:http';

/** Not imported from hook-server.ts, which has the same: this file stands alone. */
const HELPER_FILE_ENV = 'OTHERBENCH_HELPER_FILE';
const MAX_INPUT_BYTES = 20 * 1024 * 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;

const mode = process.argv[2];
const FAILED = mode === 'token' ? 1 : 2;
process.exitCode = FAILED;

function fail(why: string): never {
  try {
    writeSync(2, `OtherBench could not ${mode === 'token' ? 'give the sign-in' : 'check this call, so it was not run'}: ${why}\n`);
  } catch {
    // The exit code says it.
  }
  process.exit(FAILED);
}

process.on('uncaughtException', () => fail('something went wrong.'));
process.on('unhandledRejection', () => fail('something went wrong.'));

interface Where {
  port: number;
  secret: string;
  /** How long to wait for each kind of answer, in milliseconds. */
  hookMs: number;
  tokenMs: number;
}

function readWhere(): Where {
  let where: Partial<Where>;
  try {
    where = JSON.parse(readFileSync(process.env[HELPER_FILE_ENV] ?? '', 'utf8')) as Partial<Where>;
  } catch {
    return fail('it was not told where to ask.');
  }
  const { port, secret, hookMs, tokenMs } = where;
  if (typeof port !== 'number' || typeof secret !== 'string' || typeof hookMs !== 'number' || typeof tokenMs !== 'number') return fail('it was not told where to ask.');
  return { port, secret, hookMs, tokenMs };
}

async function readInput(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) fail('the call is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The answer's text, only when OtherBench answered 200 and to the end. */
function ask(where: Where, body: Buffer): Promise<string> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port: where.port, path: `/${mode}`, method: 'POST', agent: false, headers: { 'x-otherbench-secret': where.secret, 'content-type': 'application/json', 'content-length': body.length } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_ANSWER_BYTES) fail('its answer was too long.');
        chunks.push(chunk);
      });
      res.on('error', () => fail('its answer was cut off.'));
      res.on('end', () => {
        if (!res.complete) fail('its answer was cut off.');
        if (res.statusCode !== 200) fail(`it answered ${res.statusCode}.`);
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    req.on('error', () => fail('OtherBench did not answer.'));
    req.end(body);
  });
}

/** Writes all of it before the program ends, which `process.stdout` doesn't promise for a pipe. */
function print(text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at);
}

async function main(): Promise<void> {
  if (mode !== 'hook' && mode !== 'token') fail('it was started wrongly.');
  const where = readWhere();
  setTimeout(() => fail('no answer came in time.'), mode === 'hook' ? where.hookMs : where.tokenMs);

  if (mode === 'token') {
    const token = await ask(where, Buffer.alloc(0));
    if (!/^[\x21-\x7e]+$/.test(token)) fail('it is not signed in.');
    print(token);
    process.exit(0);
  }

  const answer: unknown = JSON.parse(await ask(where, await readInput()));
  if (typeof answer !== 'object' || answer === null) fail('its answer made no sense.');
  const { allow, deny } = answer as { allow?: unknown; deny?: unknown };
  if (allow === true && deny === undefined) process.exit(0);
  if (typeof deny !== 'string') fail('its answer made no sense.');
  // Codex needs a reason, and passes it on to the model.
  const output = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny || 'OtherBench refused this call.' } });
  // Escaped, since PowerShell stands between this and Codex and may read it in another encoding.
  print(output.replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
  process.exit(0);
}

void main();
