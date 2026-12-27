import type { CanonMessage, Part } from '../types/messages.js';
import type { EngineId } from './engine-traits.js';
import { defuse } from './global-memory.js';
import { clip, historySummaryBlock } from './history-summary.js';
import { isAskTool, isPlanTool } from './thread-tools.js';

/**
 * A chat's history as a block of text, for an engine that joins the chat or
 * comes back to it: text verbatim, tool calls as one-liners, reasoning and
 * system prompts dropped. Where another engine also worked, commands show how
 * they ended and the reader is told that files may have changed. No Node
 * imports.
 */

/**
 * Most recent characters of history kept, about 15K tokens. The block stays in
 * the session it starts, so it is read again with every later turn there, not
 * only once.
 */
export const HISTORY_CHAR_LIMIT = 60_000;
/** How much of a failed command's output is shown: its end. */
export const FAILED_OUTPUT_CHARS = 1_000;
export const OTHERS_WORKED_HERE =
  'Other AI assistants have also worked in this chat and its folder. Files may have changed since you last saw them: read a file again before you edit it.';

/** A stored summary longer than this is cut, so the newest messages still have room. */
const SUMMARY_MAX_CHARS = HISTORY_CHAR_LIMIT / 2;

export interface HistoryBlockInput {
  /** Oldest first, without the new user message. */
  messages: CanonMessage[];
  /** Who will read it. */
  reader: EngineId;
  engineOf: (m: CanonMessage) => EngineId | null;
  /**
   * The stored summary of the chat's start (docs/features/history-summary.md),
   * already checked against the messages it covers (`trustedHistorySummary`).
   * Shown only when a message it covers is left out.
   */
  summary?: { uptoMessageId: string; text: string };
}

export interface ToolOutcome {
  result: unknown;
  isError: boolean;
}

function resultText(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result) ?? '';
}

function field(value: unknown, name: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
}

function pathOrCommand(args: unknown): string {
  const v = field(args, 'path') ?? field(args, 'file_path') ?? field(args, 'command');
  return typeof v === 'string' ? ` ${v.length > 120 ? `${v.slice(0, 117)}...` : v}` : '';
}

/** The question texts of an ask call, read leniently (it may be malformed). */
function askedQuestions(args: unknown): string {
  const list = field(args, 'questions');
  if (!Array.isArray(list)) return '?';
  return list.map((q) => (typeof field(q, 'question') === 'string' ? (field(q, 'question') as string) : '?')).join(' / ');
}

/** Every character that starts a new line somewhere. */
const LINE_END = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
/** Terminal escape sequences: OSC (title and link), CSI (colour and cursor), then any other. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const ANSI = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\n\r]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g;
/** Control characters but tab, once the line ends are split off. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f-\x9f]/g;

/** The end of a failed command's output, as plain text, each line marked so that none reads as someone speaking. */
function outputTail(result: unknown): string {
  const output = field(result, 'output');
  let tail = (typeof output === 'string' ? output : resultText(result)).replace(ANSI, '').slice(-FAILED_OUTPUT_CHARS);
  // Never start inside a surrogate pair.
  const code = tail.charCodeAt(0);
  if (code >= 0xdc00 && code <= 0xdfff) tail = tail.slice(1);
  return tail
    .trimEnd()
    .split(LINE_END)
    .map((line) => `\n  | ${line.replace(CONTROL, '')}`)
    .join('');
}

/** How a command ended, as far as its result says; undefined when it says nothing. */
function commandEnd(result: unknown): { status: string; failed: boolean } | undefined {
  if (field(result, 'timedOut') === true) return { status: 'timed out', failed: true };
  const exit = field(result, 'exitCode');
  if (typeof field(result, 'signal') === 'string' || exit === null) return { status: 'killed', failed: true };
  return typeof exit === 'number' ? { status: `exit ${exit}`, failed: exit !== 0 } : undefined;
}

/**
 * One tool call with its result as a history shows it. `detail` adds what
 * another engine's work needs: how a command ended, and the end of a failed
 * command's output. Nothing else a tool returned is shown, but for the answers
 * to questions and plans.
 */
export function toolLine(call: { name: string; args: unknown }, seen: ToolOutcome | undefined, detail: boolean): string {
  // Questions and plans keep what was decided (spec 2026-10-12-thread-cards-design §6).
  if (isAskTool(call.name)) return `[asked: ${askedQuestions(call.args)} -> ${(seen ? resultText(seen.result) : 'no answer').slice(0, 500)}]`;
  if (isPlanTool(call.name)) return `[plan -> ${(seen ? resultText(seen.result) : 'no answer').split('\n')[0]}]`;
  // A command by its arguments or its result: no other tool's `signal` or output is read.
  const isCommand = typeof field(call.args, 'command') === 'string' || field(seen?.result, 'exitCode') !== undefined;
  const ended = detail && isCommand ? commandEnd(seen?.result) : undefined;
  const line = `[tool ${call.name}${pathOrCommand(call.args)} -> ${ended?.status ?? (seen?.isError ? 'error' : 'ok')}]`;
  const failed = seen?.isError === true || ended?.failed === true;
  return detail && isCommand && failed ? `${line}${outputTail(seen?.result)}` : line;
}

