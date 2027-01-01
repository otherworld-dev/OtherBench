import { randomBytes } from 'node:crypto';
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { win32 } from 'node:path';
import { isProtectedAgentPath, isSecretAgentPath, setupFolderTail } from '@otherbench/core/domain/agent-tools.js';
import { codexHasShell } from '@otherbench/core/domain/engine-tools.js';
import { relativeSegments } from '@otherbench/core/domain/workspace.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import type { ResolvedFolder } from '@otherbench/core/types/workspace.js';
import { CodexRequestError, type AppServer } from './app-server.js';

/**
 * A chat's limits as Codex settings. Codex's own sandbox is the firm limit under OtherBench's approval cards: what is
 * written here holds even for a call that was approved, or that the hook never saw. Windows only, as the sandbox is.
 *
 * The settings hold only if a thread is started and resumed in `cwd` WITHOUT a `sandbox` or `sandboxPolicy` of its
 * own: either would replace the permission profile, and with it every rule below.
 *
 * What it can't do: a rule for a name in any folder can only deny reading, so a setup file (`AGENTS.md`, `.claude`)
 * is read-only at the top of each chat folder but not further down; OtherBench's setup watch looks at those. A
 * `.claude/certificates` further down is closed by those two names together, so a command that renames that `.claude`
 * can read it. And a chat with a shell can read whatever the user can outside the chat's folders, bar `secretFolders`.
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
  /** Folders of notes this chat keeps closed, there or not (`EngineRequest.incognito`). None for any other chat. */
  closedFolders: readonly string[];
  /** Prints the token for OpenAI. */
  token: HelperCommand;
  /** Answers whether a call may run. */
  hook: HelperCommand;
  /** OtherBench's own tools; their token goes in Codex's environment as TOOLS_TOKEN_ENV. */
  toolsUrl: string;
  /** Whether Codex may search the web. */
  web: boolean;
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

/**
 * What Codex calls the server of OtherBench's tools, as in `mcp__<this>__read_file`. The hook lets those through unasked,
 * so no config file may be able to name a server so: it is new each time OtherBench starts. Not for each Codex process,
 * as a tool's name is part of what OpenAI caches of a chat.
 */
export const TOOLS_SERVER_NAME = `otherbench_${randomBytes(8).toString('hex')}`;
/** What each of those tools' names begins with, and Codex's name for them together. */
export const TOOLS_NAMESPACE = `mcp__${TOOLS_SERVER_NAME}`;

