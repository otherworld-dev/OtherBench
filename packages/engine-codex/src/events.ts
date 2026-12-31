import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import { isTodoTool, TODO_TOOL, todoResultText, type TodoItem } from '@otherbench/core/domain/thread-tools.js';
import { isToolError } from '@otherbench/core/domain/relayed-tools.js';
import type { Usage } from '@otherbench/core/types/usage.js';
import type { CheckedCall } from './hook-gate.js';
import type { ServerNotification } from './protocol/ServerNotification.js';
import type { HookRunSummary } from './protocol/v2/HookRunSummary.js';
import type { ThreadItem } from './protocol/v2/ThreadItem.js';
import type { TurnPlanUpdatedNotification } from './protocol/v2/TurnPlanUpdatedNotification.js';
import type { TokenUsageBreakdown } from './protocol/v2/TokenUsageBreakdown.js';
import type { Redact } from './stderr-tail.js';

/** A call as OtherBench's approval had it. */
export interface AskedCall {
  name: string;
  args: Record<string, unknown>;
}

/** What the reply knows of a call that Codex's messages don't say, by the call's id. */
export interface EventSources {
  /** Takes the process's secrets out of what Codex says itself. */
  redact: Redact;
  /** OtherBench's own name for one of its tools, from the one Codex has (`mcp__otherbench_x__read_file`). */
  toolName(full: string): string | undefined;
  /** The name and arguments the call was approved or refused with. */
  asked(id: string): AskedCall | undefined;
  checked(id: string): CheckedCall | undefined;
  /** What one of OtherBench's own tools gave, before it was made ready for Codex. */
  result(id: string): unknown;
  /** Why it may not run outside the sandbox. */
  refusal(id: string): string | undefined;
}

type Item<T extends ThreadItem['type']> = Extract<ThreadItem, { type: T }>;

const SHELL = process.platform === 'win32' ? 'PowerShell' : 'Bash';
/** The most of a command's output that is kept in the chat. */
const MAX_OUTPUT = 100_000;

/** The id of the call a hook ran for: the last part of the run's own. */
export const hookCallId = (runId: string): string => runId.slice(runId.lastIndexOf(':') + 1);

/** Turns what Codex says of one reply into what the chat shows. It judges nothing: CallWatch does. */
export class CodexEventMapper {
  /** The calls that have begun and not ended, with their names. */
  readonly open = new Map<string, string>();
  /** Codex summarised the thread during this reply. */
  compacted = false;
  /** Every call shown so far. */
  private readonly calls = new Set<string>();
  /** How much of each message has been shown. */
  private readonly said = new Map<string, number>();
  /** What was shown last, so that two messages in a row don't run into each other. */
  private last: string | null = null;
  private thinking = false;
  private readonly noticed = new Set<string>();
  /** Codex keeps its checklist with OtherBench's tool, so one of its own would only get in the way. */
  private ownList = false;
  private lists = 0;
  private turnId: string | null = null;
  private before: TokenUsageBreakdown | null = null;
  /** What the reply used before, in another process. */
  private earlier: Usage | null = null;
  private counted: { total: TokenUsageBreakdown; last: TokenUsageBreakdown } | null = null;

  constructor(
    private readonly threadId: string,
    private readonly sources: EventSources,
    private readonly now: () => number = Date.now
  ) {}

  map(n: ServerNotification): EngineEvent[] {
    if ((n.params as { threadId?: string | null }).threadId !== this.threadId) return [];
    switch (n.method) {
      case 'turn/started':
        this.turnId = n.params.turn.id;
        return [];
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
        return this.say(n.params.itemId, n.params.delta);
      case 'item/reasoning/summaryTextDelta':
        return n.params.delta ? [{ type: 'reasoning-delta', text: this.apart(`thought ${n.params.itemId} ${n.params.summaryIndex}`, 'thought ') + n.params.delta }] : [];
      case 'item/started':
        return this.started(n.params.item);
      case 'item/completed':
        return this.completed(n.params.item);
      case 'turn/plan/updated':
        return this.checklist(n.params);
      case 'hook/completed':
        return this.refused(n.params.run);
      case 'thread/tokenUsage/updated':
        this.count(n.params.turnId, n.params.tokenUsage);
        return [];
      case 'error':
        // One it gives up on ends the turn, which says why.
        return n.params.willRetry ? this.notice('Codex could not get its answer from OpenAI, and is trying again.') : [];
      case 'warning':
      case 'guardianWarning':
        return this.notice(`Codex: ${n.params.message}`);
      case 'model/rerouted':
        return this.notice(`Codex answered with ${n.params.toModel} instead of ${n.params.fromModel}.`);
      default:
        return [];
    }
  }

  /** Ends the calls that have no result yet. */
  closeOpen(reason: string): EngineEvent[] {
    const events: EngineEvent[] = [...this.open].map(([id, name]) => ({ type: 'tool-result', id, name, result: reason, isError: true }));
    this.open.clear();
    return [...events, ...this.thoughtOver()];
  }

  private thoughtOver(): EngineEvent[] {
    if (!this.thinking) return [];
    this.thinking = false;
    return [{ type: 'thinking', since: null }];
  }

  /** Goes on from the reply's turn in another process. */
  follow(before: CodexEventMapper): void {
    this.last = before.last;
    for (const text of before.noticed) this.noticed.add(text);
    this.ownList = before.ownList;
    this.lists = before.lists;
    this.earlier = before.usage();
  }

  /** The whole reply's, however many calls of the model it took. Codex counts cached tokens in the input and thinking in the output. */
  usage(): Usage {
    const { total, last } = this.counted ?? {};
    const spent = (key: keyof TokenUsageBreakdown): number => Math.max(0, (total?.[key] ?? 0) - (this.before?.[key] ?? 0));
    const { earlier } = this;
    const contextTokens = last?.inputTokens ?? earlier?.contextTokens;
    return {
      tokensIn: spent('inputTokens') + (earlier?.tokensIn ?? 0),
      tokensOut: Math.max(0, spent('outputTokens') - spent('reasoningOutputTokens')) + (earlier?.tokensOut ?? 0),
      tokensCached: spent('cachedInputTokens') + (earlier?.tokensCached ?? 0),
      tokensCacheWrite: spent('cacheWriteInputTokens') + (earlier?.tokensCacheWrite ?? 0),
      tokensReasoning: spent('reasoningOutputTokens') + (earlier?.tokensReasoning ?? 0),
      ...(contextTokens === undefined ? {} : { contextTokens }),
    };
  }

  /** Codex counts for the whole thread, and tells of the turn before when a thread is resumed. */
  private count(turnId: string, { total, last }: { total: TokenUsageBreakdown; last: TokenUsageBreakdown }): void {
    if (turnId !== this.turnId) return;
    this.before ??= Object.fromEntries(Object.entries(total).map(([key, value]) => [key, Number(value) - Number(last[key as keyof TokenUsageBreakdown])])) as TokenUsageBreakdown;
    this.counted = { total, last };
  }

  /** Codex's own checklist, as a call of OtherBench's tool: the chat draws the last one of a reply. */
  private checklist({ turnId, plan }: TurnPlanUpdatedNotification): EngineEvent[] {
    // An emptied one is passed on too, or the old steps would stay.
    if (this.ownList || (plan.length === 0 && this.lists === 0)) return [];
    this.last = null;
    const id = `plan ${turnId} ${++this.lists}`;
    const todos = plan.map(({ step, status }): TodoItem => ({ content: step, status: status === 'inProgress' ? 'in_progress' : status, activeForm: step }));
    return [{ type: 'tool-call', id, name: TODO_TOOL, args: { todos } }, { type: 'tool-result', id, name: TODO_TOOL, result: todoResultText(todos), isError: false }];
  }

