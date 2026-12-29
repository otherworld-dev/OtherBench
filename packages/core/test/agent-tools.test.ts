import { describe, expect, it } from 'vitest';
import { CLEAN_CHAT_AGENT_TOOLS, agentDisallowedTools, agentPolicyDenial, classifyAgentTool, hasShortNameSegment, isProtectedAgentPath, isSecretAgentPath, secretPathRefusal } from '../src/domain/agent-tools.js';
import type { ToolPolicy } from '../src/types/config.js';

const policy = (o: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...o });

describe('classifyAgentTool', () => {
  it.each([
    ['Read', 'file-read', 'read'], ['Glob', 'file-read', 'read'], ['Grep', 'file-read', 'read'], ['LS', 'file-read', 'read'], ['NotebookRead', 'file-read', 'read'],
    ['Edit', 'file-write', 'mutate'], ['Write', 'file-write', 'mutate'], ['MultiEdit', 'file-write', 'mutate'], ['NotebookEdit', 'file-write', 'mutate'],
    ['Bash', 'shell', 'execute'], ['BashOutput', 'shell', 'execute'], ['KillShell', 'shell', 'execute'],
    ['WebFetch', 'web', 'mutate'], ['WebSearch', 'web', 'mutate'],
    ['mcp__nextcloud__deck_add_card', 'mcp', 'mutate'],
    ['TodoWrite', 'internal', 'read'], ['Task', 'internal', 'read'], ['Agent', 'internal', 'read'], ['AskUserQuestion', 'internal', 'read'], ['SubagentHandback', 'internal', 'read'], ['SendMessage', 'agent-message', 'mutate'],
    ['ExitPlanMode', 'other', 'mutate'], ['EnterPlanMode', 'other', 'mutate'],
    ['SomethingNew', 'other', 'mutate'],
  ])('%s -> %s/%s', (name, category, risk) => {
    expect(classifyAgentTool(name)).toEqual({ category, risk });
  });
});

describe('agentPolicyDenial', () => {
  it('denies writes under read-only fs and everything file-related under fs off', () => {
    expect(agentPolicyDenial('Edit', policy({ fs: 'read' }))).toMatch(/read/);
    expect(agentPolicyDenial('Read', policy({ fs: 'read' }))).toBeNull();
    expect(agentPolicyDenial('Read', policy({ fs: 'off' }))).toMatch(/disabled/);
  });
  it('honours shell, web and mcp switches; absent flags allow', () => {
    expect(agentPolicyDenial('Bash', policy({ shell: false }))).toMatch(/Bash/);
    expect(agentPolicyDenial('WebFetch', policy({ agentWeb: false }))).toMatch(/Web/);
    expect(agentPolicyDenial('WebFetch', policy())).toBeNull();
    expect(agentPolicyDenial('mcp__x__y', policy({ agentMcp: false }))).toMatch(/MCP/);
    expect(agentPolicyDenial('mcp__x__y', policy())).toBeNull();
    expect(agentPolicyDenial('SomethingNew', policy({ fs: 'off', shell: false }))).toBeNull();
  });
});

describe('agentDisallowedTools', () => {
  it("always removes Claude Code's own plan mode tools, and no longer AskUserQuestion", () => {
    expect(agentDisallowedTools(policy())).toEqual(['EnterPlanMode', 'ExitPlanMode']);
  });
  it('lists the internal tools a clean chat gets', () => expect(CLEAN_CHAT_AGENT_TOOLS).toEqual(['TodoWrite', 'AskUserQuestion', 'ToolSearch']));
  it('removes tools the policy forbids', () => {
    const list = agentDisallowedTools(policy({ fs: 'off', shell: false, agentWeb: false }));
    for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'Bash', 'BashOutput', 'KillShell', 'WebFetch', 'WebSearch']) {
      expect(list).toContain(t);
    }
  });
});

