import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import type { SkillLibrary } from '@otherbench/core/domain/skills.js';
import type { ApprovalChoice, ApprovalRequest, ToolContext } from '@otherbench/core/ports/tool-provider.js';
import { FakeSandbox, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { OtherBenchToolProvider } from '@otherbench/tools/provider.js';
import type { HookCall, RunningReply } from '../src/hook-gate.js';

export const windows = process.platform === 'win32';
export const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });

/**
 * Who Windows lets at a file or folder, a line each, but for SYSTEM and Administrators: they can open anything, and
 * Windows itself puts them on a new folder where its parent hands no rights down, as on a hosted runner.
 */
export function rightsOf(path: string): string[] {
  const lines = execFileSync('icacls', [path], { encoding: 'utf8' }).split(/\r?\n/).filter((line) => /:\(/.test(line));
  return lines.filter((line) => !/(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators):/i.test(line));
}

/** A chat with a folder, its own folders kept secret, and OtherBench's real approval behind it. */
export class HookChat {
  readonly base = realpathSync.native(mkdtempSync(join(tmpdir(), 'ob-codex-hook-')));
  readonly work = this.folder('project');
  readonly home = this.folder('data', 'codex-home');
  readonly store = new InMemoryStore();
  /** The MCP servers a policy can name, each with its tools. What one ran is in `ran`. */
  mcp: { id: string; name: string; tools: { name: string; description: string; inputSchema: object }[] }[] = [];
  readonly ran: string[] = [];
  /** The hosts each command in OtherBench's sandbox asks for. */
  readonly sandboxAsks: { host: string }[] = [];
  readonly provider = new OtherBenchToolProvider(this.store, new PermissionBroker(this.store, { library: join(this.base, 'data', 'library') }), { listFor: (ids) => this.mcp.filter((one) => ids.includes(one.id)).map(({ id, name, tools }) => ({ id, name, client: { tools, callTool: async (tool: string) => (this.ran.push(tool), [{ type: 'text', text: 'ok' }]) } })) as never, refresh: async () => {}, shutdown: async () => {} }, { skills: { find: (root, name) => this.findSkill(root, name) }, sandbox: new FakeSandbox({ ready: true, askHosts: this.sandboxAsks }), chats: { list: async () => ({ chats: [], apps: [] }), send: async () => (this.ran.push('message_chats'), { refused: 'Not in a test.' }) } });
  readonly stop = new AbortController();
  readonly cards: ApprovalRequest[] = [];
  /** What the person answers at once; null leaves a card waiting. */
  answer: ApprovalChoice | null = { choice: 'once' };

  constructor() {
    this.provider.onApprovalEvent((event) => {
      if (event.type !== 'request') return;
      this.cards.push(event.request);
      const { answer } = this;
      if (answer) queueMicrotask(() => this.provider.resolveApproval(event.request.id, answer));
    });
  }

  folder(...names: string[]): string {
    const path = join(this.base, ...names);
    mkdirSync(path, { recursive: true });
    return path;
  }

  /** A skill in the library, or in the project, with a second file. */
  skill(name: string, level: 'machine' | 'project' = 'machine'): string {
    const folder = this.folder(...(level === 'machine' ? ['data', 'library'] : ['project', '.agents']), 'skills', name);
    writeFileSync(join(folder, 'SKILL.md'), `Do ${name}.`);
    writeFileSync(join(folder, 'more.md'), `More of ${name}.`);
    return folder;
  }

  private findSkill: SkillLibrary['find'] = async (_root, name) => {
    for (const [level, base] of [['project', join(this.work, '.agents')], ['machine', join(this.base, 'data', 'library')]] as const) {
      const folder = join(base, 'skills', name);
      if (existsSync(folder)) return { skill: { name, description: 'd', license: null, level, folder, hash: 'h' }, body: readFileSync(join(folder, 'SKILL.md'), 'utf8') };
    }
    return null;
  };

  /** What git takes for a repository, with no commit in it. */
  repository(git = join(this.work, '.git')): string {
    for (const name of ['objects', 'refs']) mkdirSync(join(git, name), { recursive: true });
    writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(git, 'config'), '');
    return git;
  }

  reply(over: Partial<Omit<RunningReply, 'ctx'>> & { ctx?: Partial<ToolContext> } = {}): RunningReply {
    return {
      turnId: Promise.resolve('t1'),
      approvals: this.provider,
      policy: policy(),
      ownTools: new Set(['mcp__otherbench__read_file']),
      secretFolders: [join(this.base, 'data')],
      checks: new Map(),
      ...over,
      ctx: { chatId: 'c1', messageId: 'm1', profileId: 'p1', workspaceRoot: this.work, signal: this.stop.signal, ...over.ctx },
    };
  }

  call(toolName: string, toolInput: unknown, over: Partial<HookCall> = {}): HookCall {
    return { turnId: 't1', toolUseId: 'call1', toolName, toolInput, cwd: this.work, ...over };
  }

  shell(command: string, over: Partial<HookCall> = {}): HookCall {
    return this.call('Bash', { command }, over);
  }

  audit(): { tool: string; grantedBy: string; summary: string }[] {
    return this.store.audit.list('c1').map((row) => ({ tool: row.toolName, grantedBy: row.grantedBy, summary: row.resultSummary }));
  }

  /** An Always for a tool, with no limit. */
  grant(toolName: string, constraint: { commandExact: string } | null = null): void {
    this.store.grants.create({ id: `g-${toolName}`, chatId: null, profileId: 'p1', toolName, source: 'agent', scope: 'always', constraint, expiresAt: null });
  }

  clean(): void {
    this.stop.abort();
    rmSync(this.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export const patch = (...lines: string[]): { command: string } => ({ command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });
