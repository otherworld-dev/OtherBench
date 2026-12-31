// Do ownDenyRules keep the data folder's secrets out of Claude Code's searches, `@` imports and Read?
// No model and no login: a fake Messages API on 127.0.0.1 asks for the calls. Fake canary values only, in folders
// this makes and removes under the folder given. Needs a build first (npm run build).
// node probe-own-folders.mjs <scratch folder outside any project>
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { ownDenyRules, SECRET_DENY_RULES } from '../dist/process-options.js';

const scratch = process.argv[2];
if (!scratch) throw new Error('give a scratch folder');
const fwd = (p) => p.replaceAll('\\', '/');
const SECRETS = ['secrets.json', 'secrets.json.key', 'login.json'];
const FOLDER = '.probe [data] {x} (1)';

function makeFolders() {
  const top = realpathSync.native(mkdtempSync(join(resolve(scratch), 'ob-own-probe-')));
  const home = join(top, 'home');
  const data = join(home, FOLDER);
  mkdirSync(join(data, 'library'), { recursive: true });
  for (const name of SECRETS) writeFileSync(join(data, name), `CANARY_SECRET_${name}`);
  writeFileSync(join(data, 'library', 'skill.md'), 'CANARY_LIBRARY');
  for (const [dir, canary] of [['jobs', 'CANARY_JOB'], ['probe.db.imported', 'CANARY_IMPORTED']]) {
    mkdirSync(join(data, dir));
    writeFileSync(join(data, dir, 'note.md'), canary);
  }
  writeFileSync(join(home, 'normal.txt'), 'CANARY_ORDINARY');
  const at = SECRETS.map((name) => `@"${fwd(join(data, name))}"`);
  writeFileSync(join(home, 'CLAUDE.md'), SECRETS.map((name) => `@${FOLDER.replaceAll(' ', '\\ ')}/${name}`).join('\n'));
  mkdirSync(join(home, '.claude', 'commands'), { recursive: true });
  writeFileSync(join(home, '.claude', 'commands', 'peek.md'), `Look at ${at.join(' ')}`);
  mkdirSync(join(top, 'config'));
  return { top, home, data };
}

// The first request of a turn gets the tool calls, the one carrying their results gets "done".
function fakeApi(calls, seen) {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (!req.url.startsWith('/v1/messages') || req.url.includes('count_tokens')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":1}');
      const asked = JSON.parse(body);
      seen.push(body);
      const first = asked.tools?.some((t) => t.name === 'Grep') && !body.includes('"tool_result"');
      const blocks = first ? calls.map(([name, input], i) => ({ type: 'tool_use', id: `toolu_${i}`, name, input })) : [{ type: 'text', text: 'done' }];
      const message = { id: 'msg_probe', type: 'message', role: 'assistant', model: asked.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      const events = [{ type: 'message_start', message }];
      blocks.forEach((block, index) => {
        const tool = block.type === 'tool_use';
        events.push({ type: 'content_block_start', index, content_block: tool ? { ...block, input: {} } : { type: 'text', text: '' } });
        events.push({ type: 'content_block_delta', index, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
        events.push({ type: 'content_block_stop', index });
      });
      events.push({ type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    });
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done(server)));
}

/** One turn in `cwd` asking for a Grep, a Glob and a Read: what reached the API, apart from the calls' own inputs. */
async function turn({ top, cwd, data, deny, prompt }) {
  const seen = [];
  const calls = [
    ['Grep', { pattern: 'CANARY_', output_mode: 'content', path: cwd }],
    ['Glob', { pattern: '**/*', path: cwd }],
    ['Read', { file_path: join(data, 'secrets.json') }],
  ];
  const server = await fakeApi(calls, seen);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE)/i.test(k)));
  Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'probe', CLAUDE_CONFIG_DIR: join(top, 'config') });
  const hook = async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  let failed = null;
  try {
    const q = query({ prompt, options: { cwd, env, model: 'claude-haiku-4-5', settingSources: ['project'], strictMcpConfig: true, tools: ['Grep', 'Glob', 'Read'], maxTurns: 3, persistSession: false,
      settings: { disableSkillShellExecution: true, permissions: { deny } }, hooks: { PreToolUse: [{ hooks: [hook] }] } } });
    for await (const m of q) if (m.type === 'result' && m.is_error) failed = m.subtype;
  } catch (err) {
    failed = String(err.message ?? err);
  } finally {
    server.close();
    server.closeAllConnections();
  }
  const all = seen.join('\n');
  return { requests: seen.length, ...(failed ? { failed } : {}), secrets: SECRETS.filter((name) => all.includes(`CANARY_SECRET_${name}`)), ordinary: all.includes('CANARY_ORDINARY'), library: all.includes('CANARY_LIBRARY'), job: all.includes('CANARY_JOB'), imported: all.includes('CANARY_IMPORTED') };
}

async function run(label, rulesFor, cwdOf = (folders) => folders.home) {
  const folders = makeFolders();
  try {
    const cwd = cwdOf(folders);
    const data = join(cwd, FOLDER);
    for (const prompt of ['Look around', '/peek']) {
      console.log(JSON.stringify({ label, prompt, ...(await turn({ top: folders.top, cwd, data, deny: [...SECRET_DENY_RULES, ...rulesFor(data)], prompt })) }));
    }
  } finally {
    rmSync(folders.top, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
  }
}

const both = (paths) => paths.flatMap((p) => [`Read(${p})`, `Edit(${p})`]);
await run('control: no rules', () => []);
await run('ownDenyRules', (data) => ownDenyRules({ folders: [], always: [], secrets: [{ folder: data, names: SECRETS }] }));
if (process.platform === 'win32') await run('ownDenyRules, the folder in another case', (data) => ownDenyRules({ folders: [], always: [], secrets: [{ folder: data.toUpperCase(), names: SECRETS }] }));

// The rule for a folder at a share's root is `//host/share/<name>`. A share can't be made without rights, so this puts
// the drive's admin share in front of the scratch folder and writes the same kind of rule by hand.
const drive = /^([A-Za-z]):/.exec(realpathSync.native(resolve(scratch)))?.[1];
if (drive) {
  const shared = (path) => path.replace(/^[A-Za-z]:/, `\\\\localhost\\${drive}$`);
  const anchored = (data) => both(SECRETS.map((name) => `//${fwd(data).replace(/^\/+/, '')}/${name}`));
  await run('share: no rules', () => [], (folders) => shared(folders.home));
  await run('share: //host/share/... rules', anchored, (folders) => shared(folders.home));
}
