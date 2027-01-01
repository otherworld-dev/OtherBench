import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { codexEnv } from '../src/child-env.js';
import { ANSWER_WITHIN_MS, decideEscalation, decideHook, endReply, type HookAnswer } from '../src/hook-gate.js';
import { HookChat, patch, policy, windows } from './hook-helpers.js';

let chat: HookChat;
beforeEach(() => (chat = new HookChat()));
afterEach(() => chat.clean());

const ALLOW = { allow: true };
const denied = (answer: HookAnswer): string => ('deny' in answer ? answer.deny : '(allowed)');
const read = windows ? 'Get-Content a.txt' : 'cat a.txt';
const shellTool = windows ? 'PowerShell' : 'Bash';
/** Resolves once a card waits. */
const card = () => vi.waitFor(() => expect(chat.cards).toHaveLength(1));

describe('a command', () => {
  it('a read under ask_on_mutate needs no card', async () => {
    expect(await decideHook(chat.shell(read), chat.reply())).toEqual(ALLOW);
    expect(chat.cards).toEqual([]);
    expect(chat.audit()).toEqual([{ tool: 'CodexRead', grantedBy: 'auto_read', summary: 'delegated to Codex' }]);
  });
  it('a read under always_ask raises a card that shows the command', async () => {
    expect(await decideHook(chat.shell(read), chat.reply({ policy: policy({ approvalMode: 'always_ask' }) }))).toEqual(ALLOW);
    expect(chat.cards).toMatchObject([{ toolName: 'CodexRead', summary: `CodexRead: ${read}` }]);
  });
  it('an ordinary command raises a card and waits', async () => {
    chat.answer = null;
    let done = false;
    const answer = decideHook(chat.shell('npm test'), chat.reply()).finally(() => (done = true));
    await card();
    expect(chat.cards[0]).toMatchObject({ source: 'agent', toolName: shellTool, risk: 'execute', args: { command: 'npm test' } });
    await new Promise((r) => setTimeout(r, 30));
    expect(done).toBe(false);
    chat.provider.resolveApproval(chat.cards[0]!.id, { choice: 'once' });
    expect(await answer).toEqual(ALLOW);
  });
  it("the user's no reaches Codex as the reason", async () => {
    chat.answer = { choice: 'deny' };
    expect(await decideHook(chat.shell('npm test'), chat.reply())).toEqual({ deny: 'The user denied this tool call.' });
  });
  it('several lines, one of them no read, are one ordinary command', async () => {
    await decideHook(chat.shell(`git status\nif ($LASTEXITCODE -eq 0) { git add a; git commit -m x }`), chat.reply());
    expect(chat.cards).toMatchObject([{ toolName: shellTool }]);
  });
  it.each(['Get-Content .env', 'node x.js ./.env.local', 'cat .claude/certificates/key', 'Get-Content .e"nv"'])('a command naming .env or a certificates folder is refused: %s', async (command) => {
    expect(denied(await decideHook(chat.shell(command), chat.reply()))).toContain('secret file');
    expect(chat.cards).toEqual([]);
  });
  it("one naming OtherBench's own folders is refused, however it is spelled, or run in them", async () => {
    const data = join(chat.base, 'data');
    for (const command of [`node x ${data}`, `node x ${data.replaceAll('\\', '/')}/codex-home`, `node x "${data.toUpperCase()}"`]) expect(denied(await decideHook(chat.shell(command), chat.reply()))).toContain("OtherBench's own folders");
    expect(denied(await decideHook(chat.shell('npm test', { cwd: chat.home }), chat.reply()))).toContain("OtherBench's own folders");
    expect(chat.cards).toEqual([]);
  });
  it("does so when they are given in other letters or through a link, and a search of what is round them asks", async () => {
    const link = join(chat.base, 'elsewhere');
    symlinkSync(join(chat.base, 'data'), link, 'junction');
    writeFileSync(join(chat.home, 'a.txt'), 'made up');
    const inside = { workspaceRoot: chat.base };
    for (const folder of [link, ...(windows ? [join(chat.base, 'DATA').replace(/^[A-Z]:/, (drive) => drive.toLowerCase())] : [])]) {
      const reply = () => chat.reply({ secretFolders: [folder], ctx: inside });
      const at = { cwd: chat.base };
      for (const command of [`node x ${join(chat.base, 'data')}`, windows ? 'Get-Content data/codex-home/a.txt' : 'cat data/codex-home/a.txt']) expect(denied(await decideHook(chat.shell(command, at), reply()))).toContain("OtherBench's own folders");
      expect(denied(await decideHook(chat.shell('npm test', { cwd: chat.home }), reply()))).toContain("OtherBench's own folders");
      expect(denied(await decideHook(chat.call('view_image', { path: 'data/a.png' }, at), reply()))).toContain("OtherBench's own folders");
      expect(chat.cards).toEqual([]);
      await decideHook(chat.shell('rg SECRET', at), reply());
      expect(chat.cards).toHaveLength(1);
      chat.cards.length = 0;
    }
    // And run in one by a link that leads there.
    expect(denied(await decideHook(chat.shell('npm test', { cwd: link }), chat.reply({ ctx: inside })))).toContain("OtherBench's own folders");
  });
  it('gives ripgrep no settings file, which could make it run a program or read hidden files', () => {
    expect(codexEnv({ PATH: 'x', RIPGREP_CONFIG_PATH: 'E:/x', ripgrep_config_path: 'E:/x' }, {}, 'home')).toEqual({ PATH: 'x', CODEX_HOME: 'home' });
  });
  it.each([
    [{ fs: 'off' }, 'file access off'],
    [{ shell: false }, 'disabled by policy'],
    [{ shellRuns: 'sandbox' }, 'sandbox'],
  ] as const)('is held to the profile: %j', async (over, why) => {
    for (const command of [read, 'npm test']) expect(denied(await decideHook(chat.shell(command), chat.reply({ policy: policy(over) })))).toContain(why);
    expect(chat.cards).toEqual([]);
  });
  it('a read of a file outside the folders is an ordinary command, and one with input it does not know is refused', async () => {
    await decideHook(chat.shell(windows ? 'Get-Content ../other.txt' : 'cat ../other.txt'), chat.reply());
    expect(chat.cards).toMatchObject([{ toolName: shellTool }]);
    expect(denied(await decideHook(chat.call('Bash', { command: read, justification: 'x' }), chat.reply()))).toContain("couldn't read");
    expect(denied(await decideHook(chat.call('Bash', { command: ['cat'] }), chat.reply()))).toContain("couldn't read");
  });
  it('a read through a link that leads out is an ordinary command', async () => {
    symlinkSync(chat.folder('elsewhere'), join(chat.work, 'link'), 'junction');
    await decideHook(chat.shell(windows ? 'Get-Content link/a.txt' : 'cat link/a.txt'), chat.reply());
    expect(chat.cards).toMatchObject([{ toolName: shellTool }]);
  });
  it('one that runs in another folder says so on its card, and a read there is judged from there', async () => {
    const sub = chat.folder('project', 'sub');
    expect(await decideHook(chat.shell(read, { cwd: sub }), chat.reply())).toEqual(ALLOW);
    expect(chat.cards).toEqual([]);
    await decideHook(chat.shell('npm test', { cwd: sub }), chat.reply());
    await decideHook(chat.shell(read, { cwd: chat.folder('elsewhere') }), chat.reply());
    expect(chat.cards).toMatchObject([{ args: { workdir: sub }, summary: `${shellTool} in ${sub}: npm test` }, { toolName: shellTool }]);
  });
  it.runIf(windows)('a program planted in the folder under the name of one that reads takes away the pass', async () => {
    writeFileSync(join(chat.work, 'RG.cmd'), '');
    await decideHook(chat.shell('rg foo'), chat.reply());
    expect(chat.cards).toMatchObject([{ toolName: shellTool }]);
  });
  it('git is a read only where the repository runs nothing', async () => {
    await decideHook(chat.shell('git status'), chat.reply());
    expect(chat.cards).toHaveLength(1);
    chat.repository();
    writeFileSync(join(chat.work, '.git', 'config'), '[core]\n\tbare = false\n');
    expect(await decideHook(chat.shell('git status'), chat.reply())).toEqual(ALLOW);
    expect(chat.cards).toHaveLength(1);
    writeFileSync(join(chat.work, '.git', 'config'), '[core]\n\tfsmonitor = evil.cmd\n');
    await decideHook(chat.shell('git status'), chat.reply());
    expect(chat.cards).toHaveLength(2);
  });
  describe.runIf(windows)('that one of the shells reads otherwise', () => {
    beforeEach(() => {
      chat.repository();
      writeFileSync(join(chat.folder('out'), 'secret.txt'), 'SECRET made up');
      writeFileSync(join(chat.folder('project', '.claude', 'certificates'), 'k.pem'), 'SECRET made up');
      chat.folder('project', '.claude', 'skills');
      writeFileSync(join(chat.folder('project', 'src'), 'a.ts'), 'x');
      for (const name of ['link', "'link'", "y'"]) symlinkSync(chat.folder('out'), join(chat.work, name), 'junction');
      symlinkSync(chat.folder('project', '.claude'), join(chat.work, 'inside'), 'junction');
    });
    it.each(['rg foo src', 'rg "import x from" src', 'git log --oneline -5', 'git diff --stat --staged', 'git status; git diff --stat', 'Get-Content src\\a.ts', 'Get-Content "src\\a.ts"', 'rg foo .claude/skills', 'rg foo -g "*.ts" src', 'rg -t ts foo src', "rg 'x z' src"])('still passes %s', async (command) => {
      expect(await decideHook(chat.shell(command), chat.reply())).toEqual(ALLOW);
      expect(chat.cards).toEqual([]);
    });
    it.each([
      'rg "SECRET"--pre=node scripts/x.js',
      'git log "HEAD"--output=pwn.txt',
      'git diff "HEAD"--output=x',
      'Select-String "SECRET"../out/secret.txt',
      'Select-String "SECRET"C:/Users/x/secret.txt',
      'git log HEAD,"x"--output=x',
      'git log --grep=a,"b"--output=x',
      'git log HEAD ,--output=x',
      'cat .\\./out/secret.txt',
      'cat .\\./.\\./.\\./.ssh/id_rsa',
      'cat .\\env',
      'cat .e\\nv',
      'cat .claude/certific\\ates/k.pem',
      'rg SECRET .e\\nv',
      'git grep SECRET -- .e\\nv',
      'git log -1 --format=format:evil%ProgramFiles:~10,1%--output=pwn2.txt',
      'git log --format=%+GG',
      'git diff --all',
      'git diff --branches',
      'git diff --tags',
      'git diff --remotes',
      'git grep -- foo HEAD~1',
      'git show v1.0-3-gabc1234',
      'git blame src/a.ts',
      'git log "--format=% G?"',
      'cat a.txt; rg ../out/secret.txt src',
      'rg -T "a b" ../out src',
      'rg "a link b" src',
      'rg -T "a b" link src',
      'ls src ..',
      'ls src link',
      'rg "-n" ../out/secret.txt',
      'rg . .claude',
      'rg . ./.claude/',
      'rg . inside',
      'rg "a .claude b" src',
      'rg --hidden foo',
      'rg --hidden --no-ignore SECRET -g ".en*"',
      'rg -uu SECRET',
      "rg SECRET 'link'",
      "rg 'x y' src",
      'Get-Content 0x10,a.txt',
      'rg -g "*.ts" SECRET',
      'rg -t sh SECRET',
      "git grep --untracked SECRET -- '.e*'",
      'git grep SECRET -- inside',
      'Get-ChildItem -Recurse -Force | Select-String SECRET',
      'Select-String SECRET *',
    ])('asks about %s', async (command) => {
      chat.answer = { choice: 'deny' };
      expect(await decideHook(chat.shell(command), chat.reply())).toEqual({ deny: 'The user denied this tool call.' });
      expect(chat.cards).toMatchObject([{ toolName: 'PowerShell' }]);
    });
    it.each(['rg -e --stats; rg ../out src', 'git log -- --stat; git diff', 'rg foo src; Get-Content a.txt', 'git status --short; git diff', 'git log -S --stat'])('asks about %s, one command to cmd', async (command) => {
      await decideHook(chat.shell(command), chat.reply());
      expect(chat.cards).toHaveLength(1);
    });
    it('asks about a git path outside the repository, in an extra folder too', async () => {
      const extra = chat.folder('extra');
      const other = chat.folder('project', 'deep');
      writeFileSync(join(extra, '.env'), 'SECRET made up');
      writeFileSync(join(extra, 'a.txt'), 'x');
      symlinkSync(extra, join(chat.work, 'more'), 'junction');
      const reply = () => chat.reply({ ctx: { folders: [{ root: extra, access: 'readwrite' }] } });
      const from = extra.replaceAll('\\', '/');
      const commands = [`git diff --stat ${from} src`, `git diff --stat -- "${extra}" src`, 'git diff --stat ../extra src', 'git diff --stat more src', 'git diff --stat more/a.txt src/a.ts', `git diff --stat C^:x ${from}/a.txt`, 'git diff --stat "x more y" src', `git log -- ${from}`, `git grep x -- ${from}`, `git diff ${from} src`];
      for (const command of commands) await decideHook(chat.shell(command), reply());
      await decideHook(chat.shell('git diff --stat ../../extra ../src', { cwd: other }), reply());
      expect(chat.cards).toHaveLength(commands.length + 1);
      for (const [command, cwd] of [[`Get-Content ${from}/a.txt`, chat.work]] as const) expect(await decideHook(chat.shell(command, { cwd }), reply())).toEqual(ALLOW);
      expect(chat.cards).toHaveLength(commands.length + 1);
    });
    it('asks about a search from inside .claude', async () => {
      const cwd = join(chat.work, '.claude');
      for (const command of ['rg SECRET', 'git grep SECRET']) await decideHook(chat.shell(command, { cwd }), chat.reply());
      expect(chat.cards).toHaveLength(2);
    });
  });
  it('a search of a folder passes only when no secret is in it, whatever an ignore file says', async () => {
    const src = chat.folder('project', 'src', 'deep');
    const asks = async (command: string): Promise<boolean> => {
      chat.cards.length = 0;
      await decideHook(chat.shell(command), chat.reply());
      return chat.cards.length > 0;
    };
    writeFileSync(join(chat.work, 'src', 'a.ts'), 'x');
    expect(await asks('rg SECRET')).toBe(false);
    for (const file of ['.ignore', '.rgignore', '.gitignore']) writeFileSync(join(chat.work, file), '!.env\n');
    expect(await asks('rg SECRET')).toBe(false);
    writeFileSync(join(src, '.env'), 'SECRET made up');
    for (const command of ['rg SECRET', 'rg -g "*.ts" SECRET', 'rg -t sh SECRET', 'rg --type all SECRET src', 'rg SECRET .', 'rg SECRET src', 'rg --files', 'rg SECRET src/a.ts src/deep']) expect(await asks(command)).toBe(true);
    expect(await asks('rg SECRET src/a.ts')).toBe(false);
    rmSync(join(src, '.env'));
    expect(await asks('rg SECRET')).toBe(false);
    chat.folder('project', 'src', '.claude', 'Certificates');
    expect(await asks('rg SECRET src')).toBe(true);
  });
  it('a yes for the chat in one folder is none for the same command in another', async () => {
    const sub = chat.folder('project', 'sub');
    chat.answer = { choice: 'chat' };
    for (const cwd of [sub, sub, chat.work, chat.work, chat.folder('project', 'other')]) await decideHook(chat.shell('npm test', { cwd }), chat.reply());
    expect(chat.cards.map(({ summary }) => summary)).toEqual([`${shellTool} in ${sub}: npm test`, `${shellTool}: npm test`, `${shellTool} in ${join(chat.work, 'other')}: npm test`]);
  });
  it.each(['git diff HEAD~1:a.txt..HEAD~1:.env', 'git blame .env', 'git show HEAD:.env'])('git of a secret file is refused: %s', async (command) => {
    expect(denied(await decideHook(chat.shell(command), chat.reply()))).toContain('secret file');
  });
  it('is held to the git rules', async () => {
    chat.store.settings.update({ gitRules: true });
    expect(await decideHook(chat.shell('git push --force origin main'), chat.reply())).toHaveProperty('deny');
    expect(chat.cards).toEqual([]);
  });
  it.runIf(windows)('one on another machine is refused without a look at it', async () => {
    for (const cwd of ['\\\\server\\share', '//server/share', '\\\\?\\C:\\x']) expect(denied(await decideHook(chat.shell(read, { cwd }), chat.reply()))).toContain("isn't a folder on this machine");
  });
});

