import type { CheckedCall } from './hook-gate.js';
import { hookCallId } from './events.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { HookRunSummary } from './protocol/v2/HookRunSummary.js';
import type { ThreadItem } from './protocol/v2/ThreadItem.js';

/** A reply's checks (`RunningReply.checks`). It also keeps what was allowed: a refused patch in a command replaces that command's own check. */
export class Checks extends Map<string, CheckedCall> {
  private readonly passed = new Map<string, Set<string>>();

  override set(id: string, check: CheckedCall): this {
    if (check.refused === null) (this.passed.get(id) ?? this.passed.set(id, new Set()).get(id)!).add(check.toolName);
    return super.set(id, check);
  }

  /** Whether `tool` may run under this id. */
  allows(id: string, tool: string): boolean {
    const now = this.get(id);
    return this.passed.get(id)?.has(tool) === true && !(now?.toolName === tool && now.refused !== null);
  }

  allowsAny(id: string): boolean {
    return [...(this.passed.get(id) ?? [])].some((tool) => this.allows(id, tool));
  }

  allowedIds(tool: string): string[] {
    return [...this.passed.keys()].filter((id) => this.allows(id, tool));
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
  /** Patches in commands: the command's id, and the check it used up. */
  private readonly patches = new Map<string, string>();

  constructor(private readonly checks: Checks) {}

  look(n: ServerNotification): Violation | null {
    switch (n.method) {
      case 'item/started':
      case 'item/completed':
        return this.ran(n.params.item);
      case 'hook/completed':
        return this.hookRan(n.params.run);
      case 'item/commandExecution/terminalInteraction':
        return n.params.stdin === '' ? null : { kind: 'item', id: n.params.itemId, toolName: 'Bash', args: {}, why: 'typed into a program that was running, which OtherBench had not checked' };
      default:
        return null;
    }
  }

  private ran(item: ThreadItem): Violation | null {
    const call = callIn(item);
    if (call === null) return null;
    const { tool, args } = call;
    if (KNOWN.test(tool) && (this.checks.allows(item.id, tool) || (tool === 'apply_patch' && this.isPatchInCommand(item.id)))) return null;
    const refused = this.checks.get(item.id)?.refused != null;
    return { kind: 'item', id: item.id, toolName: tool, args, why: `ran something OtherBench ${refused ? 'had refused' : 'had not checked'} (${tool})` };
  }

  private isPatchInCommand(id: string): boolean {
    if (this.patches.has(id)) return true;
    if (this.checks.get(id)?.refused !== null || !this.checks.allows(id, 'Bash')) return false;
    const used = new Set(this.patches.values());
    const check = this.checks.allowedIds('apply_patch').find((one) => !used.has(one));
    if (check === undefined) return false;
    this.patches.set(id, check);
    return true;
  }

  private hookRan(run: HookRunSummary): Violation | null {
    const id = hookCallId(run.id);
    const check = this.checks.get(id);
    const fine = run.eventName === 'preToolUse' && ((run.status === 'completed' && this.checks.allowsAny(id)) || (run.status === 'blocked' && check !== undefined));
    if (fine) return null;
    return { kind: 'hook', id, toolName: check?.toolName ?? 'unknown', args: check?.command ? { command: check.command } : {}, why: "could not have a call checked: OtherBench's check on it didn't work" };
  }
}
