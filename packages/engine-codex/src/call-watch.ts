import { parse, resolve } from 'node:path';
import { containPath } from '@otherbench/core/domain/paths.js';
import type { CheckedCall } from './hook-gate.js';
import { hookCallId } from './events.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { HookRunSummary } from './protocol/v2/HookRunSummary.js';
import type { ThreadItem } from './protocol/v2/ThreadItem.js';

type PatchItem = Extract<ThreadItem, { type: 'fileChange' }>;

/** A reply's checks (`RunningReply.checks`). It also keeps what was allowed, in the order it was: a refused patch in a command replaces that command's own check. */
export class Checks extends Map<string, CheckedCall> {
  private readonly passed: { id: string; check: CheckedCall }[] = [];

  override set(id: string, check: CheckedCall): this {
    // A patch in a command is recorded for that command as well, which says nothing for the command itself.
    if (check.refused === null && check.parentToolUseId !== id) this.passed.push({ id, check });
    return super.set(id, check);
  }

  /** What `tool` was allowed with under this id, or null when it may not run. */
  allowed(id: string, tool: string): CheckedCall | null {
    const now = this.get(id);
    if (now?.toolName === tool && now.refused !== null) return null;
    return this.passed.find((one) => one.id === id && one.check.toolName === tool)?.check ?? null;
  }

  allowsAny(id: string): boolean {
    return this.passed.some((one) => one.id === id && this.allowed(id, one.check.toolName) !== null);
  }

  /** The allowed patches that can have been made inside this command, oldest first. `sure`: Codex named the command. */
  patchesIn(command: string): { sure: boolean; patches: { id: string; check: CheckedCall }[] } {
    const all = this.passed.filter(({ id, check }) => check.toolName === 'apply_patch' && this.allowed(id, 'apply_patch') === check);
    // Only a Codex that never names a command leaves it to be told by what was asked about after the command was.
    if ([...this.values()].some((check) => check.parentToolUseId !== null)) return { sure: true, patches: all.filter(({ check }) => check.parentToolUseId === command) };
    const asked = this.passed.findIndex(({ id, check }) => id === command && check.toolName === 'Bash');
    return { sure: false, patches: all.filter((one) => this.passed.indexOf(one) > asked) };
  }
}

/** Why a reply can't go on. */
export interface Violation {
  /** `item`: something ran. `hook`: a check went wrong; what it was for may have been refused all the same. */
  kind: 'item' | 'hook';
  id: string;
  toolName: string;
  args: unknown;
  /** Goes after "Codex", for the user. */
  why: string;
}

/** Items that aren't calls. One this version isn't known to have counts as a call nobody checked. */
const NOT_CALLS: readonly string[] = ['userMessage', 'hookPrompt', 'agentMessage', 'functionCallOutput', 'plan', 'reasoning', 'sleep', 'enteredReviewMode', 'exitedReviewMode', 'contextCompaction'];

/** The name a call has in the hook, and what it was called with; null for an item that is no call. */
export function callIn(item: ThreadItem): { tool: string; args: unknown } | null {
  switch (item.type) {
    case 'commandExecution':
      return { tool: 'Bash', args: { command: item.command } };
    case 'fileChange':
      return { tool: 'apply_patch', args: { paths: item.changes.map((change) => change.path) } };
    case 'imageView':
      return { tool: 'view_image', args: { path: item.path } };
    case 'mcpToolCall':
      return { tool: `mcp__${item.server}__${item.tool}`, args: item.arguments };
    default:
      return NOT_CALLS.includes(item.type) ? null : { tool: item.type, args: {} };
  }
}

const KNOWN = /^(Bash|apply_patch|view_image|mcp__.+)$/;

/**
 * Holds everything Codex says it ran against what OtherBench allowed. Codex runs a call unchecked when its hook is
 * missing or breaks, and says nothing, so this is what notices.
 */
export class CallWatch {
  /** The patch checks that something ran under. Each is for one patch. */
  private readonly used = new Set<string>();
  /** The patches that have begun and not ended: what their items say, and the check each has. */
  private readonly patching: { item: string; says: string; check: string }[] = [];
  /** The check each patch item passed by. */
  private readonly checkOf = new WeakMap<ThreadItem, string>();

  constructor(private readonly checks: Checks) {}

  look(n: ServerNotification): Violation | null {
    switch (n.method) {
      case 'item/started':
      case 'item/completed':
        return this.ran(n.params.item, n.method === 'item/completed');
      case 'hook/completed':
        return this.hookRan(n.params.run);
      case 'item/commandExecution/terminalInteraction':
        return n.params.stdin === '' ? null : { kind: 'item', id: n.params.itemId, toolName: 'Bash', args: {}, why: 'typed into a program that was running, which OtherBench had not checked' };
      default:
        return null;
    }
  }

