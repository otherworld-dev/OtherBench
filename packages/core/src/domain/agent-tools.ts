import type { RiskClass } from '../ports/tool-provider.js';
import type { ToolPolicy } from '../types/config.js';

/**
 * How OtherBench treats each Claude Code built-in tool, and Codex's file tools.
 * Claude Code and Codex execute these themselves; OtherBench only decides whether each call may run (PermissionBroker,
 * `source: 'agent'`). Anything unrecognised is `other`/`mutate` so a new
 * Claude Code tool fails closed into an approval card.
 */
export type AgentToolCategory = 'file-read' | 'file-write' | 'shell' | 'web' | 'mcp' | 'agent-message' | 'internal' | 'other';

const FILE_READ = ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'];
const FILE_WRITE = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
// Codex's file calls. `CodexRead` is the name OtherBench gives a shell command of Codex's that only reads (`codex-commands.ts`).
const CODEX_READ = ['CodexRead', 'view_image'];
const CODEX_WRITE = ['apply_patch'];
/** The name OtherBench gives a Codex command that wants to run outside Codex's sandbox: a card each time, whatever was granted. */
export const OUTSIDE_SANDBOX_TOOL = 'CodexOutsideSandbox';
const SHELL = ['Bash', 'BashOutput', 'KillShell', 'PowerShell', 'Monitor'];
const MCP_RESOURCE = ['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool'];
const WEB = ['WebFetch', 'WebSearch'];
// No side effects of their own; a Task/Agent subagent's own tool calls are gated
// individually. AskUserQuestion is answered through OtherBench's question card (the
// engine's gate, spec 2026-10-12-thread-cards-design section 6). SubagentHandback is
// how a subagent hands its final report back to the agent that started it (Claude
// Code gives subagents it in auto mode): it carries text and touches nothing else.
const INTERNAL = ['TodoWrite', 'Task', 'Agent', 'ToolSearch', 'Skill', 'AskUserQuestion', 'SubagentHandback'];
// SendMessage carries text to another agent: usually a helper this reply
// started, but it can also reach other Claude sessions on the machine, so it
// isn't INTERNAL. It is a known tool, though: auto mode may hand it to Claude
// Code's classifier, and a chat or Always grant for it is kept.
const AGENT_MESSAGE = ['SendMessage'];
// Claude Code's own plan mode writes its plan outside the workspace and switches
// the session's permission mode, which OtherBench doesn't track; OtherBench's Plan mode
// (propose_plan) replaces it. Out of INTERNAL too, so a call that somehow
// arrives is `other` and gets a card.
const ALWAYS_DISALLOWED = ['EnterPlanMode', 'ExitPlanMode'];

/**
 * The internal tools a clean chat (no folder) is given besides web search and
 * fetch. ToolSearch is what lets Claude Code hold relayed MCP tools back until
 * the model looks one up, instead of sending every schema with every request.
 */
export const CLEAN_CHAT_AGENT_TOOLS: readonly string[] = ['TodoWrite', 'AskUserQuestion', 'ToolSearch'];

/**
 * Every file a Codex file call names, for one call can name several: `path` is only the first. Null for any other
 * tool, whose arguments say so in their own way. An entry that isn't text means the call can't be checked.
 */
export function codexCallPaths(name: string, args: unknown): readonly unknown[] | null {
  if (!CODEX_READ.includes(name) && !CODEX_WRITE.includes(name)) return null;
  const paths = typeof args === 'object' && args !== null ? (args as { paths?: unknown }).paths : undefined;
  return Array.isArray(paths) && paths.length > 0 ? paths : [undefined];
}

/** Argument keys Claude Code tools use for a filesystem path. */
export const AGENT_PATH_ARG_KEYS: readonly string[] = ['file_path', 'notebook_path', 'path'];

/**
 * True for a workspace-relative path that an AI itself reads as its setup:
 * anything under a `.claude` directory (settings and settings.local.json with
 * their hooks, skills, commands, agents), a `.codex` one but for its
 * worktrees, or an `.agents` one but for its notes (`.md` files directly in `.agents/memory/`); a `.mcp.json`
 * file; or a `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md` or
 * `AGENTS.override.md` file in any directory. Writing one of these can make an
 * AI run commands on a later turn with no card (a hook, a skill's inline
 * shell, an MCP server command), so the broker never lets a stored grant cover
 * a write to one, whichever AI makes it.
 *
 * Case-insensitive, and each segment is compared the way Windows opens it:
 * trailing dots and spaces dropped, and an NTFS stream suffix (`:$DATA`) cut,
 * so `.claude./settings.json` or `CLAUDE.md::$DATA` still count. Pass the
 * path relative to the workspace root -- an absolute path would match a
 * `.claude` directory the workspace itself happens to sit under.
 *
 * Any segment that looks like a Windows 8.3 short name (`CLAUDE~1`,
 * `MCP~1.JSO`) also counts. `containPath` resolves with `realpathSync`, which
 * leaves short names unexpanded, so `CLAUDE~1/settings.local.json` would
 * otherwise reach here looking harmless while Windows opens
 * `.claude/settings.local.json`. A short name can't be mapped back to its long
 * name without the filesystem, so this fails closed: a write through any
 * short-name segment always gets a card.
 */