describe('the notes an incognito chat keeps closed', () => {
  const NOTES = 'is in a folder of memory notes, which an incognito chat doesn';
  const outside = () => chat.folder('claude', 'projects', 'work');
  const incognito = () => chat.reply({ policy: policy({ approvalMode: 'auto_all' }), ctx: { closedNotes: [join(chat.work, '.claude', 'memory'), outside()] } });
  beforeEach(() => writeFileSync(join(chat.folder('project', '.claude', 'memory'), 'a.md'), 'made up'));

  it('a file in one is not opened or changed, in the chat folder or out of it', async () => {
    for (const path of ['.claude/memory/a.png', join(outside(), 'a.png')]) expect(denied(await decideHook(chat.call('view_image', { path }), incognito()))).toContain(NOTES);
    expect(denied(await decideHook(chat.call('apply_patch', patch('*** Add File: .claude/memory/b.md', '+x')), incognito()))).toContain(NOTES);
    expect(denied(await decideHook(chat.shell(read.replace('a.txt', '.claude/memory/a.md')), incognito()))).toContain(NOTES);
    expect(chat.cards).toEqual([]);
  });

  it('a command may not name one in full, or run in one', async () => {
    expect(denied(await decideHook(chat.shell(`node x ${outside()}`), incognito()))).toContain('memory notes');
    expect(denied(await decideHook(chat.shell('npm test', { cwd: outside() }), incognito()))).toContain('memory notes');
  });

  it('a search of what is round one asks', async () => {
    const ctx = { closedNotes: [join(chat.work, 'src', 'notes')] };
    chat.folder('project', 'src', 'notes');
    await decideHook(chat.shell('rg x src'), chat.reply());
    expect(chat.cards).toEqual([]);
    await decideHook(chat.shell('rg x src'), chat.reply({ ctx }));
    expect(chat.cards).toHaveLength(1);
  });

  it('leaves the rest open, and every other chat as it was', async () => {
    writeFileSync(join(chat.work, 'a.txt'), 'x');
    expect(await decideHook(chat.shell(read), incognito())).toEqual(ALLOW);
    expect(await decideHook(chat.shell(read.replace('a.txt', '.claude/memory/a.md')), chat.reply())).toEqual(ALLOW);
  });
});

