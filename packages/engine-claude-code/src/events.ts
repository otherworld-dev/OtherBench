import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SubagentEvent } from '@otherbench/core/domain/parts.js';
import { IMAGE_NOT_KEPT } from '@otherbench/core/domain/tool-images.js';
import type { EngineEvent } from '@otherbench/core/ports/chat-engine.js';
import type { HelperRegistry } from './helpers.js';

export type MappedEvent =
  | EngineEvent
  | { type: 'init'; sessionId: string; tools: string[]; mcpServers: { name: string; status: string }[]; permissionMode: string | null }
  /**
   * A turn's failed result. `status` is the HTTP status the SDK gave for a failed API call, and `apiError` its own
   * error type from the reply's last assistant message (`SDKAssistantMessageError`): each present only when the SDK said.
   * `refused`: the model refused, by the stop reason of the result or of that message.
   */
  | { type: 'result-error'; text: string; status?: number; apiError?: string; refused?: true }
  | { type: 'rate-limited'; resetsAt: number | null }
  /** Claude Code swapped the conversation for a summary: on /compact (manual) or by itself near the context limit (auto). */
  | { type: 'compacted'; trigger: 'manual' | 'auto'; preTokens: number; postTokens: number | null }
  /** A slash command's own failure, from its `<local-command-stderr>` (tags stripped, trimmed). */
  | { type: 'command-error'; text: string };

type Block = { type: string; [k: string]: unknown };

