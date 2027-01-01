import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { posix, relative, resolve, sep } from 'node:path';
import { classifyAgentTool, OUTSIDE_SANDBOX_TOOL, secretPathRefusal } from '@otherbench/core/domain/agent-tools.js';
import { namesSecretFile, readCommand, type ReadCommand } from '@otherbench/core/domain/codex-commands.js';
import { patchPaths } from '@otherbench/core/domain/codex-patch.js';
import { closedNotesCheck, ownFolderRefusal } from '@otherbench/core/domain/own-folders.js';
import { containPath, containPathIn } from '@otherbench/core/domain/paths.js';
import type { ToolContext, ToolProvider } from '@otherbench/core/ports/tool-provider.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { isSetupName, reachesOut } from './command-reach.js';
import { gitRunsNothing } from './git-settings.js';
import { PLAN_HELD } from './plan-switch.js';
import { holdsNoSecret, isInside } from './secret-search.js';
import { WEB_TOOL, webCall } from './web-call.js';

/**
 * Decides each call Codex makes, before it runs: the Codex side of what engine-claude-code/src/approval.ts does for
 * Claude Code. Everything goes to `ToolProvider.requestApproval`, which holds it to the profile, raises a card where
 * one is due and keeps the audit; what is refused here is what a card shouldn't be able to allow.
 */

/** Codex lets a call through when its hook takes longer than an hour, so an unanswered card is refused before that. */
export const ANSWER_WITHIN_MS = 3_500_000;
/** A call can come before `turn/start` has answered with the turn's id. */
const TURN_ID_WITHIN_MS = 10_000;

/** A call, as Codex's hook tells of it. */
export interface HookCall {
  turnId: string;
  /** Also the id of the item Codex reports once the call has run. */
  toolUseId: string;
  /** `Bash` for a command in any shell, `apply_patch`, `view_image`, `webrun`, `mcp__<server>__<tool>`, or another of Codex's own. */
  toolName: string;
  toolInput: unknown;
  /** Where it runs: the folder the model asked for, not always the chat's (checked with 0.180.0). */
  cwd: string;
  /** For a patch made inside a command: that command's id, which is the one its item has. */
  parentToolUseId?: string;
}

export type HookAnswer = { allow: true } | { deny: string };

/** What was answered for a call, for the engine to match against what Codex says it ran. */
export interface CheckedCall {
  toolName: string;
  cwd: string;
  /** What a `Bash` call was to run. */
  command: string | null;
  /** Why it was refused; null when it was allowed. */
  refused: string | null;
  /** The command this call was made inside, by its tool use id: only a patch has one. */
  parentToolUseId: string | null;
  /** The files an allowed `apply_patch` may change, in full and with links followed; null for a refused one and for every other tool. */
  paths: readonly string[] | null;
}

/** The reply a Codex process is working on. */
export interface RunningReply {
  /** The id `turn/start` answers with. */
  turnId: Promise<string>;
  approvals: Pick<ToolProvider, 'requestApproval'>;
  policy: ToolPolicy;
  /** Its `signal` is the reply's: Stop refuses whatever is waiting. */
  ctx: ToolContext;
  /**
   * The exact names of the tools that pass without a check here: OtherBench's own (`mcp__otherbench__read_file`), each
   * checked when it is called, and Codex's for a message, a question or its checklist, which only make text.
   */
  ownTools: ReadonlySet<string>;
  /** Folders no command may name: the Codex home and OtherBench's data folder. Through a link will do: where they really are is looked up here. */
  secretFolders: readonly string[];
  /** Whether the plan it made here is approved, so that it goes on in another process and nothing more may run in this one. */
  held?(): boolean;
  /** Why the reply may use no tool at all. */
  noTools?: string;
  /** Ends when that begins, for the cards that wait. */
  planOver?: AbortSignal;
  /** Every call answered so far, by its tool use id; a refusal is never replaced. Start each reply with an empty one. */
  checks: Map<string, CheckedCall>;
}

/** By a reply's own `checks`, so that a copy of the reply has ended too. */
const ends = new WeakMap<RunningReply['checks'], AbortController>();

function endOf(reply: RunningReply): AbortController {
  let end = ends.get(reply.checks);
  if (end === undefined) ends.set(reply.checks, (end = new AbortController()));
  return end;
}