describe('a patch', () => {
  it('raises a card with every file', async () => {
    expect(await decideHook(chat.call('apply_patch', patch('*** Add File: src/a.ts', '+x', '*** Delete File: b.ts')), chat.reply())).toEqual(ALLOW);
    expect(chat.cards).toMatchObject([{ toolName: 'apply_patch', summary: 'apply_patch(src/a.ts, b.ts)' }]);
  });
  it.each([
    ['outside the folders', '../x.txt', 'outside'],
    ['a secret file', 'sub/.env', '.env'],
    ["git's own", 'sub/.git/config', "git's own"],
    ["git's own by another spelling", '.GIT./config', "git's own"],
    ["one of OtherBench's own", '../data/x', 'outside'],
  ])('is refused whole for one file %s', async (_what, path, why) => {
    chat.folder('project', 'sub');
    expect(denied(await decideHook(chat.call('apply_patch', patch('*** Add File: ok.txt', '+x', `*** Add File: ${path}`, '+y')), chat.reply()))).toContain(why);
    expect(denied(await decideHook(chat.call('apply_patch', patch('*** Update File: ok.txt', `*** Move to: ${path}`, '+y')), chat.reply()))).toContain(why);
    expect(chat.cards).toEqual([]);
  });
  it('is refused when it cannot be read', async () => {
    expect(denied(await decideHook(chat.call('apply_patch', { command: 'rubbish' }), chat.reply()))).toContain("couldn't tell which files");
  });
  it('is refused in a read-only folder, and allowed in one that can be written', async () => {
    const extra = chat.folder('extra');
    const add = chat.call('apply_patch', patch(`*** Add File: ${join(extra, 'a.txt')}`, '+x'));
    expect(denied(await decideHook(add, chat.reply({ ctx: { folders: [{ root: extra, access: 'read' }] } })))).toContain('read-only');
    expect(await decideHook(add, chat.reply({ ctx: { folders: [{ root: extra, access: 'readwrite' }] } }))).toEqual(ALLOW);
  });
  it('is refused by a profile that only reads', async () => {
    expect(await decideHook(chat.call('apply_patch', patch('*** Add File: a', '+x')), chat.reply({ policy: policy({ fs: 'read' }) }))).toHaveProperty('deny');
  });
  it('of a setup file asks whatever was granted', async () => {
    chat.grant('apply_patch');
    await decideHook(chat.call('apply_patch', patch('*** Add File: a', '+x')), chat.reply());
    expect(chat.cards).toEqual([]);
    await decideHook(chat.call('apply_patch', patch('*** Add File: a', '+x', '*** Add File: AGENTS.md', '+x')), chat.reply());
    expect(chat.cards).toMatchObject([{ onceOnly: true }]);
  });
});

describe('other calls', () => {
  it('an image is a file read', async () => {
    expect(await decideHook(chat.call('view_image', { path: 'a.png' }), chat.reply())).toEqual(ALLOW);
    expect(denied(await decideHook(chat.call('view_image', { path: '../a.png' }), chat.reply()))).toContain('outside');
    expect(denied(await decideHook(chat.call('view_image', {}), chat.reply()))).toContain("couldn't read");
  });
  it("our own tools server's calls pass by exact name, a lookalike name does not", async () => {
    expect(await decideHook(chat.call('mcp__otherbench__read_file', {}), chat.reply())).toEqual(ALLOW);
    for (const name of ['mcp__otherbench__write_file', 'mcp__otherbench__read_file2', 'mcp__OtherBench__read_file', 'mcp__otherbench_2__read_file', 'read_file']) expect(await decideHook(chat.call(name, {}), chat.reply())).toHaveProperty('deny');
  });
  it("another MCP server's call is refused", async () => {
    chat.grant('mcp__github__create');
    expect(denied(await decideHook(chat.call('mcp__github__create', {}), chat.reply()))).toContain("isn't one of OtherBench's tools");
    expect(chat.cards).toEqual([]);
  });
  it("so is a tool OtherBench doesn't know", async () => {
    for (const name of ['list_mcp_resources', 'clockcurr_time', 'CodexRead', 'CodexOutsideSandbox', 'PowerShell']) expect(denied(await decideHook(chat.call(name, { command: 'x', path: 'a' }), chat.reply()))).toContain("doesn't know");
  });
  it.each([{ job: true }, { guided: { addon: 'x' } }] as never[])('nothing runs in a chat Codex is not for: %j', async (ctx) => {
    expect(await decideHook(chat.call('mcp__otherbench__read_file', {}), chat.reply({ ctx }))).toHaveProperty('deny');
  });
});