  private started(item: ThreadItem): EngineEvent[] {
    // A note makes Codex leave what it was thinking or saying, and it never says that this ended.
    if (item.type === 'userMessage') return this.thoughtOver();
    if (item.type === 'reasoning') {
      this.thinking = true;
      return [{ type: 'thinking', since: this.now() }];
    }
    const call = this.callOf(item);
    return call ? this.begin(item.id, call) : [];
  }

  private completed(item: ThreadItem): EngineEvent[] {
    switch (item.type) {
      case 'agentMessage':
      case 'plan':
        // Something sent on the side, a question among them, comes whole.
        return this.say(item.id, item.text.slice(this.said.get(item.id) ?? 0));
      case 'reasoning':
        return this.thoughtOver();
      case 'contextCompaction':
        this.compacted = true;
        return this.notice('Codex summarised the earlier part of this chat to make room.', false);
      default: {
        const call = this.callOf(item);
        if (!call) return [];
        const begun = this.begin(item.id, call);
        return begun.length > 0 || this.open.has(item.id) ? [...begun, ...this.end(item.id, this.resultOf(item))] : [];
      }
    }
  }

  /** A refused call never becomes an item. */
  private refused(run: HookRunSummary): EngineEvent[] {
    const id = hookCallId(run.id);
    if (run.status !== 'blocked' || this.calls.has(id)) return [];
    const checked = this.sources.checked(id);
    const call = this.sources.asked(id) ?? {
      name: checked === undefined ? 'unknown' : checked.toolName === 'Bash' ? SHELL : (this.sources.toolName(checked.toolName) ?? checked.toolName),
      args: checked?.command ? { command: checked.command } : {},
    };
    const said = run.entries.filter((entry) => entry.kind === 'feedback').map((entry) => entry.text).join('\n');
    return [...this.begin(id, call), ...this.end(id, { result: checked?.refused || said || 'Refused.', isError: true })];
  }

  private begin(id: string, { name, args }: AskedCall): EngineEvent[] {
    if (this.calls.has(id)) return [];
    this.calls.add(id);
    this.open.set(id, name);
    this.ownList ||= isTodoTool(name);
    this.last = null;
    return [{ type: 'tool-call', id, name, args }];
  }

  private end(id: string, { result, isError }: { result: unknown; isError: boolean }): EngineEvent[] {
    const name = this.open.get(id);
    this.open.delete(id);
    return name === undefined ? [] : [{ type: 'tool-result', id, name, result, isError }];
  }

  /** The call an item stands for, or null when it is none. */
  private callOf(item: ThreadItem): AskedCall | null {
    const asked = this.sources.asked(item.id);
    switch (item.type) {
      case 'commandExecution':
        return asked ?? { name: SHELL, args: { command: this.sources.checked(item.id)?.command ?? withoutShell(item.command) } };
      case 'fileChange': {
        const paths = item.changes.map((change) => change.path);
        const changes = item.changes.map(({ path, kind, diff }) => ({ path, kind: kind.type, ...(kind.type === 'update' && kind.move_path ? { movedTo: kind.move_path } : {}), diff }));
        return { name: 'apply_patch', args: { path: paths[0], paths, ...(asked?.name === 'apply_patch' ? asked.args : {}), changes } };
      }
      case 'imageView':
        return asked ?? { name: 'view_image', args: { path: item.path } };
      case 'webSearch':
        return asked ?? { name: 'WebSearch', args: { query: item.query } };
      case 'mcpToolCall': {
        const full = `mcp__${item.server}__${item.tool}`;
        return { name: this.sources.toolName(full) ?? full, args: (item.arguments ?? {}) as Record<string, unknown> };
      }
      default:
        return null;
    }
  }