describe('isProtectedAgentPath', () => {
  it.each([
    '.claude/settings.local.json', '.claude/settings.json', '.claude', '.claude/skills/x/SKILL.md', '.claude/commands/go.md',
    '.claude/agents/a.md', '.claude/hooks/h.sh', 'sub/.claude/settings.json', 'sub\\.Claude\\settings.json', '.CLAUDE/x',
    '.mcp.json', 'pkg/.MCP.json', 'CLAUDE.md', 'docs/claude.md', 'CLAUDE.local.md', 'a/b/Claude.Local.MD',
    // Windows opens these as the same files.
    '.claude./settings.json', '.claude /settings.json', 'CLAUDE.md.', 'CLAUDE.md::$DATA', '.mcp.json ',
    // 8.3 short names: containPath's realpathSync does not expand them, and
    // Windows opens CLAUDE~1 as .claude (or CLAUDE.local.md), MCP~1.JSO as .mcp.json.
    // The other AIs' own: Codex's config and the shared .agents folder.
    'AGENTS.md', 'sub/agents.MD', 'AGENTS.override.md', 'AGENTS.md.', 'AGENTS.md::$DATA', '.codex', '.codex/config.toml', 'sub\\.Codex\\hooks\\h.sh', '.codex./x',
    '.agents', '.agents/skills/x/SKILL.md', '.Agents/x.md', 'sub/.agents/y.json', '.claude/worktrees/x/AGENTS.md', '.claude/private/.codex/config.toml',
    'CLAUDE~1/settings.local.json', 'claude~2\\settings.json', 'CLAUDE~1.MD', 'docs/CLAUDE~1.MD', 'MCP~1.JSO', 'sub/CLAUDE~12/x',
  ])('protects %s', (p) => {
    expect(isProtectedAgentPath(p)).toBe(true);
  });
  it.each(['AGENTS.txt', 'my-agents.md', 'AGENTS.md/inner.txt', 'codex/config.toml', 'agents/x.md', '.agentsx/a', 'src/a.ts', '.', 'README.md', 'claude.mdx', 'my.claude/x', '.claudex/settings.json', 'mcp.json', '.mcp.json.bak', 'CLAUDE.md/inner.txt', 'docs/CLAUDE-notes.md'])('does not protect %s', (p) => {
    expect(isProtectedAgentPath(p)).toBe(false);
  });

  // The claude-setup standard's data folders: Claude Code never loads private/
  // or scratch/, and memory/ holds plain notes. Everything else under .claude stays protected.
  it.each([
    '.claude/private/plan.md', '.claude/private/specs/2026-10-18-x-design.md',
    '.claude/memory/MEMORY.md', '.claude/memory/user_role.md', '.Claude/Private/x.md', 'sub/.claude/private/x.md',
    '.claude/private./x.md',
    '.claude/scratch/unlink-check.php', '.claude/scratch/probe/run.sh', '.Claude/Scratch/x.png', 'sub/.claude/scratch/x.txt',
    // Claude Code's own exemptions: its helpers' worktrees, and agent memory notes.
    '.claude/worktrees/agent-ac386f1830c42d696/crates/schema-gen/tests/read_xsd.rs', '.claude/worktrees/x/src/main.ts', '.Claude/Worktrees/x/a.txt',
    '.agents/memory/MEMORY.md', '.Agents/Memory/a.md', 'sub/.agents/memory/a.md', '.claude/worktrees/x/.agents/memory/a.md',
    '.claude/agent-memory/reviewer/notes.md', '.claude/agent-memory/MEMORY.md',
    // Codex's worktrees, as Claude Code's.
    '.codex/worktrees/x/src/a.ts', 'C:\\Users\\a\\.Codex\\Worktrees\\ab12\\repo\\src\\a.ts', '.codex/worktrees/x/.agents/memory/a.md',
    // Claude Code's auto memory in its own project folder, as the gate is handed it (absolute).
    'C:\\Users\\a\\.claude\\projects\\E--Git-App\\memory\\MEMORY.md', '/home/a/.claude/projects/-home-a-app/memory/user_role.md',
  ])('treats %s as data', (p) => {
    expect(isProtectedAgentPath(p)).toBe(false);
  });
  it.each([
    '.agents/memory', '.agents/memory/x.txt', '.agents/memory/sub/x.md', '.agents/memory/AGENTS.md', '.agents/memory/../skills/x.md', '.agents/private/x.md',
    '.agents/scratch/x.mjs', '.agents/worktrees/x/a.ts',
    '.claude/private', '.claude/history', '.claude/memory', '.claude/memory/notes.txt', '.claude/memory/sub/x.md', '.claude/memory/settings.json',
    '.claude/private/.claude/settings.json', '.claude/history/x/.claude/hooks/h.sh', '.claude/private/CLAUDE.md', '.claude/memory/CLAUDE.md',
    '.claude/private/.mcp.json', '.claude/memory/CLAUDE~1.MD', 'CLAUDE~1/private/x.md', '.claude/PRIVAT~1/x.md', '.claude/certificates/key.pem',
    '.claude/specs/x.md', '.claude/rules/r.md', '.claude/setup-version',
    // history/ is copied back into Claude Code's session store by /pull, so a transcript there is resumed.
    '.claude/history/abc.jsonl', '.claude/history/abc/tool-results/1.txt',
    // A raw path key isn't resolved: a `..` after the data folder fails closed.
    '.claude/private/../settings.json', '.claude/private/x/../../hooks/h.sh', '.claude/memory/../x.md', '.claude\\private\\..\\settings.json',
    '.claude/private/.../x.md', '.claude/private/.. /settings.json',
    // scratch/ gets the same limits as private/.
    '.claude/scratch', '.claude/scratch/.claude/settings.json', '.claude/scratch/CLAUDE.md', '.claude/scratch/.mcp.json',
    '.claude/SCRATC~1/x.php', '.claude/scratch/../settings.json', '.claude/tmp/x.txt',
    // A worktree is a checkout of the repo: its own Claude Code config is still config.
    '.claude/worktrees', '.claude/worktrees/x/.claude/settings.json', '.claude/worktrees/x/.claude/hooks/h.sh', '.claude/worktrees/x/CLAUDE.md',
    '.claude/worktrees/x/.mcp.json', '.claude/worktrees/../settings.json', '.claude/WORKTR~1/x/a.ts',
    '.codex/worktrees', '.codex/worktrees/x/.codex/config.toml', '.codex/worktrees/x/.claude/settings.json', '.codex/worktrees/x/AGENTS.md', '.codex/worktrees/x/CLAUDE.md',
    '.codex/worktrees/x/.mcp.json', '.codex/worktrees/../config.toml', '.codex/WORKTR~1/x/a.ts', '.codex/private/a.md', '.codex/scratch/a.mjs', '.codex/memory/a.md',
    '.claude/agent-memory', '.claude/agent-memory/reviewer/hook.sh', '.claude/agent-memory/settings.json',
    // A project folder's transcripts are resumed; only its memory notes are data.
    '.claude/projects', '.claude/projects/E--Git-App', '.claude/projects/E--Git-App/abc.jsonl', '.claude/projects/E--Git-App/memory',
    '.claude/projects/E--Git-App/memory/x.txt', '.claude/projects/E--Git-App/memory/sub/x.md', '.claude/projects/E--Git-App/memory/CLAUDE.md',
    '.claude/projects/E--Git-App/memory/../abc.jsonl', '.claude/projects/x.md', '.claude/projects/E--Git-App/x/memory.md',
  ])('still protects %s', (p) => {
    expect(isProtectedAgentPath(p)).toBe(true);
  });
});