/** The only address a sign-in or key is sent to. Never a connection's own: a paired machine can change that. */
const OPENAI_URL = 'https://api.openai.com/v1';
const PROVIDER = 'openai_chatgpt_plan';
/** The permission profile every thread must say it runs with. */
export const PERMISSION_PROFILE = 'otherbench';
/** A `.env` deeper than this is readable. */
const SCAN_DEPTH = 64;
const HOOK_TIMEOUT_S = 3600;
const TOOL_TIMEOUT_S = 21_600;
/** Windows takes 32,767 characters; the rest is for codex.exe's own path. */
const MAX_COMMAND_LINE = 31_000;
const MAX_LINKS = 40;
/** Codex reads a path with one of these as a pattern, and has no way to write the plain character. */
const PATTERN_CHARS = /[[\]*?]/;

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
  if (input.secretFolders.length === 0) throw new Error('Codex was not told which folders to keep secret.');
  for (const { command } of [input.token, input.hook]) if (!/^[A-Za-z]:[\\/]/.test(command)) throw new Error(`Codex needs the full path of "${command}".`);
  const root = policy.fs === 'off' ? null : input.workspaceRoot;
  const shell = codexHasShell(policy, input.workspaceRoot);
  const cwd = root ?? input.scratch;
  const settings: [name: string, value: TomlValue][] = [
    ['windows.sandbox', 'mxc'],
    ['default_permissions', PERMISSION_PROFILE],
    [`permissions.${PERMISSION_PROFILE}`, permissionProfile(input, root, shell)],
    // In a trusted folder Codex would start whatever the folder's own `.codex` names. It looks a folder up in lower case first.
    ['projects', Object.fromEntries([cwd, realPath(cwd)].flatMap((path) => [path, path.toLowerCase()]).map((path) => [path, { trust_level: 'untrusted' }]))],
    ['project_root_markers', []],
    ['project_doc_max_bytes', 0],
    ['features.shell_tool', shell],
    // A login shell would run the user's profile scripts, in the sandbox, before every command.
    ['allow_login_shell', false],
    // OtherBench gives each chat its skills. Codex would tell the model of those it finds in the folder and in its home.
    ['skills', { include_instructions: false, bundled: { enabled: false } }],
    ...FEATURES_OFF.map((name): [string, TomlValue] => [`features.${name}`, false]),
    // On, a changed effort goes in the history as an item, which a ChatGPT plan refuses: the thread would fail for good. Each
    // resume counts as such a change. Off, the effort is in each request, and items a thread already has are left out.
    ['features.reasoning_effort_override', false],
    // For a model that calls its tools from a script ("code mode"). OtherBench's stay out of that, so that it is told what
    // they do. And the script waits as long as a card may: once it hands back "still running", the model soon ends its
    // reply, and the card goes. No `enabled`: that would put every model in code mode, or none.
    ['features.code_mode', { direct_only_tool_namespaces: [TOOLS_NAMESPACE], default_exec_yield_time_ms: HOOK_TIMEOUT_S * 1000 }],
    ['agents.enabled', false],
    ['web_search', input.web ? 'live' : 'disabled'],
    // Codex has two web tools. This one is a call like any other, so the hook hears of it; the other OpenAI runs by itself.
    ['features.standalone_web_search', input.web],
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
    ['hooks.PreToolUse', [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand(input.hook), timeout: HOOK_TIMEOUT_S, onFailure: 'block' }] }]],
    [`mcp_servers.${TOOLS_SERVER_NAME}`, { url: input.toolsUrl, bearer_token_env_var: TOOLS_TOKEN_ENV, tool_timeout_sec: TOOL_TIMEOUT_S, default_tools_approval_mode: 'approve' }],
  ];
  const config = settings.map(([name, value]) => `${name}=${toml(value)}`);
  if (commandLineLength(config) > MAX_COMMAND_LINE) throw new Error("Codex can't be started with this many folders: use fewer or shorter folders.");
  return { cwd, config, shell };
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

  /** What a command may do to `path` itself, by the innermost rule. */
  at(path: string): Access {
    for (let at = path; ; at = win32.dirname(at)) {
      const access = this.rules.get(at.toLowerCase())?.[1];
      if (access !== undefined) return access;
      if (win32.dirname(at) === at) return 'read';
    }
  }

  entries(): Record<string, Access> {
    return Object.fromEntries(this.rules.values());
  }
}