  private resultOf(item: ThreadItem): { result: unknown; isError: boolean } {
    switch (item.type) {
      case 'commandExecution':
        return this.commandResult(item);
      case 'fileChange': {
        const done = item.changes.map(({ path, kind }) => `${{ add: 'Added', delete: 'Deleted', update: 'Updated' }[kind.type]} ${path}`);
        return item.status === 'completed' ? { result: done.join('\n'), isError: false } : { result: 'The change was not made.', isError: true };
      }
      case 'imageView':
        return { result: `Looked at ${item.path}`, isError: false };
      case 'webSearch':
        return { result: this.sources.redact(clipped(webResult(item))), isError: false };
      case 'mcpToolCall': {
        const raw = this.sources.result(item.id);
        if (raw !== undefined) return { result: raw, isError: isToolError(raw) };
        const text = (item.result?.content ?? []).map((part) => ((part as { text?: unknown } | null)?.text ?? '') as string).filter(Boolean).join('\n');
        const isError = item.status !== 'completed' || item.error !== null;
        return { result: this.sources.redact(item.error?.message ?? (text || (isError ? 'The tool failed.' : 'Done.'))), isError };
      }
      default:
        return { result: null, isError: false };
    }
  }

  private commandResult({ id, status, aggregatedOutput, exitCode }: Item<'commandExecution'>): { result: string; isError: boolean } {
    const refusal = this.sources.refusal(id);
    if (status === 'declined') return { result: refusal ?? 'This command was refused.', isError: true };
    const output = clipped(aggregatedOutput ?? '');
    const failed = status !== 'completed' || (exitCode ?? 0) !== 0;
    const notes = [...(failed ? [exitCode === null || exitCode === -1 ? '(ended before it finished)' : `(exit code ${exitCode})`] : []), ...(refusal ? [refusal] : [])];
    return { result: [output, ...notes].filter(Boolean).join('\n') || '(no output)', isError: failed };
  }

  private say(id: string, text: string): EngineEvent[] {
    if (!text) return [];
    this.said.set(id, (this.said.get(id) ?? 0) + text.length);
    return [{ type: 'text-delta', text: this.apart(`said ${id}`, 'said ') + text }];
  }

  /** A blank line when the last thing shown was another of the same kind. */
  private apart(key: string, kind: string): string {
    const gap = this.last !== null && this.last !== key && this.last.startsWith(kind) ? '\n\n' : '';
    this.last = key;
    return gap;
  }

  private notice(text: string, once = true): EngineEvent[] {
    const clean = this.sources.redact(text);
    if (once && this.noticed.has(clean)) return [];
    this.noticed.add(clean);
    return [{ type: 'notice', text: clean }];
  }
}

/** The pages a search found, by title and address; what else Codex tells of them isn't fixed. */
function webResult({ action, results }: Item<'webSearch'>): string {
  const pages = (results ?? []).flatMap((result) => {
    const { title, url } = (result ?? {}) as { title?: unknown; url?: unknown };
    return typeof url === 'string' ? [typeof title === 'string' ? `${title}\n${url}` : url] : [];
  });
  if (pages.length > 0) return pages.join('\n\n');
  return action?.type === 'openPage' && action.url ? `Opened ${action.url}` : 'Done.';
}

function clipped(output: string): string {
  if (output.length <= MAX_OUTPUT) return output;
  const half = MAX_OUTPUT / 2;
  return `${output.slice(0, half)}\n[... ${output.length - MAX_OUTPUT} characters left out ...]\n${output.slice(-half)}`;
}

/** The command in `"C:\\...\\powershell.exe" -Command 'git status'`, for showing only. */
function withoutShell(line: string): string {
  const command = /^(?:"[^"]*"|'[^']*'|\S+)(?: [-/]\w+)+ ([^]+)$/.exec(line)?.[1];
  if (command === undefined) return line;
  if (/^'[^]*'$/.test(command)) return command.slice(1, -1).replace(/'(?:"'"|\\')'/g, "'");
  return /^"[^]*"$/.test(command) ? command.slice(1, -1).replace(/\\([$`"\\])/g, '$1') : command;
}