describe('isSecretAgentPath', () => {
  it.each([
    '.claude/certificates/key.pem', '.claude/certificates', 'sub/.claude/certificates/a/b.p12', '.Claude/Certificates/x', '.claude./certificates /x',
    '.env', '.env.local', '.env.production', 'app/.env', 'E:\\Git\\X\\.env', 'E:/Git/X/.claude/certificates/k', '.ENV', '.env.', '.env::$DATA',
  ])('keeps %s from Claude Code', (p) => {
    expect(isSecretAgentPath(p)).toBe(true);
  });
  it.each(['.envrc', 'env', 'x.env', '.environment', 'certificates/key.pem', '.claude/private/certificates.md', 'src/.env-loader.ts', '.'])('lets %s through', (p) => {
    expect(isSecretAgentPath(p)).toBe(false);
  });
});

describe('R7 additions', () => {
  it.each([
    ['PowerShell', 'shell', 'execute'], ['Monitor', 'shell', 'execute'],
    ['ToolSearch', 'internal', 'read'], ['Skill', 'internal', 'read'],
    ['ListMcpResourcesTool', 'mcp', 'mutate'], ['ReadMcpResourceTool', 'mcp', 'mutate'], ['ReadMcpResourceDirTool', 'mcp', 'mutate'],
  ])('%s -> %s/%s', (name, category, risk) => {
    expect(classifyAgentTool(name)).toEqual({ category, risk });
  });
  it('shell:false denies and hides PowerShell and Monitor', () => {
    expect(agentPolicyDenial('PowerShell', policy({ shell: false }))).not.toBeNull();
    expect(agentDisallowedTools(policy({ shell: false }))).toEqual(expect.arrayContaining(['PowerShell', 'Monitor']));
    expect(agentPolicyDenial('ListMcpResourcesTool', policy({ agentMcp: false }))).toMatch(/MCP/);
  });
  it('agentMcp:false hides the MCP resource tools', () => {
    expect(agentDisallowedTools(policy({ agentMcp: false }))).toEqual(expect.arrayContaining(['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool']));
    expect(agentDisallowedTools(policy())).not.toContain('ListMcpResourcesTool');
  });
});

