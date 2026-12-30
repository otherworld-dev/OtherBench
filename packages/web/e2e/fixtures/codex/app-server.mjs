// A stand-in for Codex: `codex app-server` as OtherBench starts it, with no OpenAI behind it. install.mjs makes a
// `codex.exe` that is Node, and puts a one-line file called `app-server` in the folder it starts in, which runs this.
//
// What it does of its own is what OtherBench has to hold in check: it asks the hook program it was given, by the very
// command line in its settings and through PowerShell as Codex does, and runs the command only when that lets it. It
// also gets its sign-in from the token program. It writes down every request it is sent, but never the sign-in.
//
// The last message says what it does: `#run <command>` runs one, `#wait` goes on until it is stopped, and anything
// else is answered.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export function runFakeCodex({ log }) {
  const note = (what) => appendFileSync(log, `${JSON.stringify(what)}\n`);
  const settings = process.argv.slice(2).filter((arg) => arg !== '-c');
  const setting = (name) => settings.find((entry) => entry.startsWith(`${name}=`)) ?? '';
  const text = (entry, key) => JSON.parse(new RegExp(`"${key}"=("(?:[^"\\\\]|\\\\.)*")`).exec(entry)?.[1] ?? '""');
  const hookCommand = text(setting('hooks.PreToolUse'), 'command');
  const provider = setting('model_providers.openai_chatgpt_plan');
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const threadsFile = join(process.env.CODEX_HOME, 'fake-threads.json');
  const threads = () => (existsSync(threadsFile) ? JSON.parse(readFileSync(threadsFile, 'utf8')) : []);

  note({ started: { pid: process.pid, cwd: process.cwd(), home: process.env.CODEX_HOME, env: Object.keys(process.env).sort(), settings } });

  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const say = (method, params) => send({ method, params });
  let stop = () => {};

  const run = (command, args, input = '') =>
    new Promise((resolve) => {
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.stdin.on('error', () => {});
      child.stdin.end(input);
      child.on('error', (error) => resolve({ code: null, out, err: String(error) }));
      child.on('close', (code) => resolve({ code, out, err }));
    });
  const inPowerShell = (command, input) => run(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], input);

  async function command(threadId, turnId, line) {
    const id = `call_${randomUUID()}`;
    const cwd = process.cwd();
    const asked = { hook_event_name: 'PreToolUse', session_id: threadId, turn_id: turnId, tool_use_id: id, tool_name: 'Bash', tool_input: { command: line }, cwd };
    const { code, out, err } = await inPowerShell(hookCommand, JSON.stringify(asked));
    let deny = null;
    if (code === 2) deny = err.trim() || 'blocked';
    else if (out.trim()) deny = JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
    note({ hook: { command: line, code, deny } });
    const status = deny === null ? 'completed' : 'blocked';
    say('hook/completed', { threadId, turnId, run: { id: `pre-tool-use:0:config.toml:${id}`, eventName: 'preToolUse', status, entries: deny === null ? [] : [{ kind: 'feedback', text: deny }] } });
    if (deny !== null) return `Codex was refused: ${deny}`;
    const item = { type: 'commandExecution', id, command: `"${powershell}" -NoProfile -Command '${line}'`, cwd, status: 'inProgress', aggregatedOutput: null, exitCode: null };
    say('item/started', { threadId, turnId, item });
    const done = await inPowerShell(line);
    say('item/completed', { threadId, turnId, item: { ...item, status: 'completed', aggregatedOutput: done.out, exitCode: done.code } });
    return 'Codex ran the command.';
  }

  async function turn(threadId, turnId, input) {
    say('turn/started', { threadId, turnId, turn: { id: turnId } });
    const auth = await run(text(provider, 'command'), JSON.parse(`[${/"args"=\[(.*?)\]/.exec(provider)[1]}]`));
    note({ signIn: { code: auth.code, given: auth.out.length > 0 } });
    const end = (status) => say('turn/completed', { threadId, turnId, turn: { id: turnId, status, error: null } });
    // OtherBench's own remarks come after the message, each in brackets.
    const asked = input.findLast((one) => one.type === 'text').text.split('\n').findLast((line) => line.trim() !== '' && !line.startsWith('('));
    if (asked === '#wait') {
      stop = () => end('interrupted');
      return;
    }
    const answer = asked.startsWith('#run ') ? await command(threadId, turnId, asked.slice('#run '.length)) : `Codex answered: ${asked}`;
    say('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: randomUUID(), text: answer, delivery: null, questions: null } });
    end('completed');
  }

  const limits = (id) => ({ thread: { id }, cwd: process.cwd(), activePermissionProfile: { id: 'otherbench', extends: ':read-only' }, approvalPolicy: 'on-request', approvalsReviewer: 'user', instructionSources: [] });
  const model = { id: 'gpt-fake', model: 'gpt-fake', displayName: 'GPT Fake', hidden: false, inputModalities: ['text', 'image'], supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: '' }], defaultReasoningEffort: 'medium' };
  const answers = {
    initialize: () => ({ userAgent: 'fake/0.0.0', codexHome: process.env.CODEX_HOME, platformFamily: 'windows', platformOs: 'windows' }),
    'windowsSandbox/readiness': () => ({ status: 'ready' }),
    'hooks/list': () => ({ data: [{ errors: [], hooks: [{ key: 'k', currentHash: 'h', handlerType: 'command', eventName: 'preToolUse', matcher: '*', async: false, command: hookCommand, enabled: true, timeoutSec: 3600, trustStatus: 'trusted' }] }] }),
    'model/list': () => ({ data: [model], nextCursor: null }),
    'thread/start': () => {
      const id = `thread-${randomUUID()}`;
      writeFileSync(threadsFile, JSON.stringify([...threads(), id]));
      return limits(id);
    },
    'thread/resume': ({ threadId }) => {
      if (!threads().includes(threadId)) throw new Error(`no rollout found for thread id ${threadId}`);
      return limits(threadId);
    },
    'thread/inject_items': () => ({}),
    'thread/backgroundTerminals/clean': () => ({}),
    'turn/interrupt': () => {
      stop();
      return {};
    },
    'turn/start': ({ threadId, input }) => {
      const id = `turn-${randomUUID()}`;
      setTimeout(() => void turn(threadId, id, input), 20);
      return { turn: { id } };
    },
  };

  createInterface({ input: process.stdin })
    .on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined || method === undefined) return;
      note({ request: { method, params } });
      try {
        if (!answers[method]) throw new Error(`no such method ${method}`);
        send({ id, result: answers[method](params ?? {}) });
      } catch (err) {
        send({ id, error: { code: -32600, message: err.message } });
      }
    })
    .on('close', () => process.exit(0));
}