/** From here on nothing is allowed for this reply, a card that waits included. `HookProcess` calls it when its `reply` is replaced. */
export function endReply(reply: RunningReply): void {
  endOf(reply).abort();
}

const ENDED = 'The reply this call was for has ended.';

export interface DecideOptions {
  /** Ends when nobody waits for the answer any more. */
  signal?: AbortSignal;
  answerWithinMs?: number;
  turnIdWithinMs?: number;
}

/** Whether a call may run. Never throws: what can't be checked is refused. */
export async function decideHook(call: HookCall, reply: RunningReply, options: DecideOptions = {}): Promise<HookAnswer> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(), options.answerWithinMs ?? ANSWER_WITHIN_MS);
  let answer: HookAnswer;
  let patched: string[] | null = null;
  try {
    const signal = AbortSignal.any([reply.ctx.signal, endOf(reply).signal, late.signal, ...planEnd(call, reply), ...(options.signal ? [options.signal] : [])]);
    answer = await decide(call, withRealSecrets(reply), signal, options.turnIdWithinMs ?? TURN_ID_WITHIN_MS, (paths) => (patched = paths));
    // Whatever it was about to say: stopped is stopped, and what was allowed for the plan isn't allowed after it.
    if (isHeld(call, reply)) answer = { deny: PLAN_HELD };
    else if (signal.aborted) answer = { deny: late.signal.aborted ? 'Nobody answered in time, so this call was refused.' : endOf(reply).signal.aborted ? ENDED : 'The turn was stopped.' };
  } catch (err) {
    answer = { deny: `OtherBench could not check this call: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    clearTimeout(timer);
  }
  const command = call.toolName === 'Bash' ? inputOf(call).command : null;
  const refused = 'deny' in answer ? answer.deny : null;
  const checked: CheckedCall = {
    toolName: call.toolName,
    cwd: call.cwd,
    command: typeof command === 'string' ? command : null,
    refused,
    parentToolUseId: call.parentToolUseId ?? null,
    paths: refused === null ? patched : null,
  };
  record(reply, call.toolUseId, checked);
  if (call.parentToolUseId !== undefined) record(reply, call.parentToolUseId, checked);
  return answer;
}

/** Codex's tools for a message or its checklist only make text, so what it says with one isn't lost. */
const isMessage = (call: HookCall, reply: RunningReply): boolean => reply.ownTools.has(call.toolName) && !call.toolName.startsWith('mcp__');
const isHeld = (call: HookCall, reply: RunningReply): boolean => reply.held?.() === true && !isMessage(call, reply);
const planEnd = (call: HookCall, reply: RunningReply): AbortSignal[] => (reply.planOver && !isMessage(call, reply) ? [reply.planOver] : []);

/** A no for any part of a call stands for the whole of it: a patch in a command has the command's id as well as its own. */
function record({ checks }: RunningReply, id: string, checked: CheckedCall): void {
  const before = checks.get(id);
  if (before === undefined || (before.refused === null && checked.refused !== null)) checks.set(id, checked);
}

const inputOf = (call: HookCall): Record<string, unknown> => (typeof call.toolInput === 'object' && call.toolInput !== null ? call.toolInput : {}) as Record<string, unknown>;

/** The reply with its closed folders by their real paths as well, which are what a path in a call is compared by. */
function withRealSecrets(reply: RunningReply): RunningReply {
  const both = (folders: readonly string[]): string[] => [...new Set(folders.flatMap((folder) => [folder, realFolder(folder)]))];
  const { ctx } = reply;
  return { ...reply, secretFolders: both(reply.secretFolders), ctx: ctx.closedNotes ? { ...ctx, closedNotes: both(ctx.closedNotes) } : ctx };
}

function realFolder(folder: string): string {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

/** What Codex asks before it runs a command outside its sandbox: `item/commandExecution/requestApproval`. */
export interface EscalationRequest {
  itemId: string;
  /** As Codex sends it: the whole command line, with the shell it will use. */
  command: string | null | undefined;
  /** Codex's reason, in the model's words. */
  reason: string | null | undefined;
}

/**
 * Whether a command may run outside Codex's sandbox. Its hook call has been allowed by then, but as a command inside
 * it, so this is a card of its own, each time: no grant answers it, and none is kept from it. Only for the reply that
 * is running, before the card and after it. Never throws.
 */
export async function decideEscalation(request: EscalationRequest, reply: RunningReply): Promise<HookAnswer> {
  try {
    const { ctx, policy } = reply;
    const over = endOf(reply).signal;
    const signal = AbortSignal.any([ctx.signal, over, ...(reply.planOver ? [reply.planOver] : [])]);
    const stopped = (): HookAnswer => ({ deny: reply.held?.() === true ? PLAN_HELD : over.aborted ? ENDED : 'The turn was stopped.' });
    if (signal.aborted || reply.held?.() === true) return stopped();
    const checked = reply.checks.get(request.itemId);
    if (checked === undefined || checked.refused !== null || checked.command === null) return { deny: 'OtherBench has not allowed this command, so it may not run outside the sandbox.' };
    const run = shellRun(request.command ?? '');
    if (run === null || run.command !== checked.command) return { deny: 'This is not the command OtherBench allowed, so it may not run outside the sandbox.' };
    // The command was judged as one for this shell, by the git rules too.
    if (!(process.platform === 'win32' ? /^(powershell|pwsh)(\.exe)?$/i : /^(ba|z)?sh$/).test(run.shell)) return { deny: `This command would run in ${run.shell}. To run one outside the sandbox, leave the shell as it is.` };
    if (!policy.shell || policy.shellRuns === 'sandbox' || policy.fs === 'off' || ctx.job === true || ctx.guided !== undefined) return { deny: 'This chat may not run commands outside the sandbox.' };
    // Outside the sandbox nothing but the person holds it to these folders, so it at least starts in one.
    const here = isLocalPath(checked.cwd) ? findPlace('.', checked.cwd, withRealSecrets(reply)) : null;
    if (here === null || 'deny' in here) return { deny: `${checked.cwd} is outside this chat's folders, so a command there may not run outside the sandbox.` };
    const spec = { name: OUTSIDE_SANDBOX_TOOL, description: 'Codex command outside its sandbox', parameters: {}, risk: 'execute' as const, source: 'agent' as const, execute: async () => undefined };
    const args = { command: checked.command, ...(request.reason ? { reason: request.reason } : {}), ...(isSamePath(checked.cwd, ctx.workspaceRoot) ? {} : { workdir: checked.cwd }) };
    const outcome = await reply.approvals.requestApproval(spec, args, policy, { ...ctx, signal, toolCallId: request.itemId, shellCwd: checked.cwd }, { runBy: 'Codex, outside its sandbox' });
    if (signal.aborted || reply.held?.() === true) return stopped();
    if ('allowed' in outcome && outcome.allowed === true) return { allow: true };
    return { deny: 'allowed' in outcome ? outcome.reason : 'OtherBench could not check this command.' };
  } catch (err) {
    return { deny: `OtherBench could not check this command: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The shell and the command in a line like `"C:\\...\\powershell.exe" -NoProfile -Command 'git status'`, or null when it isn't one. */
function shellRun(line: string): { shell: string; command: string } | null {
  const words = splitQuoted(line);
  const [shell, ...rest] = words ?? [];
  const command = rest.pop();
  if (shell === undefined || command === undefined || rest.length === 0 || !rest.every((word) => /^[-/]\w+$/.test(word))) return null;
  return { shell: shell.split(/[\\/]/).at(-1) ?? '', command };
}

/** The words of a line that Codex put together with POSIX quotes, whatever the system. Null when a quote isn't ended. */
function splitQuoted(line: string): string[] | null {
  const words: string[] = [];
  let word: string | null = null;
  for (let at = 0; at < line.length; ) {
    const rest = line.slice(at);
    const [space] = /^\s+/.exec(rest) ?? [];
    if (space !== undefined) {
      if (word !== null) words.push(word);
      word = null;
      at += space.length;
      continue;
    }
    const part = /^'([^']*)'|^"((?:[^"\\]|\\[^])*)"|^\\([^])|^([^\s'"\\]+)/.exec(rest);
    if (part === null) return null;
    word = (word ?? '') + (part[1] ?? part[2]?.replace(/\\([$`"\\])/g, '$1') ?? part[3] ?? part[4] ?? '');
    at += part[0].length;
  }
  if (word !== null) words.push(word);
  return words;
}

async function decide(call: HookCall, reply: RunningReply, signal: AbortSignal, turnIdWithinMs: number, patches: (paths: string[]) => void): Promise<HookAnswer> {
  const { ctx, policy } = reply;
  const turnId = await firstOf(reply.turnId, signal, turnIdWithinMs);
  if (signal.aborted) return { deny: 'The turn was stopped.' };
  if (turnId !== call.turnId) return { deny: 'This call is not for the reply that is running, so it was refused.' };
  if (ctx.job === true || ctx.guided !== undefined) return { deny: "Codex can't be used in this chat." };
  if (isHeld(call, reply)) return { deny: PLAN_HELD };
  if (reply.noTools !== undefined && !isMessage(call, reply)) return { deny: reply.noTools };
  // By exact name, from the list OtherBench gave Codex: any server can call itself something like it.
  if (reply.ownTools.has(call.toolName)) return { allow: true };

  const ask: Ask = async (name, args, outside = false) => {
    const spec = { name, description: 'Codex tool', parameters: {}, risk: classifyAgentTool(name).risk, source: 'agent' as const, execute: async () => undefined };
    const outcome = await reply.approvals.requestApproval(spec, args, policy, { ...ctx, signal, toolCallId: call.toolUseId, shellCwd: call.cwd, ...(outside ? { codexAuto: () => false } : {}) }, { runBy: 'Codex' });
    if ('allowed' in outcome && outcome.allowed === true) return { allow: true };
    if ('allowed' in outcome && outcome.allowed === false) return { deny: outcome.about ? `${outcome.about}\n\n${outcome.reason}` : outcome.reason };
    return { deny: 'OtherBench could not check this call.' };
  };

  // Windows signs in to another machine to look at a path on it, so such a folder isn't even looked at.
  if (!isLocalPath(call.cwd)) return { deny: `"${call.cwd}" isn't a folder on this machine's drives.` };
  const input = inputOf(call);
  switch (call.toolName) {
    case 'Bash': {
      // Anything more than the command would be something this version of Codex isn't known to say.
      if (typeof input.command !== 'string' || Object.keys(input).length !== 1) break;
      return decideCommand(input.command, call.cwd, reply, ask);
    }
    case 'apply_patch': {
      if (typeof input.command !== 'string') break;
      const named = patchPaths(input.command);
      if (named === null) return { deny: "OtherBench couldn't tell which files this patch changes, so it was refused. Send one plain patch, with each file named by its path in the chat's folder." };
      return decideFiles(named, true);
    }
    case 'view_image':
      if (typeof input.path !== 'string') break;
      return decideFiles([input.path], false);
    case WEB_TOOL: {
      const web = webCall(call.toolInput);
      return 'refused' in web ? { deny: web.refused } : ask(web.name, web.args);
    }
    default:
      return { deny: call.toolName.startsWith('mcp__') ? `"${call.toolName}" isn't one of OtherBench's tools, so it was refused.` : `OtherBench doesn't know Codex's "${call.toolName}" tool, so it was refused.` };
  }
  return { deny: `OtherBench couldn't read this "${call.toolName}" call, so it was refused.` };

  /** One path that may not be used refuses the whole call. */
  function decideFiles(named: string[], write: boolean): Promise<HookAnswer> | HookAnswer {
    const paths: string[] = [];
    const full: string[] = [];
    for (const path of named) {
      const place = findPlace(path, call.cwd, reply);
      if (place === null) return { deny: `"${call.toolName}" was blocked: ${path} is outside this chat's folders.` };
      if ('deny' in place) return place;
      if (write && !place.writable) return { deny: `"${call.toolName}" was blocked: ${path} is in a read-only folder.` };
      // Git runs programs that a repository's own settings name, one inside this repository included.
      if (write && place.path.split(/[\\/]/).some((part) => /^\.git[. ]*$/i.test(part))) return { deny: `"${call.toolName}" was blocked: ${path} is one of git's own files.` };
      paths.push(place.shown);
      full.push(place.path);
    }
    if (write) patches(full);
    return ask(call.toolName, { path: paths[0], paths });
  }
}

/** What waiting for the turn's id came to: the id, or null when it didn't come. */
async function firstOf(id: Promise<string>, signal: AbortSignal, ms: number): Promise<string | null> {
  let stop: () => void = () => {};
  const none = new Promise<null>((done) => {
    const timer = setTimeout(done, ms, null);
    const onAbort = (): void => done(null);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) done(null);
    stop = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
  });
  try {
    return await Promise.race([id.catch(() => null), none]);
  } finally {
    stop();
  }
}

