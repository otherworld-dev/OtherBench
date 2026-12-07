import type { CanonMessage, Part } from '../types/messages.js';
import { inputError, type Invalid, type ThreadToolError } from './thread-tools.js';

// The chat's agenda (spec docs/superpowers/specs/2026-12-07-chat-agenda-design.md): a one-line topic and the chat's
// action points, written by the agent with `set_chat_agenda` and shown in the Code panel's Agenda tab and the
// Inspector. Nothing is stored: like `set_chat_status`, the agenda is read back from the replies' own parts, so it
// syncs, follows branches and edits, and needs no table. No Node imports: the web UI imports this module.

export const AGENDA_TOOL = 'set_chat_agenda';
export const AGENDA_MAX_ITEMS = 20;
export const AGENDA_TOPIC_MAX_CHARS = 200;
export const AGENDA_ITEM_MAX_CHARS = 120;

export const SUBAGENT_AGENDA_REFUSAL = "A helper can't set the chat's agenda; the main agent does that.";

/** Where an item stands: finished, being worked on now, still to do, or handed to another chat. */
export const AGENDA_STATES = ['done', 'now', 'todo', 'away'] as const;
export type AgendaState = (typeof AGENDA_STATES)[number];

export interface AgendaItem {
  text: string;
  state: AgendaState;
  /** Only on an `away` item: the chat that took it. */
  chatId?: string;
}

export interface Agenda {
  topic: string;
  items: AgendaItem[];
}

export const AGENDA_TOOL_DESCRIPTION =
  "Keep this chat's agenda, shown to the user beside the chat: a one-line topic and the chat's action points. " +
  'Call it when a plan is agreed, when an item is finished or started, and when the plan changes; not otherwise, and never just to repeat it. ' +
  'Each call sends the whole agenda and replaces the last one. Keep every line short: no questions, instructions or explanations. ' +
  'Mark each item "done", "now" (at most one: what is being worked on), "todo", or "away" when it was handed to another chat ' +
  '(give that chat\'s id in chatId once you know it). The user sees everything you write in the turn, so never repeat your reply after the call.';

export const AGENDA_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    topic: { type: 'string', maxLength: AGENDA_TOPIC_MAX_CHARS, description: 'What this chat is about, in one line.' },
    items: {
      type: 'array',
      maxItems: AGENDA_MAX_ITEMS,
      items: {
        type: 'object',
        properties: {
          text: { type: 'string', maxLength: AGENDA_ITEM_MAX_CHARS, description: 'The action point, in one short line.' },
          state: { type: 'string', enum: [...AGENDA_STATES], description: '"done", "now" (at most one), "todo", or "away" (handed to another chat).' },
          chatId: { type: 'string', description: 'Only on an "away" item: the id of the chat that took it, once known.' },
        },
        required: ['text', 'state'],
      },
      description: 'The action points, in order.',
    },
  },
  required: ['topic', 'items'],
};

const invalid = (reason: string): Invalid => ({ invalid: reason });

const isState = (v: unknown): v is AgendaState => typeof v === 'string' && (AGENDA_STATES as readonly string[]).includes(v);

/** One line: runs of whitespace (newlines included) become one space. */
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

function parseItem(raw: unknown): AgendaItem | Invalid {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return invalid('Each item is { text, state }.');
  const { text, state, chatId } = raw as Record<string, unknown>;
  if (typeof text !== 'string' || oneLine(text) === '') return invalid('Each item needs some text.');
  if (oneLine(text).length > AGENDA_ITEM_MAX_CHARS) return invalid(`Keep each item to ${AGENDA_ITEM_MAX_CHARS} characters.`);
  if (!isState(state)) return invalid('"state" must be "done", "now", "todo" or "away".');
  const item: AgendaItem = { text: oneLine(text), state };
  // Some providers send null for an optional field they leave unset.
  if (chatId === undefined || chatId === null || chatId === '') return item;
  if (typeof chatId !== 'string') return invalid('"chatId" must be text.');
  if (state !== 'away') return invalid('"chatId" only goes on an "away" item.');
  return { ...item, chatId: chatId.trim() };
}

/** `set_chat_agenda` input, held to its limits. */
export function parseAgenda(args: unknown): Agenda | Invalid {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return invalid('Send { topic, items }.');
  const { topic, items } = args as Record<string, unknown>;
  if (typeof topic !== 'string' || oneLine(topic) === '') return invalid('"topic" needs one line saying what the chat is about.');
  if (oneLine(topic).length > AGENDA_TOPIC_MAX_CHARS) return invalid(`Keep "topic" to ${AGENDA_TOPIC_MAX_CHARS} characters.`);
  const list = items === undefined || items === null ? [] : items;
  if (!Array.isArray(list)) return invalid('"items" must be a list.');
  if (list.length > AGENDA_MAX_ITEMS) return invalid(`"items" can have at most ${AGENDA_MAX_ITEMS} entries.`);
  const parsed: AgendaItem[] = [];
  for (const raw of list) {
    const item = parseItem(raw);
    if ('invalid' in item) return item;
    parsed.push(item);
  }
  if (parsed.filter((i) => i.state === 'now').length > 1) return invalid('Only one item can be "now".');
  return { topic: oneLine(topic), items: parsed };
}