/** `root` is the workspace, or null when the chat may not use its folders. */
function permissionProfile(input: StartConfigInput, root: string | null, shell: boolean): TomlValue {
  const rules = new Rules();
  const notes = input.closedFolders.map(realPath);
  const secrets = [...input.secretFolders.map(realPath), ...notes];
  // A rule that Codex reads as a pattern, or that names another machine, would leave the folder open unsaid.
  const unnameable = secrets.find((path) => PATTERN_CHARS.test(path)) ?? notes.find((path) => !/^[A-Za-z]:[\\/]/.test(path));
  if (unnameable !== undefined) throw new Error(`Codex can't keep "${unnameable}" closed: its rules can only name a folder on a drive letter, with no [ ] * or ? in its path. Use another AI here.`);
  for (const secret of secrets) rules.add(secret, 'deny');
  const folders = root === null ? [] : chatFolders(root, input.folders);
  if (root === null) rules.add(realPath(input.scratch), 'read');

  // One that is read-only wins over the same folder given as writable.
  const readOnly = folders.filter((folder) => !folder.writable).map((folder) => folder.path);
  const written: string[] = [];
  const closed = [...secrets];
  for (const { path, steps, writable } of folders) {
    if (secrets.some((secret) => samePath(secret, path))) throw new Error(`Codex can't work in "${path}": it is OtherBench's own folder.`);
    const write = shell && input.policy.fs === 'readwrite' && writable && !readOnly.some((other) => samePath(other, path)) && !secrets.some((secret) => isInside(secret, path));
    if (write) refuseOwnProgram(path, input);
    rules.add(path, [path, ...steps].some(isSecretAgentPath) ? 'deny' : write ? 'write' : 'read');
    for (const certificates of [...[path, ...steps].flatMap(certificatesAbove), win32.join(path, '.claude', 'certificates')]) {
      rules.add(certificates, 'deny');
      const end = linkEnd(certificates);
      if (isThere(certificates)) closed.push(certificates);
      if (samePath(end, certificates)) continue;
      rules.add(end, 'deny');
      closed.push(end);
    }
    if (statSync(path).isFile()) continue;

    const pattern = globLiteral(path);
    for (const name of ['.env', '.env.*', '.claude\\certificates\\**']) rules.add(win32.join(pattern, '**', name), 'deny');
    if (!write) continue;
    written.push(path);
    for (const name of SETUP_NAMES) {
      const setup = win32.join(path, name);
      // A rule on a link holds for what it leads to: a command could still delete the link and put its own setup there.
      if (lstatSync(setup, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Codex can't work in "${path}": "${setup}" is a link, which Codex could replace. Put the real file or folder there, or use a profile with files read-only.`);
      rules.add(setup, 'read');
    }
    for (const name of DATA_FOLDERS) {
      const data = win32.join(path, name);
      const shut = [...readOnly.filter((other) => isInside(path, other)), ...secrets].some((other) => isInside(other, data));
      // Codex follows a link in a rule, so a write rule for one would open wherever it leads.
      if (!shut && !hasLink(data)) rules.add(data, 'write');
    }
  }
  const workspace = folders[0]?.path ?? null;
  for (const { path, wanted } of folders) {
    if (wanted !== null && !written.includes(path)) refuseMovable(rules, written, workspace, path, 'read-only', wanted === 'read' ? `Make "${path}" writable, give` : 'Give');
  }
  for (const path of closed) refuseMovable(rules, written, workspace, path, 'closed', 'Give');
  return {
    // With no shell nothing needs the rest of the disk, so only the chat's folders and Windows' own files are readable.
    ...(shell ? { extends: ':read-only' } : {}),
    filesystem: { glob_scan_max_depth: SCAN_DEPTH, ...(shell ? {} : { ':minimal': 'read' }), ':tmpdir': 'deny', ...rules.entries() },
    network: { enabled: false },
  };
}

/**
 * A rule names a path, so it is lost when a command renames a folder above it. That can happen when the folder and the
 * one it is in may both be written; what is directly in a chat's folder, or in one that is itself read-only, is safe.
 */
function refuseMovable(rules: Rules, written: readonly string[], workspace: string | null, path: string, state: string, advice: string): void {
  for (let above = win32.dirname(path); win32.dirname(above) !== above; above = win32.dirname(above)) {
    if (rules.at(above) !== 'write' || rules.at(win32.dirname(above)) !== 'write') continue;
    const folder = written.filter((outer) => isInside(outer, win32.dirname(above))).sort((a, b) => b.length - a.length)[0] ?? above;
    throw new Error(`Codex can't keep "${path}" ${state} while "${folder}" above it can be changed. ${advice} Codex a smaller folder, or ${folder === workspace ? 'use a profile with files read-only' : `make "${folder}" read-only`}.`);
  }
}

interface ChatFolder {
  /** Where it really is. */
  path: string;
  /** The path as given, then as it reads after each link in it is followed. */
  steps: string[];
  /** The access it was given with. Null for one OtherBench added itself, which is only kept from being written by its own path. */
  wanted: ResolvedFolder['access'] | null;
  /** Whether it may be written, as far as the chat goes. */
  writable: boolean;
}

function chatFolders(root: string, extra: readonly ResolvedFolder[]): ChatFolder[] {
  const folders = [{ root, access: 'readwrite' as const }, ...extra].map((folder: ResolvedFolder): ChatFolder => {
    const path = usableFolder(folder.root);
    const steps = linkSteps(folder.root);
    // Its first step is the path as typed, which the second gives with short names spelled out.
    const added = folder.notes === true || folder.skill === true;
    return { path, steps, wanted: added ? null : folder.access, writable: folder.access === 'readwrite' && !added && ![path, ...steps.slice(1)].some(isSetup) };
  });
  // A command can't make a link, but it can rename one that is there. So a path that goes through a writable folder
  // must end where it says: in that folder's real place, with no link after it.
  const planted = ({ path, steps }: ChatFolder): boolean =>
    folders.some((outer) => outer.writable && [outer.path, outer.steps[0]!].some((start) => steps.some((step) => {
      const rest = relativeSegments(start, step);
      return rest !== null && !samePath(win32.join(outer.path, ...rest), path);
    })));
  return folders.map((folder) => ({ ...folder, writable: folder.writable && !planted(folder) }));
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
    if (PATTERN_CHARS.test(path)) refuse('its path has a [ or ] in it. Rename the folder, or use another AI here.');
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

/**
 * Codex runs these outside its sandbox, so a command that could change them could do anything. The hook program's
 * whole folder counts, bar for a folder beside it. OtherBench's own source is refused only while OtherBench runs from
 * that very checkout, whose files are then the running program; a worktree of it, or an installed OtherBench, is fine.
 */
function refuseOwnProgram(folder: string, { token, hook }: Pick<StartConfigInput, 'token' | 'hook'>): void {
  const absolute = (parts: readonly string[]): string[] => parts.filter((part) => win32.isAbsolute(part)).map(realPath);
  const programs = absolute([token, hook].flatMap(({ command, args }) => [command, ...args]));
  const homes = absolute([...token.args, ...hook.args]).map((program) => win32.dirname(program));
  if (![...programs, ...homes].some((path) => isInside(folder, path)) && !homes.some((home) => isInside(home, folder))) return;
  throw new Error(`Codex can't change files in "${folder}": OtherBench runs from there. Use an OtherBench installed elsewhere, or a profile with files read-only.`);
}

/** The `certificates` of each `.claude` that `path` is or is in: a worktree's repository keeps its own there. */
function certificatesAbove(path: string): string[] {
  const names = path.split('\\');
  return names.flatMap((name, i) => (name.toLowerCase() === '.claude' ? [win32.join(...names.slice(0, i + 1), 'certificates')] : []));
}

/** Whether `path`, or the nearest folder above it that is there, is reached through a link. A link that leads nowhere counts. */
function hasLink(path: string): boolean {
  if (!isThere(path)) return hasLink(win32.dirname(path));
  try {
    return !samePath(realpathSync.native(path), path);
  } catch {
    return true;
  }
}

/**
 * `path`, then how it reads at each link in it, first to last, and once that is followed. What is before a link is
 * given by its real path, since a drive letter or a short name can stand for another folder. The end need not be there.
 */
function linkSteps(path: string): string[] {
  const steps = [win32.resolve(path)];
  for (let links = 0; ; links++) {
    const found = firstLink(steps.at(-1)!);
    if (found === null) return steps;
    const next = win32.resolve(win32.dirname(found.link), readlinkSync(found.link), ...found.rest);
    if (links === MAX_LINKS || !/^[A-Za-z]:\\/.test(next)) throw new Error(`Codex can't be kept to its limits in "${path}": its links could not be followed.`);
    steps.push(win32.join(found.link, ...found.rest), next);
  }
}

function firstLink(path: string): { link: string; rest: string[] } | null {
  const { root } = win32.parse(path);
  const names = path.slice(root.length).split('\\').filter((name) => name !== '');
  for (let i = 1; i <= names.length; i++) {
    const at = win32.join(root, ...names.slice(0, i));
    const found = lstatSync(at, { throwIfNoEntry: false });
    if (found === undefined) return null;
    if (found.isSymbolicLink()) return { link: win32.join(realPath(win32.dirname(at)), win32.basename(at)), rest: names.slice(i) };
  }
  return null;
}

/** Where a path leads once its links are followed, there or not. */
function linkEnd(path: string): string {
  const end = linkSteps(path).at(-1)!;
  return isThere(end) || win32.dirname(end) === end ? realPath(end) : win32.join(linkEnd(win32.dirname(end)), win32.basename(end));
}

function isThere(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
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

/**
 * The hook as Codex runs it: as PowerShell. The exit code is set first because PowerShell leaves it alone when the
 * program can't be started, and an unset one would count as 0, which lets the call through.
 */
function hookCommand({ command, args }: HelperCommand): string {
  const quoted = [command, ...args].map((part) => {
    // A double quote doesn't survive PowerShell 5's call of a program.
    if (/[\u0000-\u001f\u007f"]/.test(part)) throw new Error(`Codex can't be given the program "${part}": it has a character a command can't hold.`);
    // PowerShell takes the curly single quotes for plain ones.
    return `'${part.replace(/['\u2018-\u201b]/g, '$&$&')}'`;
  });
  return `$global:LASTEXITCODE = 2; & ${quoted.join(' ')}; exit $LASTEXITCODE`;
}

/** The length of the settings on a Windows command line, where each quote, and a backslash before one, takes two characters. */
function commandLineLength(config: readonly string[]): number {
  return config.reduce((total, entry) => total + ' -c ""'.length + 1 + entry.replace(/(\\*)"/g, '$1$1""').length, 0);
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
    if (err instanceof CodexRequestError && (err.code === -32601 || /unknown variant/i.test(err.message))) throw new Error("This version of Codex is too old for OtherBench: it can't say whether its sandbox works, so nothing was run. Update Codex, then try again.", { cause: err });
    throw new Error(`Codex could not say whether its sandbox works, so nothing was run. ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (status === 'ready') return;
  throw new Error(`${NOT_READY[String(status)] ?? `Codex's sandbox isn't ready (${String(status)}).`} Nothing was run, since Codex would run commands without it.`);
}