/** `outside`: the call reaches past the chat's folders or names a setup file, so Auto doesn't answer it. */
type Ask = (name: string, args: Record<string, unknown>, outside?: boolean) => Promise<HookAnswer>;

async function decideCommand(command: string, cwd: string, reply: RunningReply, ask: Ask): Promise<HookAnswer> {
  const { policy } = reply;
  const windows = process.platform === 'win32';
  if (policy.fs === 'off') return { deny: 'This profile has file access off, so Codex may not run commands.' };
  if (namesSecretFile(command)) return { deny: 'This command names a secret file (.env or a certificates folder) that OtherBench keeps from every AI.' };
  const reaches = (folder: string): boolean => namesFolder(command, folder) || isInside(folder, cwd) || isInside(folder, realFolder(cwd));
  if (reply.ctx.closedNotes?.some(reaches)) return { deny: "This command names a folder of memory notes, which an incognito chat doesn't open." };
  if (reply.secretFolders.some(reaches)) return { deny: "This command names one of OtherBench's own folders, which it keeps from every AI." };

  // Said on the card, and what a grant is kept to: the same command in another folder is another command.
  const elsewhere = isSamePath(cwd, reply.ctx.workspaceRoot) ? {} : { workdir: cwd };
  const read = policy.shell && policy.shellRuns !== 'sandbox' ? readCommand(command, windows ? 'powershell' : 'posix') : null;
  if (read !== null) {
    const paths = await judgeRead(read, cwd, reply);
    if (paths !== null && 'deny' in paths) return paths;
    if (paths !== null) return ask('CodexRead', { command, path: paths[0], paths, ...elsewhere });
  }
  // Codex calls every shell Bash. The git rules and the grants have to know which it is.
  return ask(windows ? 'PowerShell' : 'Bash', { command, ...elsewhere }, leadsOutside(command, read, cwd, reply));
}