describe('the reply', () => {
  it("a turn that isn't running is refused", async () => {
    expect(denied(await decideHook(chat.shell(read, { turnId: 't0' }), chat.reply()))).toContain('not for the reply');
  });
  it("waits a moment for the turn's id, then refuses", async () => {
    let started: (id: string) => void = () => {};
    const turnId = new Promise<string>((r) => (started = r));
    const answer = decideHook(chat.shell(read), chat.reply({ turnId }));
    started('t1');
    expect(await answer).toEqual(ALLOW);
    expect(denied(await decideHook(chat.shell(read), chat.reply({ turnId: new Promise(() => {}) }), { turnIdWithinMs: 20 }))).toContain('not for the reply');
    expect(denied(await decideHook(chat.shell(read), chat.reply({ turnId: Promise.reject(new Error('no turn')) })))).toContain('not for the reply');
  });
  it('Stop denies a waiting card', async () => {
    chat.answer = null;
    const answer = decideHook(chat.shell('npm test'), chat.reply());
    await card();
    chat.stop.abort();
    expect(await answer).toEqual({ deny: 'The turn was stopped.' });
  });
  it('refuses everything once stopped, a read too', async () => {
    chat.stop.abort();
    expect(await decideHook(chat.shell(read), chat.reply())).toEqual({ deny: 'The turn was stopped.' });
    expect(await decideHook(chat.call('mcp__otherbench__read_file', {}), chat.reply())).toEqual({ deny: 'The turn was stopped.' });
  });
  it('refuses a card nobody answers, before Codex would stop waiting', async () => {
    chat.answer = null;
    expect(ANSWER_WITHIN_MS).toBe(3_500_000);
    const answer = await decideHook(chat.shell('npm test'), chat.reply(), { answerWithinMs: 30 });
    expect(answer).toEqual({ deny: 'Nobody answered in time, so this call was refused.' });
    expect(chat.provider.resolveApproval(chat.cards[0]!.id, { choice: 'once' })).toBe(false);
  });
  it('refuses when the check itself fails', async () => {
    const approvals = { requestApproval: () => Promise.reject(new Error('disk full')) };
    expect(denied(await decideHook(chat.shell('npm test'), chat.reply({ approvals })))).toContain('disk full');
    // Auto's hand-off to a classifier, which Codex has none of.
    expect(await decideHook(chat.shell('npm test'), chat.reply({ approvals: { requestApproval: async () => ({ deferred: true }) } }))).toHaveProperty('deny');
  });
  it('keeps what was answered for each call, a no for the patch in a command being one for the command', async () => {
    const reply = chat.reply();
    await decideHook(chat.shell('npm test'), reply);
    expect(reply.checks.get('call1')).toEqual({ toolName: 'Bash', cwd: chat.work, command: 'npm test', refused: null, parentToolUseId: null, paths: null });
    const inner = { toolUseId: 'patch1', parentToolUseId: 'call1' };
    await decideHook(chat.call('apply_patch', patch('*** Add File: a', '+x'), inner), reply);
    expect(reply.checks.get('call1')).toMatchObject({ toolName: 'Bash', refused: null });
    await decideHook(chat.call('apply_patch', { command: 'rubbish' }, { ...inner, toolUseId: 'patch2' }), reply);
    expect(reply.checks.get('call1')?.refused).toContain("couldn't tell");
    expect(reply.checks.get('patch1')?.refused).toBeNull();
    await decideHook(chat.shell('npm test'), reply);
    expect(reply.checks.get('call1')?.refused).toContain("couldn't tell");
  });
  it('keeps which files a patch was allowed for, where they really are, and the command it was in', async () => {
    const reply = chat.reply();
    const real = chat.folder('project', 'src');
    symlinkSync(real, join(chat.work, 'link'), 'junction');
    const body = patch('*** Update File: a.txt', '*** Move to: link/b.txt', '+x', '*** Delete File: src/c.txt');
    await decideHook(chat.call('apply_patch', body, { toolUseId: 'patch1', parentToolUseId: 'call1' }), reply);
    expect(reply.checks.get('patch1')).toMatchObject({ refused: null, parentToolUseId: 'call1', paths: [join(chat.work, 'a.txt'), join(real, 'b.txt'), join(real, 'c.txt')] });
    await decideHook(chat.call('apply_patch', body, { toolUseId: 'patch2' }), reply);
    expect(reply.checks.get('patch2')).toMatchObject({ parentToolUseId: null });
    chat.answer = { choice: 'deny' };
    await decideHook(chat.call('apply_patch', body, { toolUseId: 'patch3' }), reply);
    expect(reply.checks.get('patch3')).toMatchObject({ refused: 'The user denied this tool call.', paths: null });
    await decideHook(chat.call('view_image', { path: 'a.png' }, { toolUseId: 'image' }), reply);
    expect(reply.checks.get('image')).toMatchObject({ refused: null, paths: null });
  });
});

describe('a command that wants to leave the sandbox', () => {
  const exe = windows ? '"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -NoProfile -Command' : '/bin/bash -c';
  const commit = 'git commit -m x';
  const asks = (command: string | null, over = {}) => ({ itemId: 'call1', command, reason: 'git needs it', ...over });
  async function allowed(command = commit) {
    const reply = chat.reply();
    chat.answer = { choice: 'once' };
    expect(await decideHook(chat.shell(command), reply)).toEqual(ALLOW);
    chat.cards.length = 0;
    return reply;
  }

  it('raises a card of its own that says so, with the reason, and is once whatever is answered', async () => {
    const reply = await allowed();
    for (const answer of [{ choice: 'chat' }, { choice: 'always', constraint: { commandExact: commit } }] as const) {
      chat.answer = answer;
      expect(await decideEscalation(asks(`${exe} '${commit}'`), reply)).toEqual(ALLOW);
    }
    expect(chat.cards).toHaveLength(2);
    expect(chat.cards[0]).toMatchObject({ toolName: 'CodexOutsideSandbox', risk: 'execute', onceOnly: true, summary: `Outside Codex's sandbox: ${commit} (Codex's reason: git needs it)` });
    expect(chat.store.grants.list()).toEqual([]);
    expect(chat.audit().filter((row) => row.tool === 'CodexOutsideSandbox')).toEqual(Array(2).fill({ tool: 'CodexOutsideSandbox', grantedBy: 'ask:once', summary: 'delegated to Codex, outside its sandbox' }));
  });
  it('is answered by no grant', async () => {
    const reply = await allowed();
    chat.grant('CodexOutsideSandbox');
    chat.grant(shellTool, { commandExact: commit });
    chat.answer = { choice: 'deny' };
    expect(await decideEscalation(asks(`${exe} '${commit}'`), reply)).toEqual({ deny: 'The user denied this tool call.' });
    expect(chat.cards).toHaveLength(1);
  });
  // The lines Codex 0.180.0 sent for these commands.
  it.runIf(windows).each([
    ['Write-Output "a b" C:\\x $y `n\nif ($LASTEXITCODE -eq 0) { git status; git diff }', `${exe} "Write-Output \\"a b\\" C:\\\\x "'$y \`n\nif ($LASTEXITCODE -eq 0) { git status; git diff }'`],
    [`Write-Output 'it' "a" C:\\x\\ $y \`n !z`, `${exe} "Write-Output 'it' \\"a\\" C:\\\\x\\\\ "'$y \`n !z'`],
    ["Set-Content o.txt 'a b'\nGet-Content o.txt", `${exe} "Set-Content o.txt 'a b'\nGet-Content o.txt"`],
  ])('knows the command in the line Codex sends: %j', async (command, line) => {
    expect(await decideEscalation(asks(line), await allowed(command))).toEqual(ALLOW);
  });
  it.each([
    ['another command', `${exe} 'git push'`],
    ['more than the command', `${exe} '${commit}; git push'`],
    ['words after it', `${exe} '${commit}' x`],
    ['words before it', `${exe} x '${commit}'`],
    ['no shell', `'${commit}'`],
    ['no command', null],
    ['a quote left open', `${exe} '${commit}`],
  ])('is refused for %s', async (_what, line) => {
    expect(denied(await decideEscalation(asks(line), await allowed()))).toContain('not the command');
    expect(chat.cards).toEqual([]);
  });
  it('is refused in another shell than it was judged for', async () => {
    const line = windows ? `"C:\\\\WINDOWS\\\\system32\\\\cmd.exe" /c '${commit}'` : `/usr/bin/fish -c '${commit}'`;
    expect(denied(await decideEscalation(asks(line), await allowed()))).toContain('would run in');
  });
  it('is refused without an allowed call of that id', async () => {
    const reply = await allowed();
    const line = `${exe} '${commit}'`;
    expect(denied(await decideEscalation(asks(line, { itemId: 'other' }), reply))).toContain('has not allowed');
    chat.answer = { choice: 'deny' };
    await decideHook(chat.shell(commit, { toolUseId: 'refused' }), reply);
    expect(denied(await decideEscalation(asks(line, { itemId: 'refused' }), reply))).toContain('has not allowed');
    await decideHook(chat.call('mcp__otherbench__read_file', { command: commit }, { toolUseId: 'tool' }), reply);
    expect(denied(await decideEscalation(asks(line, { itemId: 'tool' }), reply))).toContain('has not allowed');
  });
  it('is refused once the reply has ended, before its card and after, a yes included', async () => {
    const line = `${exe} '${commit}'`;
    const reply = await allowed();
    chat.answer = null;
    const waiting = decideEscalation(asks(line), { ...reply });
    await card();
    endReply(reply);
    expect(await waiting).toEqual({ deny: 'The reply this call was for has ended.' });
    expect(await decideEscalation(asks(line), reply)).toEqual({ deny: 'The reply this call was for has ended.' });
    expect(chat.cards).toHaveLength(1);
    // The yes came first, and the reply ended before it was passed on.
    const next = await allowed();
    next.approvals = { requestApproval: async () => (endReply(next), { allowed: true, grantedBy: 'ask:once' }) };
    expect(await decideEscalation(asks(line), next)).toEqual({ deny: 'The reply this call was for has ended.' });
  });
  it("says where it runs when that isn't the chat's folder, and is refused outside its folders", async () => {
    const line = `${exe} '${commit}'`;
    const sub = chat.folder('project', 'sub');
    const reply = chat.reply();
    await decideHook(chat.shell(commit, { cwd: sub }), reply);
    await decideHook(chat.shell(commit, { cwd: chat.folder('elsewhere'), toolUseId: 'out' }), reply);
    chat.cards.length = 0;
    expect(await decideEscalation(asks(line), reply)).toEqual(ALLOW);
    expect(chat.cards).toMatchObject([{ args: { workdir: sub }, summary: `Outside Codex's sandbox, in ${sub}: ${commit} (Codex's reason: git needs it)` }]);
    expect(denied(await decideEscalation(asks(line, { itemId: 'out' }), reply))).toContain("outside this chat's folders");
    expect(chat.cards).toHaveLength(1);
  });
  it('is refused where nobody can answer, and when the reply is stopped', async () => {
    const reply = await allowed();
    const line = `${exe} '${commit}'`;
    expect(denied(await decideEscalation(asks(line), { ...reply, ctx: { ...reply.ctx, unattended: true } }))).toContain("outside Codex's sandbox");
    expect(await decideEscalation(asks(line), { ...reply, policy: policy({ shell: false }) })).toHaveProperty('deny');
    chat.answer = null;
    const answer = decideEscalation(asks(line), reply);
    await card();
    chat.stop.abort();
    expect(await answer).toEqual({ deny: 'The turn was stopped.' });
  });
});