describe('hasShortNameSegment', () => {
  it.each(['CERTIF~1/k.pem', '.claude/CERTIF~1/k', 'ENV~1', 'ENVLOC~1.LOC', 'CLAUDE~12/x'])('sees a short name in %s', (p) => {
    expect(hasShortNameSegment(p)).toBe(true);
  });
  it.each(['notes~1.txt.bak', 'my-long-name~1.txt', 'a~b', '.env~1', 'src/x.ts'])('sees none in %s', (p) => {
    expect(hasShortNameSegment(p)).toBe(false);
  });
});

describe('secretPathRefusal', () => {
  const root = 'E:\\Git\\X';
  const at = (path: string, folder = root) => ({ root: folder, path });
  it('says which path is a secret, by the name given or by where it leads', () => {
    const said = (raw: string) => `"${raw}" is a secret file that OtherBench keeps from every AI.`;
    expect(secretPathRefusal('.env', at(`${root}\\.env`))).toBe(said('.env'));
    expect(secretPathRefusal('.env.example', at(`${root}\\.env.example`))).toBe(said('.env.example'));
    expect(secretPathRefusal('notes.txt', at(`${root}\\a\\.ENV`))).toBe(said('notes.txt'));
    expect(secretPathRefusal('.env', at(`${root}\\notes.txt`))).toBe(said('.env'));
    expect(secretPathRefusal('certs/k.pem', at('/ws/.claude/certificates/k.pem', '/ws'))).toBe(said('certs/k.pem'));
  });
  it('sees a folder that is itself inside the certificates folder', () => {
    expect(secretPathRefusal('k.pem', at('/x/.claude/certificates/sub/k.pem', '/x/.claude/certificates/sub'))).not.toBeNull();
    expect(secretPathRefusal('.', at('/x/.claude/certificates', '/x/.claude/certificates'))).not.toBeNull();
  });
  it("refuses a short name inside the folder, but not one in the folder's own path", () => {
    expect(secretPathRefusal('ENV~1', at(`${root}\\ENV~1`))).toMatch(/short name/);
    expect(secretPathRefusal('src\\CERTIF~1\\k.pem', at(`${root}\\src\\CERTIF~1\\k.pem`))).toMatch(/short name/);
    const short = 'C:\\Users\\RUNNER~1\\ws';
    expect(secretPathRefusal('a.txt', at(`${short}\\a.txt`, short))).toBeNull();
    expect(secretPathRefusal(`${short}\\a.txt`, at(`c:\\users\\runner~1\\ws\\a.txt`, short))).toBeNull();
    expect(secretPathRefusal('.', at(short, short))).toBeNull();
    // A path that isn't under the folder named is judged whole.
    expect(secretPathRefusal('a.txt', at(`${short}\\a.txt`))).toMatch(/short name/);
  });
  it('takes a folder whose name only starts like the root for another folder', () => {
    // Under `E:\ws` this would leave `~1\a`, which is no short name.
    expect(secretPathRefusal('a', at('E:\\ws~1\\a', 'E:\\ws'))).toMatch(/short name/);
    expect(secretPathRefusal('a', at('/x/ws~1/a', '/x/ws'))).toMatch(/short name/);
    // A root that ends in its separator, a drive's top.
    expect(secretPathRefusal('a.txt', at('E:\\a.txt', 'E:\\'))).toBeNull();
    expect(secretPathRefusal('a.txt', at('C:\\RUNNER~1\\a.txt', 'C:\\RUNNER~1\\'))).toBeNull();
  });
  it('lets ordinary files through, in a worktree under .claude too', () => {
    const tree = '/x/.claude/worktrees/w';
    for (const p of ['src/a.ts', '.envrc', 'notes~old.txt', 'my-long-name~1.txt', '.claude/private/p.md']) expect(secretPathRefusal(p, at(`${tree}/${p}`, tree)), p).toBeNull();
  });
});