/**
 * Whether Auto leaves this command to the person: it runs outside the chat's folders, is a plain read of a file there,
 * or is any other command that names a place outside them, or a setup file to do more than look at it. A secret place counts as outside.
 */
function leadsOutside(command: string, read: ReadCommand | null, cwd: string, reply: RunningReply): boolean {
  const isOutside = (path: string): boolean => {
    const place = findPlace(path, cwd, reply);
    return place === null || 'deny' in place;
  };
  if (isOutside('.')) return true;
  if (read !== null) return [...read.paths, ...read.searches].some(isOutside) || read.loose.some((word) => fullPath(word, cwd) !== null && existsSync(resolve(cwd, word)) && isOutside(word));
  const kindOf = (path: string) => {
    const place = findPlace(path, cwd, reply);
    if (place === null || 'deny' in place) return 'outside';
    return isSetupName(place.shown) ? 'setup' : 'plain';
  };
  return reachesOut(command, { cwd, folders: chatFolders(reply).flatMap((folder) => [folder, realFolder(folder)]), kindOf });
}

/** What a read-only command reads, as a file read's paths; a refusal; or null when it is to be treated as any other command. */
async function judgeRead(read: ReadCommand, cwd: string, reply: RunningReply): Promise<string[] | { deny: string } | null> {
  const here = findPlace('.', cwd, reply);
  if (here === null || 'deny' in here) return here;
  // The model can have it run in cmd, which looks for a program in this folder before anywhere else.
  if (hasProgramNamed(read.programs, cwd)) return null;
  // Git goes by where a folder really is: through a link it could be in another repository than its path says.
  if (read.git && !isSamePath(realpathSync.native(cwd), cwd)) return null;
  // Git reads the whole repository, so it has to be the chat's own folder.
  if (read.git && !(await gitRunsNothing(cwd, chatFolders(reply)))) return null;
  const paths = read.git ? ['.', ...read.paths] : read.paths;
  const shown: string[] = [];
  for (const path of paths.length > 0 ? paths : ['.']) {
    const place = findPlace(path, cwd, reply);
    if (place === null || 'deny' in place) return place;
    shown.push(place.shown);
  }
  const leadsTo = (path: string): string | null => {
    const place = findPlace(path, cwd, reply);
    return place === null || 'deny' in place ? null : place.path;
  };
  // Plain words for the most part, or a commit's name: only one that is a file or folder's name can be read.
  const isThere = (word: string): boolean => fullPath(word, cwd) !== null && existsSync(resolve(cwd, word));
  // One that can't be looked for could be on another machine.
  if (read.loose.some((word) => fullPath(word, cwd) === null)) return null;
  for (const path of [...read.searches, ...read.loose.filter(isThere)]) {
    const to = leadsTo(path);
    if (to === null || !(await holdsNoSecret(to, [...reply.secretFolders, ...(reply.ctx.closedNotes ?? [])]))) return null;
  }
  return [...new Set(shown)];
}

