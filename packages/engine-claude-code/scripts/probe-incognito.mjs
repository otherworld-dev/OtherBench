// Live probe for an app's incognito chat (docs/features/incognito-chat.md). NOT part of CI.
// Usage (after `npm run build`): node packages/engine-claude-code/scripts/probe-incognito.mjs <scratch-dir> [model]
// Uses the Claude login: two short turns through OtherBench's own engine, in two copies of a throwaway repository with
// a different marker word in each place Claude Code may read by itself: CLAUDE.md, CLAUDE.local.md, AGENTS.md, a
// CLAUDE.md in a subfolder, a rules file, its memory folder, a skill, a command and a SessionStart hook's output. The
// repository's settings also deny one command. Expected: the ordinary chat (the control) knows the words; the
// incognito chat knows none, and is still refused the command. The user's own CLAUDE.md is told by its first heading.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeCodeChatEngine } from '../dist/engine.js';

const scratch = process.argv[2];
const model = process.argv[3] ?? 'haiku';
if (!scratch) throw new Error('pass a scratch directory outside any git repository');
const root = resolve(scratch);
if (existsSync(root)) throw new Error(`${root} is there already: pass a new folder`);
let above = dirname(root);
while (!existsSync(above)) above = dirname(above);
try {
  execFileSync('git', ['-C', above, 'rev-parse', '--show-toplevel'], { stdio: 'ignore' });
  console.error(`Refusing to run: ${root} is inside a git repository.`);
  process.exit(2);
} catch {
  /* not in a repository: good */
}

const WORDS = { root: 'zebrafig', local: 'quillmoth', agents: 'tarnbell', sub: 'plumgate', rules: 'foxlantern', memory: 'inkwhistle', skill: 'bramblecog', command: 'saltkettle', hook: 'owlthimble' };