  private ran(item: ThreadItem, done: boolean): Violation | null {
    const call = callIn(item);
    if (call === null) return null;
    const { tool, args } = call;
    if (item.type === 'fileChange') {
      const why = this.patchRan(item, done);
      if (why === null) return null;
      return { kind: 'item', id: item.id, toolName: tool, args, why: `${why} (${tool})` };
    }
    if (KNOWN.test(tool) && this.checks.allowed(item.id, tool) !== null) return null;
    return { kind: 'item', id: item.id, toolName: tool, args, why: `${this.unchecked(item.id)} (${tool})` };
  }

  private unchecked(id: string): string {
    return `ran something OtherBench ${this.checks.get(id)?.refused != null ? 'had refused' : 'had not checked'}`;
  }

  /**
   * Finds a patch the check it ran by, or says why it may not have run: its own, or for one inside a command, whose id
   * its item has, one that was made for that command. A check is for one patch, and for just the files it names.
   */
  private patchRan(item: PatchItem, done: boolean): string | null {
    const says = JSON.stringify(item.changes.map(changedPaths));
    const at = this.patching.findIndex((one) => one.item === item.id && one.says === says);
    const begun = this.patching[at];
    // Told of twice, one under its own id is the same patch. One in a command can be another.
    if (begun && (done || begun.check === item.id)) {
      if (done) this.patching.splice(at, 1);
      this.checkOf.set(item, begun.check);
      return null;
    }
    const own = this.checks.allowed(item.id, 'apply_patch');
    const { sure, patches } = own || !this.checks.allowed(item.id, 'Bash') ? { sure: true, patches: own ? [{ id: item.id, check: own }] : [] } : this.checks.patchesIn(item.id);
    let left = patches.filter(({ id }) => !this.used.has(id));
    // Told by order alone: only the oldest can be the one.
    if (!sure) left = left.slice(0, 1);
    if (left.length === 0) return this.unchecked(item.id);
    const match = left.find(({ check }) => isFor(check, item));
    if (!match) return 'changed other files than OtherBench had allowed';
    this.used.add(match.id);
    if (!done) this.patching.push({ item: item.id, says, check: match.id });
    this.checkOf.set(item, match.id);
    return null;
  }

  /** The same message, with a patch that passed under the id of its check: inside a command it comes with the command's. */
  byCheck(n: ServerNotification): ServerNotification {
    if (n.method !== 'item/started' && n.method !== 'item/completed') return n;
    const id = this.checkOf.get(n.params.item);
    return id === undefined || id === n.params.item.id ? n : ({ ...n, params: { ...n.params, item: { ...n.params.item, id } } } as ServerNotification);
  }

  private hookRan(run: HookRunSummary): Violation | null {
    const id = hookCallId(run.id);
    const check = this.checks.get(id);
    const fine = run.eventName === 'preToolUse' && ((run.status === 'completed' && this.checks.allowsAny(id)) || (run.status === 'blocked' && check !== undefined));
    if (fine) return null;
    return { kind: 'hook', id, toolName: check?.toolName ?? 'unknown', args: check?.command ? { command: check.command } : {}, why: "could not have a call checked: OtherBench's check on it didn't work" };
  }
}

const changedPaths = ({ path, kind }: PatchItem['changes'][number]): string[] => (kind.type === 'update' && kind.move_path !== null ? [path, kind.move_path] : [path]);

/** Whether a patch changes the files its check allowed, no more and no fewer. */
function isFor({ cwd, paths }: CheckedCall, { changes }: PatchItem): boolean {
  if (paths === null) return false;
  const key = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);
  const allowed = new Set(paths.map(key));
  const changed = new Set<string>();
  for (const path of changes.flatMap(changedPaths)) {
    const place = realPlace(resolve(cwd, path), paths);
    if (place === null) return false;
    changed.add(key(place));
  }
  return changed.size === allowed.size && [...changed].every((path) => allowed.has(path));
}

/** Where a path leads, as the hook's check has it (`containPath`), or null when it can't be told, or isn't on a drive of these. */
function realPlace(path: string, allowed: readonly string[]): string | null {
  // Another machine's: only looking at it would sign in there.
  if (process.platform === 'win32' && /^[\\/]{2}/.test(path)) return null;
  for (const drive of new Set(allowed.map((one) => parse(one).root))) {
    try {
      return containPath(drive, path);
    } catch {
      // On another drive.
    }
  }
  return null;
}
