import { realpathSync, statSync } from 'node:fs';
import { win32 } from 'node:path';
import { isProtectedAgentPath, isSecretAgentPath, setupFolderTail } from '@otherbench/core/domain/agent-tools.js';
import { relativeSegments } from '@otherbench/core/domain/workspace.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { ResolvedFolder } from '@otherbench/core/types/workspace.js';
import type { AppServer } from './app-server.js';

/**
 * A chat's limits as Codex settings. Codex's own sandbox is the firm limit under OtherBench's approval cards: what is
 * written here holds even for a call that was approved, or that the hook never saw. Windows only, as the sandbox is.
 *
 * The settings hold only if a thread is started and resumed in `cwd` WITHOUT a `sandbox` or `sandboxPolicy` of its
 * own: either would replace the permission profile, and with it every rule below.
 *
 * What it can't do: a rule for a name in any folder can only deny reading, so a setup file (`AGENTS.md`, `.claude`)
 * is read-only at the top of each chat folder but not further down. And a chat with a shell can read whatever the
 * user can outside the chat's folders, bar `secretFolders`.
 */

/** A program Codex runs for OtherBench: Node, the program's file, and its mode. */
export interface HelperCommand {
  command: string;
  args: string[];
}

export interface StartConfigInput {
  policy: ToolPolicy;
  workspaceRoot: string | null;
  folders: readonly ResolvedFolder[];
  /** An empty folder, for a chat that may not use its own. */
  scratch: string;
  /** Folders no command may read: the Codex home and OtherBench's data folder. */
  secretFolders: readonly string[];
  /** Prints the token for OpenAI. */
  token: HelperCommand;
  /** Answers whether a call may run. */
  hook: HelperCommand;
  /** OtherBench's own tools; their token goes in Codex's environment as TOOLS_TOKEN_ENV. */
  toolsUrl: string;
}

export interface StartConfig {
  /** Where Codex, and each of its threads, starts. */
  cwd: string;
  /** `key=value` settings for StartAppServer. Nothing secret is in them. */
  config: string[];
  /** Whether Codex has its own shell. */
  shell: boolean;
}

/** The variable that holds the token for OtherBench's tools. Hidden from the commands Codex runs. */
export const TOOLS_TOKEN_ENV = 'OTHERBENCH_TOOLS_TOKEN';

/** The only address a sign-in or key is sent to. Never a connection's own: a paired machine can change that. */
const OPENAI_URL = 'https://api.openai.com/v1';
const PROVIDER = 'openai_chatgpt_plan';
const PROFILE = 'otherbench';
/** A `.env` deeper than this is readable. */
const SCAN_DEPTH = 64;
const HOOK_TIMEOUT_S = 3600;
const TOOL_TIMEOUT_S = 21_600;

/** Read-only at the top of each chat folder. `.git` too: its settings and hooks name programs that git runs outside the sandbox. */
const SETUP_NAMES = ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md', '.claude', '.codex', '.agents', '.mcp.json', '.git'];
/** The folders in those that no AI reads as its setup (`isSetupFolderData`). Its `.md` notes can't be told apart from other files here, so they stay read-only. */
const DATA_FOLDERS = ['.claude\\private', '.claude\\scratch', '.claude\\worktrees', '.codex\\worktrees'];

const FEATURES_OFF = [
  'plugins', 'remote_plugin', 'apps', 'memories', 'multi_agent', 'multi_agent_v2', 'goals', 'sleep_tool', 'image_generation', 'computer_use',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'in_app_browser', 'daemon_auto_start', 'daemon_updates',
  // It installs the MCP servers a skill asks for.
  'skill_mcp_dependency_install',
  // Text typed into a program that was approved would never reach the hook.
  'unified_exec_tty',
];

/** Added to Codex's own list, which hides names with KEY, SECRET or TOKEN in them. In any letter case. */
const HIDDEN_FROM_COMMANDS = ['OTHERBENCH*', 'OPENAI*', 'CODEX*', 'ANTHROPIC*', 'CLAUDE*', '*TOKEN*', '*KEY*', '*SECRET*', '*PASSW*', '*PROXY*'];