interface Place {
  /** Where it leads, links followed. */
  path: string;
  /** As cards and grants name it: from the workspace, or in full when it is in an extra folder. */
  shown: string;
  writable: boolean;
}

/** Where a path in a call leads: a place in the chat's folders, a refusal when it is a secret, or null when it is in none of them. */
function findPlace(raw: string, cwd: string, { ctx, secretFolders }: RunningReply): Place | { deny: string } | null {
  const full = fullPath(raw, cwd);
  if (full === null) return null;
  // Before the chat's folders are looked at: most of these are in none of them, where a card could let the call through.
  const closed = closedNotesCheck(ctx.closedNotes)(full);
  if (closed !== null) return { deny: ownFolderRefusal(raw, closed) };
  let found: { path: string; root: string; writable: boolean };
  try {
    found = containPathIn(ctx.workspaceRoot, ctx.folders ?? [], full);
  } catch {
    // Outside, but a secret by its own name is refused, not asked about.
    const secret = secretPathRefusal(raw, { root: '', path: full });
    return secret !== null && namesSecretFile(full) ? { deny: secret } : null;
  }
  const secret = secretPathRefusal(raw, { root: containPath(found.root, '.'), path: found.path });
  if (secret !== null) return { deny: secret };
  if (secretFolders.some((folder) => isInside(folder, found.path) || isInside(folder, full))) return { deny: `${raw} is in one of OtherBench's own folders, which it keeps from every AI.` };
  if (found.root !== ctx.workspaceRoot) return { path: found.path, shown: found.path, writable: found.writable };
  const inWorkspace = relative(containPath(found.root, '.'), found.path).split(sep).join('/');
  return { path: found.path, shown: inWorkspace === '' ? '.' : inWorkspace, writable: found.writable };
}