export function isProtectedAgentPath(relPath: string): boolean {
  const segments = pathSegments(relPath);
  const last = segments[segments.length - 1];
  if (segments.some((s) => /~\d/.test(s)) || SETUP_FILES.has(last ?? '')) return true;
  // A raw path key isn't resolved, so a `..` anywhere (Windows also reads `...` and `.. ` that way) means no data exemption.
  const climbs = relPath.split(/[\\/]+/).some((s) => /^\.{2,}[. ]*$/.test(s));
  return segments.some((s, i) => SETUP_FOLDERS.has(s) && (climbs || !isSetupFolderData(segments, i)));
}

const SETUP_FILES: ReadonlySet<string> = new Set(['.mcp.json', 'claude.md', 'claude.local.md', 'agents.md', 'agents.override.md']);
const SETUP_FOLDERS: ReadonlySet<string> = new Set(['.claude', '.codex', '.agents']);

/**
 * The end of a folder's path from the last AI setup folder in it
 * (`.claude/skills/x`), or '' when it is in none. Put before a path relative
 * to that folder, it lets `isProtectedAgentPath` judge the path by where the
 * folder sits: `run.sh` in a `.claude/skills/x` is setup, `src/a.ts` in a
 * `.claude/worktrees/x` isn't. Pass a path with its links resolved.
 */
export function setupFolderTail(dir: string): string {
  const segments = pathSegments(dir);
  const at = Math.max(...[...SETUP_FOLDERS].map((name) => segments.lastIndexOf(name)));
  return at === -1 ? '' : segments.slice(at).join('/');
}

/** Whether a path in the setup folder at `at` is one of the kinds of data kept there that no AI reads as its setup. */
function isSetupFolderData(segments: readonly string[], at: number): boolean {
  if (segments[at] === '.claude') return isClaudeDataPath(segments, at);
  if (segments[at] === '.agents') return isAgentsNote(segments, at);
  // Codex's git worktrees (`.codex/worktrees/<name>/`), as Claude Code's: a worktree's own setup files are still judged.
  return segments[at + 1] === 'worktrees' && segments.length > at + 2;
}

/** A project's notes: a `.md` file directly in `.agents/memory/`. `at` is the index of the `.agents` segment. */
function isAgentsNote(segments: readonly string[], at: number): boolean {
  return segments.length === at + 3 && segments[at + 1] === 'memory' && (segments[at + 2] ?? '').endsWith('.md');
}

/**
 * The folders under `.claude` that Claude Code never reads as configuration:
 * the claude-setup standard's `.claude/private/` (plans, specs) and
 * `.claude/scratch/` (throwaway scripts and probes), anything inside either;
 * plain `.md` notes directly in `.claude/memory/` (auto memory), and in a
 * project's `memory/` under the Claude config folder's `projects/` (Claude
 * Code's own auto memory, `.claude/projects/<name>/memory/`); and, as
 * Claude Code itself exempts them from its protected paths,
 * `.claude/worktrees/` (the git worktrees its helpers work in) and `.md`
 * notes in `.claude/agent-memory/`. A write there follows the usual rules
 * (Auto, grants) instead of always asking. A worktree's own `.claude`,
 * `CLAUDE.md` or `.mcp.json` is still protected (see below).
 * `.claude/history/` is NOT one: the standard's /pull copies it back into
 * Claude Code's session store, so a forged transcript there would be resumed.
 * `at` is the index of the `.claude` segment; a further `.claude` deeper in
 * the path is checked on its own, so `.claude/private/.claude/settings.json`
 * stays protected (and isProtectedAgentPath refuses the exemption to any
 * path that climbs with `..`).
 */
function isClaudeDataPath(segments: readonly string[], at: number): boolean {
  const folder = segments[at + 1];
  const rest = segments.length - (at + 2);
  if (folder === 'private' || folder === 'scratch' || folder === 'worktrees') return rest >= 1;
  if (folder === 'agent-memory') return rest >= 1 && (segments[segments.length - 1] ?? '').endsWith('.md');
  if (folder === 'projects') return rest === 3 && segments[at + 3] === 'memory' && (segments[at + 4] ?? '').endsWith('.md');
  return folder === 'memory' && rest === 1 && (segments[at + 2] ?? '').endsWith('.md');
}

/**
 * True for a path no AI's file tools may touch at all, read or write, in the
 * claude-setup standard: anything under `.claude/certificates/`, and a
 * `.env` or `.env.*` file in any folder. OtherBench refuses these itself, so
 * it doesn't depend on Claude Code applying the project's own deny rules
 * after OtherBench's hook has answered; every other AI has only OtherBench's
 * refusal. By name alone, on a relative or an
 * absolute path; a Windows 8.3 short name could hide either, which is
 * hasShortNameSegment's to catch.
 */
export function isSecretAgentPath(path: string): boolean {
  const segments = pathSegments(path);
  const last = segments[segments.length - 1] ?? '';
  if (last === '.env' || last.startsWith('.env.')) return true;
  return segments.some((s, i) => s === '.claude' && segments[i + 1] === 'certificates');
}