/** How Codex must be started to keep to a chat's limits. Throws, in words for the user, when it can't be kept to them. */
export function startConfig(input: StartConfigInput): StartConfig {
  const { policy } = input;
  const root = policy.fs === 'off' ? null : input.workspaceRoot;
  const shell = root !== null && policy.shell && policy.shellRuns !== 'sandbox';
  const cwd = root ?? input.scratch;
  const settings: [name: string, value: TomlValue][] = [
    ['windows.sandbox', 'mxc'],
    ['default_permissions', PROFILE],
    [`permissions.${PROFILE}`, permissionProfile(input, root, shell)],
    // In a trusted folder Codex would start whatever the folder's own `.codex` names. It looks a folder up in lower case first.
    ['projects', Object.fromEntries([cwd, realPath(cwd)].flatMap((path) => [path, path.toLowerCase()]).map((path) => [path, { trust_level: 'untrusted' }]))],
    ['project_root_markers', []],
    ['project_doc_max_bytes', 0],
    ['features.shell_tool', shell],
    ...FEATURES_OFF.map((name): [string, TomlValue] => [`features.${name}`, false]),
    ['agents.enabled', false],
    ['web_search', 'disabled'],
    ['analytics.enabled', false],
    ['feedback.enabled', false],
    ['check_for_update_on_startup', false],
    ['shell_environment_policy', { inherit: 'all', ignore_default_excludes: false, exclude: HIDDEN_FROM_COMMANDS }],
    ['model_provider', PROVIDER],
    [
      `model_providers.${PROVIDER}`,
      {
        name: 'OpenAI',
        base_url: OPENAI_URL,
        wire_api: 'responses',
        requires_openai_auth: false,
        supports_websockets: false,
        auth: { command: input.token.command, args: input.token.args, timeout_ms: 10_000, refresh_interval_ms: 300_000 },
      },
    ],
    ['features.hooks', true],
    ['hooks.PreToolUse', [{ matcher: '*', hooks: [{ type: 'command', command: commandLine(input.hook), timeout: HOOK_TIMEOUT_S, onFailure: 'block' }] }]],
    ['mcp_servers.otherbench', { url: input.toolsUrl, bearer_token_env_var: TOOLS_TOKEN_ENV, tool_timeout_sec: TOOL_TIMEOUT_S, default_tools_approval_mode: 'approve' }],
  ];
  return { cwd, config: settings.map(([name, value]) => `${name}=${toml(value)}`), shell };
}

type Access = 'deny' | 'read' | 'write';
const STRICTEST: readonly Access[] = ['deny', 'read', 'write'];

/** The paths a permission profile names. Of two rules for one path the stricter is kept; Codex itself lets the innermost path win. */
class Rules {
  private readonly rules = new Map<string, [path: string, access: Access]>();

  add(path: string, access: Access): void {
    const key = path.toLowerCase();
    const had = this.rules.get(key)?.[1];
    if (had === undefined || STRICTEST.indexOf(access) < STRICTEST.indexOf(had)) this.rules.set(key, [path, access]);
  }

  entries(): Record<string, Access> {
    return Object.fromEntries(this.rules.values());
  }
}

/** `root` is the workspace, or null when the chat may not use its folders. */
function permissionProfile(input: StartConfigInput, root: string | null, shell: boolean): TomlValue {
  const rules = new Rules();
  const secrets = input.secretFolders.map(realPath);
  for (const secret of secrets) rules.add(secret, 'deny');
  const folders = root === null ? [] : chatFolders(root, input.folders);
  if (root === null) rules.add(realPath(input.scratch), 'read');

  // One that is read-only wins over the same folder given as writable.
  const readOnly = folders.filter((folder) => !folder.writable).map((folder) => folder.path);
  for (const { path, writable } of folders) {
    if (secrets.some((secret) => samePath(secret, path))) throw new Error(`Codex can't work in "${path}": it is OtherBench's own folder.`);
    const write = shell && input.policy.fs === 'readwrite' && writable && !readOnly.some((other) => samePath(other, path)) && !secrets.some((secret) => isInside(secret, path));
    if (write) refuseOwnProgram(path, [input.token, input.hook]);
    rules.add(path, isSecretAgentPath(path) ? 'deny' : write ? 'write' : 'read');
    if (statSync(path).isFile()) continue;

    const pattern = globLiteral(path);
    for (const name of ['.env', '.env.*', '.claude\\certificates\\**']) rules.add(win32.join(pattern, '**', name), 'deny');
    // By name as well: a pattern only covers what is there when a command starts.
    rules.add(win32.join(path, '.claude', 'certificates'), 'deny');
    if (!write) continue;
    for (const name of SETUP_NAMES) rules.add(win32.join(path, name), 'read');
    for (const name of DATA_FOLDERS) {
      const data = win32.join(path, name);
      if (!readOnly.some((other) => isInside(other, data) && isInside(path, other))) rules.add(data, 'write');
    }
  }
  return {
    // With no shell nothing needs the rest of the disk, so only the chat's folders and Windows' own files are readable.
    ...(shell ? { extends: ':read-only' } : {}),
    filesystem: { glob_scan_max_depth: SCAN_DEPTH, ...(shell ? {} : { ':minimal': 'read' }), ':tmpdir': 'deny', ...rules.entries() },
    network: { enabled: false },
  };
}

/** The workspace and the extra folders, with their links followed, and whether each may be written as far as the chat goes. */
function chatFolders(root: string, extra: readonly ResolvedFolder[]): { path: string; writable: boolean }[] {
  return [{ root, access: 'readwrite' as const }, ...extra].map((folder: ResolvedFolder) => {
    const path = usableFolder(folder.root);
    return { path, writable: folder.access === 'readwrite' && !folder.notes && !folder.skill && !isSetup(path) };
  });
}