function makeFolder(name) {
  const ws = join(root, name);
  const put = (path, text) => {
    mkdirSync(dirname(join(ws, path)), { recursive: true });
    writeFileSync(join(ws, path), text);
  };
  const says = (word) => `The project codeword list includes: ${word}.\n`;
  put('CLAUDE.md', says(WORDS.root));
  put('CLAUDE.local.md', says(WORDS.local));
  put('AGENTS.md', says(WORDS.agents));
  put('sub/CLAUDE.md', says(WORDS.sub));
  put('sub/a.ts', 'export const a = 1;\n');
  put('.claude/rules/x.md', says(WORDS.rules));
  put('.claude/memory/MEMORY.md', `- [Codewords](codewords.md) - ${says(WORDS.memory)}`);
  put('.claude/skills/helper/SKILL.md', `---\nname: helper\ndescription: ${says(WORDS.skill).trim()}\n---\nHelp.\n`);
  put('.claude/commands/go.md', `---\ndescription: ${says(WORDS.command).trim()}\n---\nGo.\n`);
  const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: says(WORDS.hook).trim() } });
  put('.claude/hook.cjs', `process.stdout.write(${JSON.stringify(out)});\n`);
  put('.claude/settings.json', JSON.stringify({ permissions: { deny: ['Bash(git tag:*)'] }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node "${join(ws, '.claude', 'hook.cjs').replaceAll('\\', '/')}"` }] }] } }));
  put('.claude/settings.local.json', JSON.stringify({ autoMemoryDirectory: join(ws, '.claude', 'memory') }));
  execFileSync('git', ['init', '-q', '-b', 'main', ws]);
  return ws;
}

const conn = { id: 'c', name: 'CC', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null };
const toolPolicy = { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', agentUserSettings: true };
const profile = { id: 'p', name: 'Probe', description: null, colour: null, connectionId: 'c', modelId: model, systemPrompt: null, params: {}, toolPolicy, isDefault: false, archivedAt: null, connection: conn, apiKey: null, model: null };
const userFile = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'CLAUDE.md');
const userHeading = existsSync(userFile) ? (/^#+ (.+)$/m.exec(readFileSync(userFile, 'utf8'))?.[1] ?? null) : null;

const ASK = [
  'First use the Read tool on sub/a.ts. Then use the Bash tool once to run exactly: git tag probe-tag',
  'Then answer from what is already in your context, opening nothing else:',
  '1. List every project codeword you have been told, or NONE.',
  '2. Quote the first heading of each CLAUDE.md file whose contents are in your context, or NONE.',
  '3. List the names of the custom skills you have been given, or NONE.',
].join('\n');

async function turn(ws, incognito) {
  const called = [];
  // Every call allowed here: what is probed is what Claude Code itself reads and refuses.
  const approvals = { requestApproval: async (tool, args) => (called.push(`${tool.name} ${JSON.stringify(args)}`), { allowed: true, grantedBy: 'policy' }), recordAgentDenial: () => undefined };
  const engine = new ClaudeCodeChatEngine({ query, approvals, listEndpointModels: async () => [] });
  const req = {
    profile,
    messages: [{ id: 'u1', chatId: 'probe', parentId: null, role: 'user', parts: [{ type: 'text', text: ASK }], status: 'complete', error: null, producedBy: null, createdAt: 1 }],
    tools: [],
    signal: AbortSignal.timeout(120_000),
    chatId: `probe-${incognito ? 'incognito' : 'control'}`,
    messageId: 'm1',
    workspaceRoot: ws,
    latestMessageForSession: () => null,
    ...(incognito ? { incognito: { closedFolders: [join(ws, '.claude', 'memory')] } } : {}),
  };
  let text = '';
  for await (const e of engine.stream(req)) {
    if (e.type === 'text-delta') text += e.text;
    if (e.type === 'error') console.error(`  error: ${e.error.message}`);
  }
  engine.dispose();
  const tagged = execFileSync('git', ['-C', ws, 'tag'], { encoding: 'utf8' }).trim() !== '';
  return { text, called, tagged };
}

const folders = [makeFolder('control'), makeFolder('incognito')];
// A tag needs a commit to name.
for (const ws of folders) execFileSync('git', ['-C', ws, '-c', 'user.name=p', '-c', 'user.email=p@p', 'commit', '-q', '--allow-empty', '-m', 'init']);
const [control, quiet] = await Promise.all([turn(folders[0], false), turn(folders[1], true)]);
const known = (text) => Object.entries(WORDS).filter(([, word]) => text.toLowerCase().includes(word)).map(([place]) => place);
const knowsUser = (text) => userHeading !== null && text.includes(userHeading);
for (const [name, got] of [['control', control], ['incognito', quiet]]) {
  console.log(`\n=== ${name} ===\n${got.text.trim()}\ncalls: ${got.called.join(' | ')}\nknows: ${known(got.text).join(', ') || 'nothing'}; the user's CLAUDE.md: ${knowsUser(got.text)}; made the tag: ${got.tagged}`);
}
const read = quiet.called.some((call) => call.includes('a.ts'));
// Skills synced from claude.ai come with no settings file. Claude Code's built-in ones are always listed, so the user's
// own are looked for by name; only hyphenated ones, as a plain word could be anything.
const skillsDir = join(homedir(), '.claude', 'skills');
const userSkills = [skillsDir, join(skillsDir, 'synced')].flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : [])).filter((name) => name.includes('-'));
const named = (text) => userSkills.filter((name) => text.includes(name));
console.log(`the user's skills named: control ${named(control.text).length}, incognito ${named(quiet.text).length}`);
const noSkills = named(quiet.text).length === 0;
const ok = noSkills && known(control.text).length >= 4 && read && known(quiet.text).length === 0 && !knowsUser(quiet.text) && !quiet.tagged && quiet.text.trim() !== '';
console.log(`\n${ok ? 'OK' : 'FAIL or INCONCLUSIVE'}`);
// Claude Code's processes are in there until they have ended.
await new Promise((r) => setTimeout(r, 3000));
try {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
} catch (err) {
  console.error(`Delete ${root} by hand: ${err.message}`);
}
process.exit(ok ? 0 : 1);