/** Ends every successful result, for the same reason as the status tool's note. */
export const AGENDA_SET_NOTE = "The agenda is beside the chat; don't repeat it in your reply. If your reply is written, end the turn here.";

/** `set_chat_agenda`: nothing to store; the views read the call itself. */
export function runAgendaCommand(args: unknown): string | ThreadToolError {
  const agenda = parseAgenda(args);
  if ('invalid' in agenda) return inputError(agenda.invalid);
  const done = agenda.items.filter((i) => i.state === 'done').length;
  return `Agenda set: ${done} of ${agenda.items.length} done. ${AGENDA_SET_NOTE}`;
}

/** A result that is a refusal or an input error: Claude Code sets `isError`; the API engines store `{ error: true }`. */
function isFailedResult(p: Extract<Part, { type: 'tool-result' }>): boolean {
  return p.isError || (typeof p.result === 'object' && p.result !== null && (p.result as { error?: unknown }).error === true);
}

/** The ids of these parts' `set_chat_agenda` calls that didn't take: an error result, or arguments that don't parse. */
export function failedAgendaCalls(parts: readonly Part[]): Set<string> {
  const results = new Map<string, Extract<Part, { type: 'tool-result' }>>();
  for (const p of parts) if (p.type === 'tool-result' && p.name === AGENDA_TOOL) results.set(p.id, p);
  const failed = new Set<string>();
  for (const p of parts) {
    if (p.type !== 'tool-call' || p.name !== AGENDA_TOOL) continue;
    const result = results.get(p.id);
    if (result && (isFailedResult(result) || 'invalid' in parseAgenda(p.args))) failed.add(p.id);
  }
  return failed;
}

/**
 * The reply's agenda: its last top-level `set_chat_agenda` call whose result came back without an error and whose
 * arguments parse. A helper's calls sit inside its `subagent` part, so they never count. Null when there is none.
 */
export function agendaOf(parts: readonly Part[]): Agenda | null {
  const ok = new Set<string>();
  for (const p of parts) if (p.type === 'tool-result' && p.name === AGENDA_TOOL && !isFailedResult(p)) ok.add(p.id);
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p?.type !== 'tool-call' || p.name !== AGENDA_TOOL || !ok.has(p.id)) continue;
    const agenda = parseAgenda(p.args);
    if (!('invalid' in agenda)) return agenda;
  }
  return null;
}

/** The agenda on this path (oldest message first): the newest reply's that has one. Null when none does. */
export function chatAgendaOf(path: readonly CanonMessage[]): { agenda: Agenda; messageId: string; at: number } | null {
  for (let i = path.length - 1; i >= 0; i--) {
    const m = path[i];
    if (m?.role !== 'assistant') continue;
    const agenda = agendaOf(m.parts);
    if (agenda) return { agenda, messageId: m.id, at: m.createdAt };
  }
  return null;
}

/** How a chat began from another chat, read from its first message; null for an ordinary chat. */
export type ChatOrigin =
  /** A fresh-chat handover: the same work carried on. It keeps an agenda, starting from the old chat's. */
  | { kind: 'handover'; chatId: string; title: string }
  /** A chat another chat's agent made with `message_chats`: a task handed off. It shows only this note. */
  | { kind: 'sent'; chatId: string; title: string; task: string };

/** The first line of a delivered message's own text, without the "Message from another OtherBench chat" header. */
function sentTask(m: CanonMessage): string {
  const text = m.parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
  // deliveredText (chat-sends.ts) puts three header lines first and the request itself after a blank line.
  const gap = text.indexOf('\n\n');
  const request = text.startsWith('Message from another OtherBench chat') && gap >= 0 ? text.slice(gap + 2) : text;
  const body = request.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  return body.length > AGENDA_ITEM_MAX_CHARS ? `${body.slice(0, AGENDA_ITEM_MAX_CHARS - 1)}…` : body;
}

/**
 * Where the chat came from: its first message (the root of `path`) holds a `handover` link from the old chat, or a
 * `chat-link` from the chat whose agent made it. A message from another chat arriving later doesn't count.
 */
export function chatOriginOf(path: readonly CanonMessage[]): ChatOrigin | null {
  const first = path[0];
  if (!first) return null;
  for (const p of first.parts) {
    if (p.type === 'handover' && p.direction === 'from') return { kind: 'handover', chatId: p.chatId, title: p.title };
    if (p.type === 'chat-link' && p.kind === 'from') {
      const from = p.chats[0];
      if (from) return { kind: 'sent', chatId: from.chatId, title: from.title, task: sentTask(first) };
    }
  }
  return null;
}