/** Whether a chat's folder is itself something an AI reads as its setup (a `.claude/skills/x`, or a file `AGENTS.md`), or git's own. */
function isSetup(path: string): boolean {
  const tail = setupFolderTail(path);
  return /\\\.git(\\|$)/i.test(path) || isProtectedAgentPath(win32.basename(path)) || (tail !== '' && isProtectedAgentPath(`${tail}/x`));
}

/** The folder's real path, once it is one that Codex's rules can name. */
function usableFolder(given: string): string {
  const refuse = (why: string): never => {
    throw new Error(`Codex can't keep to the folder "${given}": ${why}`);
  };
  const check = (path: string): void => {
    if (!/^[A-Za-z]:[\\/]/.test(path)) refuse('only folders on a drive letter (like C:\\Users\\you\\project) can be used.');
    if (win32.resolve(path) === win32.parse(path).root) refuse('it is a whole drive. Choose a folder on it.');
    // Codex reads a path with one of these as a pattern, and has no way to write the plain character.
    if (/[[\]*?]/.test(path)) refuse('its path has a [ or ] in it. Rename the folder, or use another AI here.');
  };
  check(given);
  let path: string;
  try {
    path = realpathSync.native(given);
  } catch {
    return refuse('it could not be opened.');
  }
  check(path);
  return path;
}

/** Codex runs these outside its sandbox, so a command that could change them could do anything. */
function refuseOwnProgram(folder: string, helpers: readonly HelperCommand[]): void {
  const program = helpers.flatMap((helper) => [helper.command, ...helper.args]).find((part) => win32.isAbsolute(part) && isInside(folder, realPath(part)));
  if (program !== undefined) throw new Error(`Codex can't change files in "${folder}": OtherBench runs from there (${program}). Use an OtherBench installed elsewhere, or a profile with files read-only.`);
}

/** The path with its links followed, or as given when it isn't there. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return win32.normalize(path);
  }
}

/** Whether `path` is `folder` or in it. */
function isInside(folder: string, path: string): boolean {
  return relativeSegments(folder, path) !== null;
}

function samePath(a: string, b: string): boolean {
  return relativeSegments(a, b)?.length === 0;
}

/** A path as the plain part of a pattern: braces would mean alternatives. */
function globLiteral(path: string): string {
  return path.replace(/[{}]/g, (brace) => `[${brace}]`);
}

/** The hook as one command line, with forward slashes, as the trial ran it. */
function commandLine({ command, args }: HelperCommand): string {
  return [command.replaceAll('\\', '/'), ...args.map((arg) => arg.replaceAll('\\', '/'))]
    .map((part) => {
      if (/["%\r\n]/.test(part)) throw new Error(`Codex can't be given the program "${part}": its path has a character a command line can't hold.`);
      return /^[\w./:-]+$/.test(part) ? part : `"${part}"`;
    })
    .join(' ');
}

type TomlValue = string | number | boolean | readonly TomlValue[] | { readonly [key: string]: TomlValue };

/** One TOML value on one line. Codex takes text it can't read as TOML for a plain string, so what can't be written is refused. */
function toml(value: TomlValue): string {
  if (typeof value === 'string') return tomlString(value);
  if (typeof value !== 'object') return String(value);
  if (isList(value)) return `[${value.map(toml).join(',')}]`;
  return `{${Object.entries(value).map(([key, entry]) => `${tomlString(key)}=${toml(entry)}`).join(',')}}`;
}

const isList = (value: object): value is readonly TomlValue[] => Array.isArray(value);

function tomlString(text: string): string {
  if (/\p{Surrogate}/u.test(text)) throw new Error(`Codex can't be given "${text}": it is not valid text.`);
  // JSON escapes all that TOML does, bar DEL.
  return JSON.stringify(text).replaceAll('\u007f', '\\u007F');
}

const NOT_READY: Readonly<Record<string, string>> = {
  notConfigured: "The Windows sandbox Codex needs isn't set up on this machine. It needs an up-to-date Windows 11.",
  updateRequired: 'The Windows sandbox Codex needs is out of date. Run Windows Update, restart, then try again.',
};

/** Throws, with the reason, unless this Codex has a working sandbox: without one it runs commands unprotected and says nothing. */
export async function checkSandbox(server: AppServer): Promise<void> {
  let status: unknown;
  try {
    status = (await server.request('windowsSandbox/readiness', undefined))?.status;
  } catch (err) {
    throw new Error(`Codex could not say whether its sandbox works, so nothing was run. ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (status === 'ready') return;
  throw new Error(`${NOT_READY[String(status)] ?? `Codex's sandbox isn't ready (${String(status)}).`} Nothing was run, since Codex would run commands without it.`);
}