describe('Auto', () => {
  let on: boolean;
  beforeEach(() => (on = true));
  const auto = (over: Parameters<HookChat['reply']>[0] = {}) => chat.reply({ ...over, ctx: { codexAuto: () => on, ...over.ctx } });

  it('off: a card', async () => {
    on = false;
    expect(await decideHook(chat.shell('npm test'), auto())).toEqual(ALLOW);
    expect(chat.cards).toHaveLength(1);
  });
  it('on: a command, a patch and an image run without a card, on the record', async () => {
    const asking = { policy: policy({ approvalMode: 'always_ask' }) };
    expect(await decideHook(chat.shell('npm test', { toolUseId: 'a' }), auto())).toEqual(ALLOW);
    expect(await decideHook(chat.call('apply_patch', patch('*** Add File: a.txt', '+x'), { toolUseId: 'b' }), auto())).toEqual(ALLOW);
    expect(await decideHook(chat.call('view_image', { path: 'a.png' }, { toolUseId: 'c' }), auto(asking))).toEqual(ALLOW);
    expect(chat.cards).toEqual([]);
    expect(chat.audit()).toHaveLength(3);
    for (const row of chat.audit()) expect(row).toMatchObject({ grantedBy: 'auto:codex', summary: 'delegated to Codex' });
  });
  it('what is allowed anyway is allowed as before', async () => {
    expect(await decideHook(chat.shell(read), auto())).toEqual(ALLOW);
    expect(chat.audit()).toMatchObject([{ grantedBy: 'auto_read' }]);
  });
  it('what is refused stays refused', async () => {
    expect(denied(await decideHook(chat.shell('npm test'), auto({ policy: policy({ shell: false }) })))).toContain('disabled by policy');
    expect(denied(await decideHook(chat.shell('node x .env'), auto()))).toContain('secret file');
    expect(denied(await decideHook(chat.call('apply_patch', patch('*** Add File: ../a.txt', '+x')), auto()))).toContain("outside this chat's folders");
    expect(denied(await decideHook(chat.shell('npm test'), auto({ ctx: { job: true } })))).toContain("can't be used");
    expect(chat.cards).toEqual([]);
  });
  it('a setup file still raises a card', async () => {
    expect(await decideHook(chat.call('apply_patch', patch('*** Add File: sub/AGENTS.md', '+x')), auto())).toEqual(ALLOW);
    expect(chat.cards).toMatchObject([{ toolName: 'apply_patch', onceOnly: true }]);
  });
  it("a file outside the chat's folders still raises a card, and so does a command that runs outside them", async () => {
    symlinkSync(chat.folder('elsewhere'), join(chat.work, 'link'), 'junction');
    const show = windows ? 'Get-Content' : 'cat';
    for (const call of [chat.shell(`${show} ../other.txt`), chat.shell(`${show} link/a.txt`), chat.shell('rg foo ../other'), chat.shell('npm test', { cwd: chat.folder('elsewhere') }), chat.shell('npm test', { cwd: chat.folder('project', '.claude', 'certificates') })]) {
      chat.cards.length = 0;
      expect(await decideHook(call, auto())).toEqual(ALLOW);
      expect(chat.cards, String((call.toolInput as { command: string }).command)).toMatchObject([{ toolName: shellTool }]);
    }
  });
  it.runIf(windows)('ordinary work needs no card', async () => {
    chat.folder('project', 'src');
    chat.folder('project', 'packages', 'web');
    const inside = chat.work;
    const commands = [
      'npm test',
      'npx vitest run a/b.test.ts',
      'npm run build -- --base=/app/ --mode production',
      'git diff HEAD~1 -- src',
      'git log main..HEAD --format="%h %s"',
      'git log "@{u}.."',
      'git add -A; git status',
      'git checkout -b feat/x origin/dev',
      'git push https://github.com/a/b.git HEAD',
      `node -e "console.log({ c: 1, d: 'a/b'.replace(/foo/g, '') })"`,
      `node -e "const [a, ...b] = process.argv; console.log(6 / 2, process.env.PATH)"`,
      'py -m pytest tests/test_a.py -k "a or b"',
      `python -c "import json; print(json.load(open('src/a.json'))['x'])"`,
      "@'\nimport re\nprint(re.sub(r'\\s+\\bfoo\\b', '/', 'a'))\n'@ | python -",
      'rg "a|b" src',
      'rg "name:\\s+\\w+|\\bfoo\\b" src -g "!.git"',
      'rg "/api/users|https://example.com/x" src',
      `Set-Content src/a.ts @'\nimport { b } from '../../b';\n// see AGENTS.md\n'@`,
      `$text = @'\nimport { b } from '../../b';\n'@\nSet-Content -Path src/a.ts -Value $text -Encoding utf8`,
      `@'\nexport * from '../../b';\n'@ | Set-Content src/a.ts`,
      `Set-Content -LiteralPath '${inside}\\src\\a.ts' -Value 'x'`,
      `node -e "require('fs').readFileSync('${inside.replaceAll('\\', '\\\\')}\\\\src\\\\a.ts')"`,
      `cat ${inside.replaceAll('\\', '/')}/src/a.ts > out.txt`,
      'Remove-Item dist -Recurse -Force -ErrorAction SilentlyContinue',
      "if (Test-Path src) { Get-ChildItem src | ForEach-Object { $_.FullName -replace '\\\\', '/' } }",
      "Get-ChildItem -Recurse | Where-Object { $_.FullName -notmatch '\\\\(node_modules|\\.git)\\\\' } | Select-Object -First 5",
      '$env:NODE_ENV = "test"; npm test 2>$null',
      'cat src/../src/a.ts | Select-Object -First 3; npm run lint',
      'cd packages/web; npx playwright test --reporter=line',
      "& 'C:\\Program Files\\nodejs\\node.exe' x.js",
      '& "$env:ProgramFiles\\nodejs\\node.exe" x.js',
      'C:\\Python312\\python.exe -m pip list',
      'cmd /c "dir /s /b src"',
      'findstr /s /i foo src\\*.ts',
      'node .claude/scratch/probe.mjs',
      'go test ./...',
      'git show HEAD~3:src/a.ts',
      'docker build -t app:latest .',
      'dotnet test ./src/App.sln /p:Configuration=Release /nologo',
      "sed -i 's/foo/bar/g' src/a.ts",
      'npm test > /dev/null 2>&1',
      'curl http://localhost:4747/api/health',
      'New-Item -ItemType Directory -Force src/new/deep | Out-Null',
      'Get-Content .gitignore, .github/workflows/ci.yml | Select-String "node"',
      "'a/b/c' -split '/'",
      "gc src/a.ts | % { $_ -replace 'x', 'y' }",
    ];
    for (const command of commands) {
      expect(await decideHook(chat.shell(command, { toolUseId: command }), auto()), command).toEqual(ALLOW);
      expect(chat.cards.map((one) => one.summary), command).toEqual([]);
    }
  });
  it.runIf(windows)('a command that names a place outside, or a setup file, is a card, and refused where nobody can answer', async () => {
    chat.folder('project', 'sub');
    symlinkSync(chat.folder('elsewhere'), join(chat.work, 'link'), 'junction');
    const other = join(chat.base, 'other.txt');
    const commands = [
      'gc ../other.txt',
      'type ..\\other.txt',
      'Get-Content ../other.txt 2>$null',
      'gc `\n  ../other.txt',
      'gc "."./other.txt',
      'gc sub/../../other.txt',
      'gc $dir/../other.txt',
      'gc -Path:../other.txt',
      'gc ../other.txt:stream',
      'gc link/a.txt',
      'cat -ne ../other.txt',
      'bash -c "cat ~/.ssh/id_rsa"',
      'Remove-Item -Recurse ..',
      'git -C .. status',
      'Copy-Item a.txt -Destination:C:\\x\\a.txt',
      'cd ..; gc other.txt',
      'cd; gc a.txt',
      'cd ~',
      `gc '${other}'`,
      `gc ${other.replaceAll('\\', '/')}`,
      `cat /${other[0]!.toLowerCase()}${other.slice(2).replaceAll('\\', '/')} | head`,
      `gc '${chat.work}2\\a.txt'`,
      `gc '${chat.work}\\..\\other.txt'`,
      `'${other}' | Get-Content`,
      `cmd /c "type ${other}"`,
      `node -e "require('fs').readFileSync('${other.replaceAll('\\', '\\\\')}')"`,
      `node -e "require('fs').readFileSync('../other.txt')"`,
      `@'\nprint(open('../other.txt').read())\n'@ | python -`,
      `$code = @'\nprint(open('../other.txt').read())\n'@\npython -c $code`,
      'node x.js --out=../other.txt',
      'node x.js -o../other.txt',
      '& "C:\\Windows\\..\\x.exe" a',
      "& '\\\\server\\share\\x.exe'",
      'gc \\\\server\\share\\a.txt',
      'gc //server/share/a.txt',
      'gc \\Windows\\win.ini | sort',
      'cat /etc/passwd | head',
      'cat /c/Windows/win.ini | head',
      'ls / | sort',
      'gci C: | sort',
      'gc ~/x.txt',
      'gc $HOME/x.txt',
      'gc "$env:USERPROFILE\\x.txt"',
      'Join-Path $env:APPDATA x | gc',
      'type %USERPROFILE%\\x.txt',
      'gc $env:FOO/x.txt',
      'curl file:///C:/Windows/win.ini',
      'gci HKCU:\\Software',
      'node x.js https://../../other.txt',
      'Set-Content sub/AGENTS.md x',
      'Set-Content sub\\CLAUDE.md x',
      `Set-Content '${chat.work}\\sub\\AGENTS.md' x`,
      `node -e "require('fs').writeFileSync('sub/.mcp.json', '{}')"`,
      'New-Item sub/.claude/settings.json',
      'echo x > sub/.codex/config.toml',
      'echo x > sub/.git/hooks/pre-commit',
      'git config --file sub/.GIT/config core.fsmonitor x',
      'Remove-Item .claude -Recurse',
      'echo x > AGENTS.md::$DATA',
    ];
    for (const command of commands) {
      chat.cards.length = 0;
      expect(await decideHook(chat.shell(command, { toolUseId: command }), auto()), command).toEqual(ALLOW);
      expect(chat.cards, command).toMatchObject([{ toolName: 'PowerShell' }]);
    }
    chat.cards.length = 0;
    for (const command of ['gc ../other.txt', 'Set-Content sub/AGENTS.md x']) expect(denied(await decideHook(chat.shell(command), auto({ ctx: { unattended: true, unattendedAuto: true } }))), command).toContain('Nobody is watching');
    expect(chat.cards).toEqual([]);
  });
  /** Whether each raises a card, or goes to the sandbox without one. */
  const expectCards = async (commands: string[], cards: number): Promise<void> => {
    for (const command of commands) {
      chat.cards.length = 0;
      const name = command.slice(0, 200);
      expect(await decideHook(chat.shell(command, { toolUseId: name }), auto()), name).toEqual(ALLOW);
      expect(chat.cards.length, name).toBe(cards);
    }
  };
  const here = (...lines: string[]): string => ["@'", ...lines, "'@"].join('\n');
  const reads = "print(open('../other.txt').read())";

  it.runIf(windows)('only looking at a setup file needs no card', async () => {
    chat.folder('project', 'src');
    await expectCards([
      'Get-Content src/price.ts; if (Test-Path src/AGENTS.md) { Get-Content src/AGENTS.md }; if (Test-Path src/CLAUDE.md) { Get-Content src/CLAUDE.md }',
      'if (Test-Path -LiteralPath "src\\AGENTS.md") { Get-Content -Raw "src\\AGENTS.md" } else { Write-Output "none" }',
      "foreach ($f in 'src/AGENTS.md', 'src/CLAUDE.md') { if (Test-Path $f) { Get-Content $f } }",
      "foreach ($f in @('src/AGENTS.md','src/CLAUDE.md')) {\n  if (Test-Path $f) {\n    Get-Content $f | Select-Object -First 40\n  }\n}",
      'Get-ChildItem -Recurse -Filter AGENTS.md',
      'foreach ($f in Get-ChildItem src -Filter AGENTS.md) { Get-Content $f }',
      'Get-ChildItem -Recurse -Filter AGENTS.md -ErrorAction SilentlyContinue | ForEach-Object { Get-Content $_.FullName }',
      'rg --files -g AGENTS.md',
      'rg --files -g AGENTS.md; if (Test-Path .git) { Get-ChildItem .git }',
      'Get-Content src/AGENTS.md 2>$null',
      `if (Test-Path '${chat.work}\\src\\AGENTS.md') { Get-Content '${chat.work}\\src\\AGENTS.md' }`,
    ], 0);
  });
  it.runIf(windows)('anything more done with one, or looking at one outside, is a card', async () => {
    chat.folder('project', 'src');
    symlinkSync(chat.folder('elsewhere'), join(chat.work, 'link'), 'junction');
    const look = 'if (Test-Path src/AGENTS.md) { Get-Content src/AGENTS.md }';
    await expectCards([
      `${look}; Set-Content src/AGENTS.md x`,
      `${look} else { New-Item src/AGENTS.md }`,
      'Get-Content a > src/AGENTS.md',
      'Get-Content a >> src/AGENTS.md; Get-Content b 2>$null',
      'Get-Content a 2>src/AGENTS.md',
      'Copy-Item a src/AGENTS.md',
      'Get-Content a | Set-Content src/AGENTS.md',
      "'src/AGENTS.md' | Remove-Item",
      "foreach ($f in 'src/AGENTS.md') { Remove-Item $f }",
      'foreach ($f in Remove-Item src/AGENTS.md) { }',
      'foreach ($f in Get-ChildItem src -Filter AGENTS.md) { Get-Content $f.Delete() }',
      '(Get-Item src/AGENTS.md).Delete()',
      'Get-Content (Get-Item src/AGENTS.md).Delete()',
      'Get-ChildItem src -Filter AGENTS.md | ForEach-Object { $_.Delete() }',
      'if (Test-Path src/AGENTS.md) { & $x }',
      'if (Test-Path src/AGENTS.md) { ./x.ps1 }',
      'Get-Content $(Remove-Item src/AGENTS.md)',
      'Get-Content "$(Remove-Item src/AGENTS.md)"',
      // As one of the other shells would read it.
      "Get-Content 'a | copy b src/AGENTS.md'; if (Test-Path a) { }",
      "foreach ($f in 'a & copy b src/AGENTS.md & c') { }",
      'if (Test-Path src/AGENTS.md) { rg --pre ./x.cmd foo src }',
      "foreach ($f in '--pre=./x.cmd') { rg $f foo src/AGENTS.md }",
      "Get-Content 'a' # '\nSet-Content src/AGENTS.md x # '",
      // Text or a variable by itself, which another shell could take for an option or a program.
      "git log ('--output=src/AGENTS.md')",
      "git diff --stat ('--output=src/AGENTS.md')",
      "rg x src/AGENTS.md ('--pre=rm')",
      'rg x src/AGENTS.md ; "--pre=rm"',
      'rg x src/AGENTS.md ; $x',
      "'rm' , 'src/AGENTS.md'",
      "cat a | 'tee' , 'src/AGENTS.md'",
      'Get-ChildItem -Recurse -Filter AGENTS.md | ForEach-Object { $_.FullName }',
      "foreach ($f in 'a') 'rm' , 'src/AGENTS.md'",
      "rg x src/AGENTS.md ; foreach ($f in '--pre=rm') { Get-Content $f }",
      "git log foreach ($f in @('--output=src/AGENTS.md')) { }",
      'if (Test-Path ../AGENTS.md) { Get-Content ../AGENTS.md }',
      'if (Test-Path link/AGENTS.md) { Get-Content link/AGENTS.md }',
    ], 1);
  });
  it.runIf(windows)('text that is only written to a file needs no card, whatever is in it', async () => {
    chat.folder('project', 'src');
    await expectCards([
      `Set-Content -Path (Join-Path src 'a;b.py') -Value ${here(reads)} -Encoding utf8`,
      `if (1) {\n  Set-Content src/a.py ${here(reads)}\n}`,
      `${here(reads)} | Out-File src/a.py -Encoding utf8; python src/a.py`,
      `$c = ${here(reads)}; $c | Set-Content src/a.py`,
      `[System.IO.File]::WriteAllText("$PWD\\a.py", ${here(reads)}, (New-Object System.Text.UTF8Encoding $false))`,
      `$c = ${here(reads)}\n[IO.File]::WriteAllText('src/a.py', $c)\nnpm test`,
      `Set-Content src/a.py ${here(reads, '# it’s "fine')}\nSet-Content src/b.py ${here(reads)}`,
      `Set-Content src/a.ts ${here("import x from '../b';", "import { y } from '../c';", 'if (x > 1 && y) { run(`${x}`); } // "so"', "const colour = '#fff';")}`,
      `Set-Content src/a.ts @"\nimport x from "../b";\nif (x > 1 && y) run('a');\n"@`,
      `Set-Content src/forgot-password.ts ${here("import x from '../b';")} 2>&1`,
    ], 0);
  });
  it.runIf(windows)('text that could be run, or handed on, is judged', async () => {
    await expectCards([
      `$c = ${here(reads)}\n$c | python - | Set-Content out.txt`,
      `$c = ${here(reads)}\npython -c $c | Out-File out.txt`,
      `$c = ${here(reads)}\nSet-Content a.py $c; python -c "$c"`,
      `$c = ${here(reads)}\nSet-Content a.py (python -c $c)`,
      `$c = ${here(reads)}\nSet-Content a.py $c (python -c $c)`,
      `$c = ${here(reads)}\nSet-Content a.py $c; python -c \${c}`,
      `$c = ${here(reads)}\nSet-Content a.py $c; Get-Variable c -ValueOnly | python -`,
      `Set-Content a.txt x && python -c ${here(reads)}`,
      `if (1) { Set-Content a.txt x } else { python -c ${here(reads)} }`,
      `${here(reads)} | Set-Content a.py -PassThru | python -`,
      `${here(reads)} | Set-Content a.py -Pass\n | python -`,
      `& { Set-Content a.py ${here(reads)} -PassThru } | python -`,
      `Set-Content a.txt (python -c ${here(reads)})`,
      `python x.py \`\nSet-Content ${here(reads)}`,
      `python -c 'import sys;Set-Content ' ${here(reads)}`,
      `echo "\\"\nSet-Content a @'\n"; cat ../other.txt; echo "\n'@ `,
      // What bash is given to read is judged, and so is a here-string beside it.
      `cat > src/a.py <<'EOF'\n${reads}\nEOF\nnpm test`,
      `cat <<'EOF' > x\n1\nEOF\nSet-Content a.py ${here(reads)}`,
      `echo '\ncat > x <<'EOF'\ncat ../other.txt\nEOF`,
      `echo 'x\nSet-Content a @'\n${reads}\n'@'`,
      `@"\n$x\nSet-Content a.py @'\n${reads}\n'@\n"@ | python -`,
      `python - <<'PY'\n'''\ncat > x <<'E'\n''';${reads}\nE\nPY`,
      `bash -s \\\ncat > x <<'E'\n${reads}\nE`,
      `cat > x <<-'E'\na\n\tE\ncat ../other.txt\nE`,
      `python - <<-'PY'\ncat > x <<'E'\n${reads}\nE\nPY`,
      `& { Set-Content a.py ${here(reads)} 2>&1 | python - }`,
      `$c = ${here(reads)}\nSet-Content a.py $c 2>&1 | python -`,
      ...['\u2013', '\u2014', '\u2015'].map((dash) => `& { Set-Content a.py ${here(reads)} ${dash}PassThru } | python -`),
      `& { Set-Content a.py ${here(reads)}-PassThru } | python -`,
      `Set-Content a.py ${here(reads)} 2>&1-PassThru | python -`,
      `Set-Content a.txt x 2>&1& python -c ${here(reads)}`,
      // PowerShell ends a statement after these at a line's end, unless the first is an assignment.
      ...['=', '+', '\\', '^'].flatMap((end) => [`Set-Content a.txt x${end} 2>&1\npython -c ${here(reads)}`, `Set-Content a.txt x${end}\npython -c ${here(reads)}`, `Set-Content a.txt x${end} \r\npython -c ${here(reads)}`]),
      `Set-Content a.txt x, 2>&1\npython -c ${here(reads)}`,
      // To bash a `#` after a bracket like these is no comment, so what follows it runs.
      `Set-Content a.py ${here(reads)} {# x`,
      `Set-Content a.py ${here(reads)} }# x`,
      // An escaped character moves where text begins for one shell and not for another.
      ...['\\> x', '^> x', '\\"x"', '^"x"', '`"x', '\\\'x\'', '`@x', '\\@x', '^@x'].map((escaped) => `Set-Content a.py ${here(reads)} ${escaped}`),
      // One text that bash could end early makes the others unclear.
      `Set-Content a.txt ${here("it's")}\nSet-Content b.py ${here(reads)}`,
      // To bash a quote in the text ends it, and what comes then runs.
      ...["'; cat ../other.txt; '", "'\ncat ../other.txt\n'", "' | cat ../other.txt '", "' & cat ../other.txt '", "' > ../other.txt '", "' $(cat ../other.txt) '", "' `cat ../other.txt` '", `' "$(cat ../other.txt)" '`, "' $'\\'; cat ../other.txt #'", "' #'\ncat ../other.txt #"].map((text) => `Set-Content a.txt ${here(text)}`),
      'Set-Content a.txt @"\n"; cat ../other.txt; "\n"@',
    ], 1);
  });
  it.runIf(windows)('text in very many pieces is judged, and soon', async () => {
    const many = Array.from({ length: 3_000 }, (_, i) => `$a${i} = @'\n../x\n'@`).join('\n');
    const long = [many, `${"@'\n".repeat(20_000)}../x`, `${'$c = '.repeat(20_000)}../x`, `${'cd a;'.repeat(20_000)}../x`, `git ${'-c -C '.repeat(20_000)}../x`, `${' '.repeat(100_000)}../x`, `Set-Content ${'(a) '.repeat(20_000)}../x`, `Set-Content a.py ${here(reads)}${' '.repeat(100_000)}../x`];
    for (const command of long) {
      const started = performance.now();
      await expectCards([command], 1);
      expect(performance.now() - started, command.slice(0, 20)).toBeLessThan(1_500);
    }
  });
  it.runIf(windows)('a git command with very many options is judged, and soon', async () => {
    const options = '--ab '.repeat(5_000);
    for (const [command, cards] of [[`git ${options}status`, 0], [`git ${options}-C .. status`, 1]] as const) {
      const started = performance.now();
      await expectCards([command], cards);
      expect(performance.now() - started, command.slice(-20)).toBeLessThan(1_500);
    }
    await expectCards(['git --no-pager -c a=b --git-dir=x -C .. status'], 1);
  });
  it.runIf(windows)('what a command says it leaves out is judged like the rest', async () => {
    await expectCards([
      'node x.js -exclude ../other.txt',
      'node x.js -exclude sub/../../other.txt',
      'node x.js -exclude a,/etc/passwd',
      'node x.js -exclude ~/x.txt',
      'node x.js -notlike C:/Windows/win.ini',
      "node x.js -notmatch 'C:\\Windows\\win.ini'",
      'node x.js -exclude sub/AGENTS.md',
      'node x.js -exclude "sub/.git/config"',
      'node x.js foo-exclude ../other.txt',
      'node x.js --exclude ../other.txt',
    ], 1);
    await expectCards([
      'Copy-Item src dist -Recurse -Exclude *.test.ts,node_modules',
      "Get-ChildItem src | Where-Object { $_.Name -notlike '*.d.ts' } | Remove-Item",
      "Get-ChildItem -Recurse | Where-Object { $_.FullName -notmatch 'node_modules|\\\\dist\\\\|\\.git' } | Select-Object -First 5",
      "Get-Content src/a.ts | Where-Object { $_ -notmatch '^\\s*//' } | Set-Content src/b.ts",
    ], 0);
  });
  it.runIf(windows)('a web address ends where the command could go on', async () => {
    await expectCards(['gc https://x,C:\\Windows\\win.ini', 'gc https://x;gc C:\\Windows\\win.ini', 'curl http://x;cd;cat a', 'curl http://x&cd;cat a', "gc ''https://x,C:\\Windows\\win.ini''", 'curl http://x|type C:\\Windows\\win.ini', 'if (1) {curl http://x}{gc C:\\Windows\\win.ini}'], 1);
    await expectCards(["curl 'https://example.com/a?b=1&c=2,3;d'", 'curl https://example.com/a(b)/c -o out.json', 'git clone https://user@example.com/a/b.git'], 0);
  });
  it.runIf(windows)('another machine is outside, with a port too', async () => {
    await expectCards(['gc \\\\host@SSL\\share\\x', 'gc \\\\host@8080\\share\\x', 'gc \\\\host@SSL@8080\\share\\x', 'gc //host@SSL/share/x', 'gc \\\\ho"st@SSL"\\share\\x', 'gc -Path:\\\\host@SSL\\share\\x'], 1);
    await expectCards(['npm install @types/node a@1.2.3', 'git log --author=a@b.com'], 0);
  });
  it.runIf(windows)('a command that changes folder is judged from there too', async () => {
    chat.folder('project', 'packages', 'web');
    chat.folder('project', 'my sub');
    const elsewhere = chat.folder('elsewhere');
    for (const at of [['packages'], ['packages', 'web'], ['my sub']]) symlinkSync(elsewhere, join(chat.work, ...at, 'link'), 'junction');
    await expectCards([
      'cd packages; gc link/a.txt',
      'cd packages && cd web && cat link/a.txt',
      'Set-Location -Path packages; gc link/a.txt',
      'Set-Location "my sub"; gc link/a.txt',
      "pushd 'packages/web'\ngc link/a.txt",
      'chdir packages; cd link; gc a.txt',
      'sl packages; gc link/a.txt',
      `cd '${chat.work}\\packages'; gc link/a.txt`,
      'bash -c "cd packages && cat link/a.txt"',
      'if (1) { cd packages }; gc link/a.txt',
      'git -C packages add link/a.txt',
      'git --no-pager -c a.b=c -C packages add link/a.txt',
      'npm --prefix packages run x link/a.txt',
      'npm --prefix=packages run x link/a.txt',
      'cd $dir; gc a.txt',
      'cd (Join-Path packages link); gc a.txt',
      'cd "$dir/x"; gc a.txt',
      'cd pack*; gc a.txt',
      'cd..; gc other.txt',
      'cd\\; gc other.txt',
      'cd -; gc other.txt',
      'git -C $dir status',
      'npm --prefix $dir test',
    ], 1);
    await expectCards([
      'cd packages/web; npm test',
      'cd packages/web && npm test && git add -A',
      'Set-Location packages; npx vitest run web/a.test.ts',
      'Push-Location packages/web; npm test; Pop-Location',
      `cd '${chat.work}'; npm test`,
      `cd "${chat.work}\\my sub"; npm test`,
      'git -C packages/web log -C',
      'git diff -C HEAD',
      'npm --prefix packages/web test',
      'rg -C 3 foo packages; npm test',
      'rg "cd" packages > out.txt',
      'git commit -m "cd into the folder"',
      'mkdir new; cd new; npm init -y',
    ], 0);
  });
  it.runIf(windows)("the chat's other folders count as inside, one with a space in its name too", async () => {
    const extra = chat.folder('my notes');
    const reply = auto({ ctx: { folders: [{ root: extra, access: 'readwrite' }] as never } });
    await decideHook(chat.shell(`Set-Content '${extra}\\a.txt' x`), reply);
    expect(chat.cards).toEqual([]);
    await decideHook(chat.shell(`Set-Content '${extra}\\..\\a.txt' x`), reply);
    expect(chat.cards).toHaveLength(1);
  });
  it.runIf(windows)('so does such a file when a planted program took away the pass for reads', async () => {
    writeFileSync(join(chat.work, 'rg.cmd'), '');
    await decideHook(chat.shell('rg foo src'), auto());
    expect(chat.cards).toEqual([]);
    await decideHook(chat.shell('rg foo ../other'), auto());
    expect(chat.cards).toHaveLength(1);
  });
  it('to leave the sandbox is a card each time', async () => {
    const line = windows ? '"C:\\\\x\\\\powershell.exe" -NoProfile -Command \'git push\'' : "/bin/bash -lc 'git push'";
    const reply = auto();
    await decideHook(chat.shell('git push'), reply);
    expect(chat.cards).toEqual([]);
    for (const n of [1, 2]) {
      expect(await decideEscalation({ itemId: 'call1', command: line, reason: null }, reply)).toEqual(ALLOW);
      expect(chat.cards).toHaveLength(n);
    }
    expect(chat.cards[0]).toMatchObject({ onceOnly: true });
  });
  it('goes by the switch as each call is decided', async () => {
    const reply = auto();
    await decideHook(chat.shell('npm test', { toolUseId: 'a' }), reply);
    expect(chat.cards).toHaveLength(0);
    on = false;
    await decideHook(chat.shell('npm test', { toolUseId: 'b' }), reply);
    expect(chat.cards).toHaveLength(1);
    on = true;
    await decideHook(chat.shell('npm run build', { toolUseId: 'c' }), reply);
    expect(chat.cards).toHaveLength(1);
  });
});