function renderParts(parts: Part[], results: Map<string, ToolOutcome>, detail: boolean): string {
  const lines: string[] = [];
  for (const p of parts) {
    if (p.type === 'text') lines.push(p.text);
    else if (p.type === 'tool-call') lines.push(toolLine(p, results.get(p.id), detail));
    else if (p.type === 'image' || p.type === 'file') lines.push('[attachment]');
  }
  return lines.join('\n');
}

/** Stored text must not end the block early: a closing tag in it, however it is written, is defused. */
function fenced(text: string): string {
  return defuse(text, 'otherbench-history');
}

function renderMessage(m: CanonMessage, detail: boolean): string {
  const results = new Map<string, ToolOutcome>();
  for (const p of m.parts) if (p.type === 'tool-result') results.set(p.id, p);
  const who = m.role === 'user' ? '[user]' : m.producedBy ? `[assistant: ${m.producedBy.profileName} · ${m.producedBy.modelId}]` : '[assistant]';
  // A user note inside a reply ends the assistant block where it falls: it is the user's, then the reply goes on.
  const out: string[] = [];
  let run: Part[] = [];
  const flush = () => {
    if (run.length > 0) out.push(`${who} ${renderParts(run, results, detail)}`);
    run = [];
  };
  for (const p of m.parts) {
    if (p.type !== 'user-note') {
      run.push(p);
      continue;
    }
    flush();
    out.push(`[user] ${[p.text, ...p.attachments.map(() => '[attachment]')].filter((l) => l.length > 0).join('\n')}`);
  }
  if (run.length > 0 || out.length === 0) flush();
  return fenced(out.join('\n\n'));
}

/** The newest of `blocks` that fit in `limit`, whole; the end of the newest alone when it doesn't fit by itself. */
function newestThatFit(blocks: string[], limit: number): string {
  const kept: string[] = [];
  let size = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    const add = block.length + (kept.length > 0 ? 2 : 0);
    if (size + add > limit) {
      if (kept.length === 0) kept.push(block.slice(block.length - limit));
      break;
    }
    kept.unshift(block);
    size += add;
  }
  return kept.join('\n\n');
}

/** The messages as blocks of text, and the note about other engines when one of them worked here. */
function read(i: HistoryBlockInput): { messages: CanonMessage[]; blocks: string[]; note: string } {
  const messages = i.messages.filter((m) => m.role !== 'system');
  const others = messages.some((m) => {
    const engine = i.engineOf(m);
    return engine !== null && engine !== i.reader;
  });
  return { messages, blocks: messages.map((m) => renderMessage(m, others)), note: others ? `${OTHERS_WORKED_HERE}\n\n` : '' };
}

function wrap(heading: string, content: string): string {
  return `<otherbench-history>\n${heading}\n\n${content}\n</otherbench-history>`;
}

/**
 * The history for an engine that joins the chat: the newest whole messages that
 * fit in HISTORY_CHAR_LIMIT characters (the end of the newest one alone, when
 * even that is longer), after the stored summary of what was dropped. '' when
 * there is nothing.
 */
export function historyBlock(i: HistoryBlockInput): string {
  const { messages, blocks, note } = read(i);
  if (blocks.length === 0) return '';
  let body = blocks.join('\n\n');
  if (body.length > HISTORY_CHAR_LIMIT) {
    // It covers the chat's start, which is what was left out.
    const summary = i.summary && messages.some((m) => m.id === i.summary!.uptoMessageId) ? i.summary.text : null;
    const before = summary === null ? '' : `${fenced(historySummaryBlock(clip(summary, SUMMARY_MAX_CHARS)))}\n\n`;
    body = `[earlier messages omitted]\n${before}${newestThatFit(blocks, HISTORY_CHAR_LIMIT - before.length)}`;
  }
  return wrap('The conversation so far in OtherBench, before you joined it:', `${note}${body}`);
}

/**
 * What happened since an engine's last reply, whole: null when it would exceed
 * HISTORY_CHAR_LIMIT, '' when nothing did.
 */
export function catchUpBlock(i: HistoryBlockInput): string | null {
  const { blocks, note } = read(i);
  if (blocks.length === 0) return '';
  const block = wrap('What happened in this chat since your last reply:', `${note}${blocks.join('\n\n')}`);
  return block.length > HISTORY_CHAR_LIMIT ? null : block;
}