function blocksOf(message: unknown): Block[] {
  const content = (message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

/**
 * A tool result as the transcript keeps it: its text items, one per line (a
 * computer result's screen-content line stays a line of its own), and nothing
 * that isn't text. A string or anything else is kept as it is.
 */
function resultText(content: unknown): unknown {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((c): c is { text: string } => !!c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string')
      .map((c) => c.text)
      .join('\n');
  }
  return content;
}

const isImageBlock = (c: unknown): boolean => !!c && typeof c === 'object' && (c as { type?: unknown }).type === 'image';

/**
 * A main-agent tool result that holds an image, as the items an API model's
 * tool returns (`{ type: 'text', text }` and `{ type: 'image', data, mimeType }`,
 * in order), so TurnRunner stores each image the one way every tool image is
 * stored (`keepToolImages`: checked by its bytes, kept in the blob store,
 * replaced by a reference before anything is broadcast or saved). An image
 * block with base64 data becomes an inline item, its `media_type` only a
 * claim the bytes are checked against; any other image (a URL or file source,
 * no data) is the not-kept note; anything that is neither text nor an image is
 * left out, as `resultText` leaves it. A result with no image block is
 * `resultText`'s string, as it always was.
 */
function resultItems(content: unknown): unknown {
  if (!Array.isArray(content) || !content.some(isImageBlock)) return resultText(content);
  const items: unknown[] = [];
  for (const c of content as unknown[]) {
    if (!c || typeof c !== 'object') continue;
    const block = c as Record<string, unknown>;
    if (typeof block['text'] === 'string' && block['type'] !== 'image') {
      items.push({ type: 'text', text: block['text'] });
      continue;
    }
    if (block['type'] !== 'image') continue;
    const source = (block['source'] ?? null) as Record<string, unknown> | null;
    if (source !== null && typeof source === 'object' && source['type'] === 'base64' && typeof source['data'] === 'string') {
      items.push({ type: 'image', data: source['data'], mimeType: typeof source['media_type'] === 'string' ? source['media_type'] : '' });
    } else {
      items.push({ type: 'text', text: IMAGE_NOT_KEPT });
    }
  }
  return items;
}

/** The text of a user message whose string content is wrapped in `<local-command-stderr>`, or null. */
function commandStderr(message: unknown): string | null {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content !== 'string') return null;
  const match = /^\s*<local-command-stderr>([\s\S]*)<\/local-command-stderr>\s*$/.exec(content);
  const inner = match?.[1]?.trim();
  return inner ? inner : null;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/** OtherBench's generators, relayed: their result in the reply is the tool's own (`relayedResult`), not the transcript's text. */
const MEDIA_TOOLS: ReadonlySet<string> = new Set(['generate_image', 'generate_video']);

/** A tool's own error result (`{ error: true, ... }`), as the tool provider returns one. */
const isErrorResult = (v: unknown): boolean => typeof v === 'object' && v !== null && (v as { error?: unknown }).error === true;

/** Claude Code's tools that start a helper (a subagent). */
const HELPER_TOOLS: ReadonlySet<string> = new Set(['Task', 'Agent']);
/** The longest error a failed helper's card shows. */
const HELPER_ERROR_MAX = 500;

export interface SdkEventMapperOptions {
  /** Tool names reported under another name (this process's own OtherBench tools as `artifact` and `recall`). */
  renames?: ReadonlyMap<string, string>;
  /** Where each helper and the tool calls it makes are recorded, for the approval gate. Without it helpers still get their cards. */
  helpers?: HelperRegistry;
  /** The reply's profile and model: a helper's card names them unless its call names another model. */
  profileId?: string;
  modelId?: string;
  now?: () => number;
  /** Told each helper card it starts (by the Task call's id), so the engine knows which reply holds it. */
  onCard?: (callId: string) => void;
  /**
   * What OtherBench's server returned for a relayed call, by its tool-use id,
   * taken (and forgotten) once: a generator's image or video, which Claude
   * Code's own transcript of the call doesn't keep. Undefined when none is held.
   */
  relayedResult?: (toolUseId: string) => unknown;
}

/**
 * Turns the SDK's message stream into OtherBench engine events, one turn at a time.
 * Text comes from partial stream deltas (main agent only); an assistant
 * message's text blocks are used only when no deltas arrived for it.
 *
 * A helper the main agent starts with its Task or Agent tool becomes a
 * `subagent` card, keyed by that tool call's id: the calls and results it
 * makes (linked by `parent_tool_use_id`) go into its card instead of the
 * reply's own tool calls, and the Task call's result is its report. Every
 * call the gate approved is still shown, on the card that made it. A helper
 * Claude Code moved to the background finishes with its task notification,
 * not the placeholder result its Task call returns at once.
 */
export class SdkEventMapper {
  private readonly toolNames = new Map<string, string>();
  private sawDelta = false;
  /** The SDK's error type on the reply's latest own assistant message, kept for the result that follows. */
  private apiError: string | null = null;
  /** Whether that message ended in the model's refusal. */
  private refused = false;
  private readonly renames: ReadonlyMap<string, string>;
  /** Helpers started and not finished yet, and those running in the background. */
  private readonly openHelpers = new Set<string>();
  private readonly backgrounded = new Set<string>();
  /** Claude Code's task ids by the tool call that started them, for its later task messages. */
  private readonly taskCalls = new Map<string, string>();
  /** The stream index of the main agent's thinking block still open (-1 when it had none), or null, and when it opened. */
  private thinkingIndex: number | null = null;
  private thinkingSince = 0;
  /** How much context the reply's own agent's latest model call read (input plus cache read and written), or null before any said. */
  private lastContext: number | null = null;
  private readonly now: () => number;

  constructor(private readonly options: SdkEventMapperOptions = {}) {
    this.renames = options.renames ?? new Map();
    this.now = options.now ?? Date.now;
  }

  private helperEvent(callId: string, event: SubagentEvent): MappedEvent {
    return { type: 'subagent', callId, event };
  }

  /** The events that start a helper's card for the Task call `id`. */
  private startHelper(id: string, input: unknown): MappedEvent[] {
    const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const kind = text(args['subagent_type']);
    const label = text(args['description']) ?? kind ?? 'Helper';
    this.openHelpers.add(id);
    this.options.helpers?.start(id, label);
    this.options.onCard?.(id);
    return [
      this.helperEvent(id, {
        type: 'start',
        label,
        prompt: text(args['prompt']) ?? '',
        profileId: this.options.profileId ?? '',
        profileName: kind ?? 'general-purpose',
        modelId: text(args['model']) ?? this.options.modelId ?? '',
      }),
      this.helperEvent(id, { type: 'running', at: this.now() }),
    ];
  }

  /** The events that finish a helper's card, once: its report (when there is one) and its end. */
  private endHelper(id: string, status: 'complete' | 'error' | 'cancelled', report: string | null, error?: string): MappedEvent[] {
    if (!this.openHelpers.delete(id)) return [];
    this.backgrounded.delete(id);
    return [
      ...(report ? [this.helperEvent(id, { type: 'text-delta', text: report })] : []),
      this.helperEvent(id, { type: 'end', status, ...(error ? { error: error.slice(0, HELPER_ERROR_MAX) } : {}), at: this.now() }),
    ];
  }

  /** The helpers still open that Claude Code moved to the background. */
  openBackgroundHelpers(): string[] {
    return [...this.openHelpers].filter((id) => this.backgrounded.has(id));
  }

  /**
   * The reply is ending (its result, or a stop) with these helpers still
   * working in the background: their cards say so rather than stopped, and an
   * earlier reply's card is updated from the engine's background tasks later.
   */
  backgroundOpen(): MappedEvent[] {
    const out: MappedEvent[] = [];
    for (const id of this.openBackgroundHelpers()) {
      this.openHelpers.delete(id);
      this.backgrounded.delete(id);
      out.push(this.helperEvent(id, { type: 'background', at: this.now() }));
    }
    return out;
  }

  /** The helper whose own call this message is, or null for the reply's own agent (or a helper it doesn't know). */
  private helperOf(m: Record<string, unknown>): string | null {
    const parent = m['parent_tool_use_id'];
    return typeof parent === 'string' && this.openHelpers.has(parent) ? parent : null;
  }

  /**
   * A helper's message this reply didn't start the helper of: an earlier
   * reply's helper still working in the background (or a helper's own
   * helper). It isn't this reply's, so it's left out; the engine's background
   * tasks show what it does.
   */
  private isStrangers(m: Record<string, unknown>): boolean {
    return typeof m['parent_tool_use_id'] === 'string' && this.helperOf(m) === null;
  }

  map(msg: SDKMessage): MappedEvent[] {
    const m = msg as unknown as Record<string, unknown>;
    switch (m['type']) {
      case 'system': {
        if (m['subtype'] === 'task_started' || m['subtype'] === 'task_updated' || m['subtype'] === 'task_notification') return this.taskMessage(m);
        if (m['subtype'] === 'compact_boundary') return this.compactBoundary(m);
        // Claude Code's estimate of the open thinking block's tokens so far, about once a second. It names no
        // helper, so it counts only while the reply's own agent is thinking.
        if (m['subtype'] === 'thinking_tokens') {
          const tokens = m['estimated_tokens'];
          return this.thinkingIndex !== null && typeof tokens === 'number' ? [{ type: 'thinking', since: this.thinkingSince, tokens }] : [];
        }
        if (m['subtype'] === 'local_command_output') {
          // A local command's answer (not seen in the live probe, mapped anyway): the reply's text, unless a helper's.
          const content = m['content'];
          return m['parent_tool_use_id'] == null && typeof content === 'string' && content ? [{ type: 'text-delta', text: content }] : [];
        }
        if (m['subtype'] !== 'init') return [];
        const servers = (m['mcp_servers'] as { name: string; status: string }[] | undefined) ?? [];
        return [{ type: 'init', sessionId: String(m['session_id']), tools: (m['tools'] as string[] | undefined) ?? [], mcpServers: servers.map(({ name, status }) => ({ name, status })), permissionMode: typeof m['permissionMode'] === 'string' ? (m['permissionMode']) : null }];
      }
      case 'stream_event': {
        if (m['parent_tool_use_id'] !== null) return [];
        const event = m['event'] as { type?: string; index?: number; content_block?: { type?: string }; delta?: { type?: string; text?: string; thinking?: string } } | null | undefined;
        // A thinking block opening and closing: its text may never come (Opus leaves it out), so the start alone says it is thinking.
        if (event?.type === 'content_block_start' && (event.content_block?.type === 'thinking' || event.content_block?.type === 'redacted_thinking')) {
          this.thinkingIndex = typeof event.index === 'number' ? event.index : -1;
          this.thinkingSince = this.now();
          return [{ type: 'thinking', since: this.thinkingSince }];
        }
        if (event?.type === 'content_block_stop' && this.thinkingIndex !== null && (event.index === this.thinkingIndex || this.thinkingIndex === -1)) return this.stopThinking();
        if (event?.type === 'message_stop') return this.stopThinking();
        if (event?.type !== 'content_block_delta' || !event.delta) return [];
        if (event.delta.type === 'text_delta' && event.delta.text) { this.sawDelta = true; return [{ type: 'text-delta', text: event.delta.text }]; }
        if (event.delta.type === 'thinking_delta' && event.delta.thinking) { this.sawDelta = true; return [{ type: 'reasoning-delta', text: event.delta.thinking }]; }
        return [];
      }
      case 'assistant': {
        if (this.isStrangers(m)) return [];
        const out: MappedEvent[] = [];
        const isMain = m['parent_tool_use_id'] === null;
        const helper = this.helperOf(m);
        if (isMain) {
          // Each API call's own usage: the last one is what the next call will read again, near enough.
          const usage = (m['message'] as { usage?: Record<string, unknown> } | undefined)?.usage;
          if (usage) this.lastContext = num(usage['input_tokens']) + num(usage['cache_read_input_tokens']) + num(usage['cache_creation_input_tokens']);
        }
        for (const block of blocksOf(m['message'])) {
          if (block.type === 'tool_use') {
            const id = String(block['id']);
            const sdkName = String(block['name']);
            const name = this.renames.get(sdkName) ?? sdkName;
            this.toolNames.set(id, name);
            if (helper !== null) {
              this.options.helpers?.own(id, helper);
              out.push(this.helperEvent(helper, { type: 'tool-call', id, name, args: block['input'] }));
              continue;
            }
            out.push({ type: 'tool-call', id, name, args: block['input'] });
            if (isMain && HELPER_TOOLS.has(sdkName) && !this.openHelpers.has(id)) out.push(...this.startHelper(id, block['input']));
          } else if (block.type === 'text' && isMain && !this.sawDelta && typeof block['text'] === 'string') {
            out.push({ type: 'text-delta', text: block['text'] });
          }
        }
        if (isMain) this.sawDelta = false;
        if (isMain) this.apiError = typeof m['error'] === 'string' ? m['error'] : null;
        if (isMain) this.refused = (m['message'] as { stop_reason?: unknown } | undefined)?.stop_reason === 'refusal';
        // Claude Code's own limit message ("You've hit your limit"): the account is limited, with no reset time given.
        if (m['error'] === 'rate_limit') out.push({ type: 'rate-limited', resetsAt: null });
        return out;
      }
      case 'user': {
        if (this.isStrangers(m)) return [];
        // A built-in command that failed says why in a user message of its own (live probe, /security-review).
        const stderr = m['parent_tool_use_id'] == null ? commandStderr(m['message']) : null;
        if (stderr !== null) return [{ type: 'command-error', text: stderr }];
        const out: MappedEvent[] = [];
        const helper = this.helperOf(m);
        for (const block of blocksOf(m['message'])) {
          if (block.type !== 'tool_result') continue;
          const id = String(block['tool_use_id']);
          const name = this.toolNames.get(id) ?? 'unknown';
          // The main agent's generation: the tool's own result (its image or video, for TurnRunner to
          // store), or its text when OtherBench's server held none (the call never reached it). A held
          // result says itself whether it failed.
          const held = helper === null && MEDIA_TOOLS.has(name) ? this.options.relayedResult?.(id) : undefined;
          // The reply's own call keeps its images (a relayed screenshot, a picture Claude Code read) for TurnRunner
          // to store. A helper's call and a helper's report (its Task call) keep their text: TurnRunner stores images
          // only from the reply's own tool results, so base64 must never reach a helper's card.
          const keepsImages = helper === null && !HELPER_TOOLS.has(name);
          const result = held !== undefined ? held : keepsImages ? resultItems(block['content']) : resultText(block['content']);
          const isError = held !== undefined ? isErrorResult(held) : block['is_error'] === true;
          if (helper !== null) {
            out.push(this.helperEvent(helper, { type: 'tool-result', id, name, result, isError }));
            continue;
          }
          out.push({ type: 'tool-result', id, name, result, isError });
          // A helper's Task call returning is its report, unless it went to the background (its notification ends it).
          if (this.openHelpers.has(id) && !this.backgrounded.has(id)) {
            const report = typeof result === 'string' ? result : null;
            out.push(...(isError ? this.endHelper(id, 'error', null, report ?? 'The helper failed.') : this.endHelper(id, 'complete', text(report))));
          }
        }
        return out;
      }
      case 'rate_limit_event': {
        const info = m['rate_limit_info'] as { status?: string; resetsAt?: number } | undefined;
        return info?.status === 'rejected' ? [{ type: 'rate-limited', resetsAt: info.resetsAt ?? null }] : [];
      }
      case 'result': {
        const background = this.backgroundOpen();
        return [...this.stopThinking(), ...background, ...this.result(m)];
      }
      default:
        return [];
    }
  }

  /** The thinking block's end, once; nothing when none is open. */
  private stopThinking(): MappedEvent[] {
    if (this.thinkingIndex === null) return [];
    this.thinkingIndex = null;
    return [{ type: 'thinking', since: null }];
  }

  /**
   * A turn's result: its usage when it succeeded, else its error. A refusal may come as either.
   * The stop reasons say it. Claude Code's `model_refusal_no_fallback` system message says it too, but
   * doesn't name the agent it is about, so a helper's refusal could be taken for the reply's.
   */
  private result(m: Record<string, unknown>): MappedEvent[] {
    const refused = this.refused || m['stop_reason'] === 'refusal';
    this.refused = false;
    if (m['subtype'] !== 'success' || m['is_error'] === true) {
      const errors = (m['errors'] as string[] | undefined) ?? [];
      const text = errors.join('\n') || String(m['result'] ?? m['subtype'] ?? 'Claude Code reported an error.');
      const status = m['api_error_status'];
      const apiError = this.apiError;
      this.apiError = null;
      return [{ type: 'result-error', text, ...(typeof status === 'number' ? { status } : {}), ...(apiError !== null ? { apiError } : {}), ...(refused ? { refused } : {}) }];
    }
    const u = (m['usage'] ?? {}) as Record<string, unknown>;
    const cached = num(u['cache_read_input_tokens']);
    const written = num(u['cache_creation_input_tokens']);
    return [{
      type: 'finish',
      finishReason: refused ? 'refusal' : typeof m['stop_reason'] === 'string' ? (m['stop_reason']) : 'stop',
      usage: {
        tokensIn: num(u['input_tokens']) + cached + written,
        tokensOut: num(u['output_tokens']),
        tokensCached: cached,
        tokensCacheWrite: written,
        tokensReasoning: 0,
        ...(this.lastContext !== null ? { contextTokens: this.lastContext } : {}),
      },
    }];
  }

  /** A compaction's boundary: what triggered it and the context's size either side. */
  private compactBoundary(m: Record<string, unknown>): MappedEvent[] {
    const meta = (m['compact_metadata'] ?? {}) as Record<string, unknown>;
    const post = meta['post_tokens'];
    return [{ type: 'compacted', trigger: meta['trigger'] === 'auto' ? 'auto' : 'manual', preTokens: num(meta['pre_tokens']), postTokens: typeof post === 'number' ? post : null }];
  }

  /** Claude Code's task messages: a helper moving to the background, and a background helper finishing. */
  private taskMessage(m: Record<string, unknown>): MappedEvent[] {
    const taskId = typeof m['task_id'] === 'string' ? m['task_id'] : null;
    const callId = typeof m['tool_use_id'] === 'string' ? m['tool_use_id'] : taskId !== null ? (this.taskCalls.get(taskId) ?? null) : null;
    if (callId === null || !this.openHelpers.has(callId)) return [];
    if (taskId !== null) this.taskCalls.set(taskId, callId);
    if (m['subtype'] === 'task_started') {
      if (m['is_backgrounded'] === true) this.backgrounded.add(callId);
      return [];
    }
    if (m['subtype'] === 'task_updated') {
      const patch = m['patch'] as { is_backgrounded?: unknown } | undefined;
      if (patch?.is_backgrounded === true) this.backgrounded.add(callId);
      return [];
    }
    const summary = text(m['summary']);
    if (m['status'] === 'completed') return this.endHelper(callId, 'complete', this.backgrounded.has(callId) ? summary : null);
    if (m['status'] === 'failed') return this.endHelper(callId, 'error', null, summary ?? 'The helper failed.');
    if (m['status'] === 'stopped') return this.endHelper(callId, 'cancelled', null);
    return [];
  }
}