/** The path in full, or null for one that Windows or a shell could take for something else: another machine, a drive's own folder, a hidden stream, the home folder. */
function fullPath(raw: string, cwd: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (raw === '' || raw !== raw.trim() || raw.startsWith('~') || /[\u0000-\u001f]/.test(raw)) return null;
  if (process.platform !== 'win32') return resolve(cwd, raw);
  const rest = isLocalPath(raw) ? raw.slice(2) : raw;
  if (rest.includes(':') || (rest === raw && /^[\\/]/.test(raw))) return null;
  return resolve(cwd, raw);
}

/** On Windows, a full path on a drive letter: not `\\server\x`, which sends the user's sign-in to that machine. */
function isLocalPath(path: string): boolean {
  return process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(path) : posix.isAbsolute(path);
}

function chatFolders({ ctx }: RunningReply): string[] {
  return [ctx.workspaceRoot, ...(ctx.folders ?? []).map((folder) => folder.root)].filter((root) => root !== null);
}

const PROGRAM_ENDINGS = ['.com', '.exe', '.bat', '.cmd', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.msc', '.ps1'];

function hasProgramNamed(programs: readonly string[], folder: string): boolean {
  if (process.platform !== 'win32') return false;
  const endings = [...PROGRAM_ENDINGS, ...(process.env.PATHEXT ?? '').toLowerCase().split(';').filter((ending) => ending.startsWith('.'))];
  const names = new Set(programs.flatMap((program) => endings.map((ending) => program + ending)));
  try {
    return readdirSync(folder).some((name) => names.has(name.toLowerCase()));
  } catch {
    return true;
  }
}

function isSamePath(a: string, b: string | null): boolean {
  return b !== null && relative(a, b) === '';
}

/** Whether a command's text holds a folder's path, with either slash, or as bash on Windows writes it (`/e/x`). */
function namesFolder(command: string, folder: string): boolean {
  const plain = (text: string): string => text.replace(/[`'"^]/g, '').replace(/[\\/]+/g, '/').toLowerCase();
  const path = plain(folder).replace(/\/$/, '');
  const text = plain(command);
  return [path, path.replace(/^([a-z]):/, '/$1')].some((spelling) => text.includes(spelling));
}