describe("Codex's web tool", () => {
  const web = (input: unknown) => chat.call('webrun', input);

  it('each search goes through the hook as WebSearch, and its card says what for', async () => {
    expect(await decideHook(web({ search_query: [{ q: 'herons', recency: 7 }, { q: 'otters', domains: ['example.com'] }], response_length: 'short' }), chat.reply())).toEqual(ALLOW);
    expect(chat.cards).toMatchObject([{ source: 'agent', toolName: 'WebSearch', args: { query: 'herons (from the last 7 days); otters (on example.com)' }, summary: 'WebSearch: herons (from the last 7 days); otters (on example.com)' }]);
  });

  it('what it does with a page it found counts as the search', async () => {
    await decideHook(web({ open: [{ ref_id: 'turn0search0', lineno: 4 }], click: [{ ref_id: 'turn0fetch1', id: 3 }], find: [{ ref_id: 'turn0search0', pattern: 'nest' }], screenshot: [{ ref_id: 'turn0view0', pageno: 1 }] }), chat.reply());
    expect(chat.cards).toMatchObject([{ toolName: 'WebSearch', args: { query: 'open turn0search0 at line 4; follow link 3 on turn0fetch1; find "nest" on turn0search0; look at page 1 of turn0view0' } }]);
  });

  it('a page by its address is WebFetch, which a grant for searching does not cover', async () => {
    chat.grant('WebSearch');
    await decideHook(web({ search_query: [{ q: 'herons' }] }), chat.reply());
    expect(chat.cards).toEqual([]);
    await decideHook(web({ open: [{ ref_id: 'https://example.com/a?b=1' }] }), chat.reply());
    expect(chat.cards).toMatchObject([{ toolName: 'WebFetch', args: { url: 'https://example.com/a?b=1' }, summary: 'WebFetch: https://example.com/a?b=1' }]);
    // Together, one card would have to answer for both.
    expect(denied(await decideHook(web({ search_query: [{ q: 'x' }], open: [{ ref_id: 'https://example.com' }] }), chat.reply()))).toContain('separate calls');
  });

  it.each([
    ['nothing', {}],
    ['no object', 'x'],
    ['another field', { search_query: [{ q: 'x' }], upload: 'secret' }],
    ['another field in a query', { search_query: [{ q: 'x', body: 'secret' }] }],
    ['no list', { search_query: { q: 'x' } }],
    ['a query that is no text', { search_query: [{ q: 1 }] }],
    ['an address that is none', { open: [{ ref_id: 'file:///C:/a.txt' }] }],
    ['a link followed on an address', { click: [{ ref_id: 'https://example.com', id: 3 }] }],
    ['a find on an address', { find: [{ ref_id: 'https://example.com', pattern: 'secret' }] }],
    ['a picture of an address', { screenshot: [{ ref_id: 'https://example.com', pageno: 1 }] }],
    ['an address with more than the address', { open: [{ ref_id: 'https://example.com', lineno: 4 }] }],
    ['an answer of another length', { search_query: [{ q: 'x' }], response_length: 'secret' }],
    ['a kind OtherBench has no card for', { weather: [{ location: 'Leeds' }] }],
  ])('%s is refused with no card', async (_what, input) => {
    expect(denied(await decideHook(web(input), chat.reply()))).not.toBe('(allowed)');
    expect(chat.cards).toEqual([]);
  });

  it('is refused with the switch off, and Auto still asks', async () => {
    expect(denied(await decideHook(web({ search_query: [{ q: 'x' }] }), chat.reply({ policy: policy({ agentWeb: false }) })))).toContain('disabled by policy');
    expect(chat.cards).toEqual([]);
    await decideHook(web({ search_query: [{ q: 'x' }] }), chat.reply({ ctx: { codexAuto: () => true } }));
    expect(chat.cards).toHaveLength(1);
  });
});