/**
 * True when a segment has the shape of a Windows 8.3 short name (`CERTIF~1`,
 * `ENV~1.LOC`), which Windows opens as a long name that can't be known without
 * the filesystem. Pass the path relative to its folder, so a folder root that
 * is itself a short name (`C:\Users\RUNNER~1\...`) doesn't count.
 */
export function hasShortNameSegment(path: string): boolean {
  return pathSegments(path).some((s) => /^[^.]{1,6}~\d+(\.[^.]{1,3})?$/.test(s));
}

/**
 * Why no AI's file tool may touch this path, or null when one may: it is a
 * secret by the name given, by where it leads or by its place in its folder,
 * or a short name in it could hide one. `raw` is the path as the call gave it;
 * `contained` is where it leads and the folder it is in, both with links
 * resolved (`containPathIn`, then `containPath(root, '.')`). A folder's own
 * path may hold a short name; a `path` that isn't under `root` is judged whole.
 * Text only, with no Node module, as the web UI loads this file too.
 */
export function secretPathRefusal(raw: string, contained: { root: string; path: string }): string | null {
  const { root, path } = contained;
  const rest = path.slice(root.length);
  // `E:\ws~1\a` isn't under `E:\ws`: a separator ends the root, or starts the rest.
  const isUnder = path.slice(0, root.length).toLowerCase() === root.toLowerCase() && (rest === '' || /[\\/]$/.test(root) || /^[\\/]/.test(rest));
  const inFolder = isUnder ? rest : path;
  if (isSecretAgentPath(raw) || isSecretAgentPath(path) || isSecretAgentPath(inFolder)) return `"${raw}" is a secret file that OtherBench keeps from every AI.`;
  if (hasShortNameSegment(inFolder)) return `"${raw}" uses a Windows short name, which could stand for a secret file. Use the long name.`;
  return null;
}

/** A path's segments compared the way Windows opens them: an NTFS stream suffix cut, trailing dots and spaces dropped, lower case. */
export function pathSegments(path: string): string[] {
  return path
    .split(/[\\/]+/)
    .map((s) => s.replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase())
    .filter((s) => s.length > 0);
}

export function classifyAgentTool(name: string): { category: AgentToolCategory; risk: RiskClass } {
  if (FILE_READ.includes(name) || CODEX_READ.includes(name)) return { category: 'file-read', risk: 'read' };
  if (FILE_WRITE.includes(name) || CODEX_WRITE.includes(name)) return { category: 'file-write', risk: 'mutate' };
  if (SHELL.includes(name)) return { category: 'shell', risk: 'execute' };
  if (WEB.includes(name)) return { category: 'web', risk: 'mutate' };
  if (name.startsWith('mcp__') || MCP_RESOURCE.includes(name)) return { category: 'mcp', risk: 'mutate' };
  if (INTERNAL.includes(name)) return { category: 'internal', risk: 'read' };
  if (AGENT_MESSAGE.includes(name)) return { category: 'agent-message', risk: 'mutate' };
  return { category: 'other', risk: 'mutate' };
}

/** The policy-ceiling check for an agent tool; null = policy permits it. */
export function agentPolicyDenial(name: string, policy: ToolPolicy): string | null {
  switch (classifyAgentTool(name).category) {
    case 'file-read':
      return policy.fs === 'off' ? 'File tools are disabled by policy.' : null;
    case 'file-write':
      return policy.fs === 'readwrite' ? null : `"${name}" changes files, but policy only permits ${policy.fs === 'off' ? 'no' : 'read'} file access.`;
    case 'shell':
      if (!policy.shell) return 'Shell (Bash) is disabled by policy.';
      return policy.shellRuns === 'sandbox' ? "This profile runs shell commands in OtherBench's sandbox: use the run_command tool instead." : null;
    case 'web':
      return policy.agentWeb === false ? 'Web tools are disabled by policy.' : null;
    case 'mcp':
      return policy.agentMcp === false ? 'MCP tools are disabled by policy.' : null;
    case 'agent-message':
    case 'internal':
    case 'other':
      return null;
  }
}

/**
 * Tools to hide from Claude Code entirely (SDK `disallowedTools`), so the
 * model isn't offered tools every call to which would be denied. Individual
 * `mcp__*` tools are not listed here: under `agentMcp: false` the engine loads
 * no MCP servers at all (`strictMcpConfig`), and the gate still denies any
 * MCP call (agentPolicyDenial).
 */
export function agentDisallowedTools(policy: ToolPolicy): string[] {
  const out = [...ALWAYS_DISALLOWED];
  if (policy.fs !== 'readwrite') out.push(...FILE_WRITE);
  if (policy.fs === 'off') out.push(...FILE_READ);
  // Under the sandbox, OtherBench's sandboxed run_command (relayed) is the shell.
  if (!policy.shell || policy.shellRuns === 'sandbox') out.push(...SHELL);
  if (policy.agentWeb === false) out.push(...WEB);
  if (policy.agentMcp === false) out.push(...MCP_RESOURCE);
  return out;
}
