import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { HANDOVER_PROMPT } from '@otherbench/core/domain/handover.js';
import * as newMessage from '@otherbench/core/domain/new-message.js';
import { compactFocus, skippedFiles, textOf } from '@otherbench/core/domain/new-message.js';
import { listedName, MAX_REQUEST_ATTACHMENT_BYTES, type Omission } from '@otherbench/core/domain/request-budget.js';
import { sniffToolImageMime } from '@otherbench/core/domain/tool-images.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { NoteAttachment } from '@otherbench/core/types/messages.js';
import { renderHistory } from './history.js';
import type { SessionPlan } from './session.js';

export { compactFocus, sendsClear, skippedFiles, textOf } from '@otherbench/core/domain/new-message.js';

export type ContentBlock ={ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

/** A message to Claude Code; `uuid` lets the reply find the result of its own turn. */
export const userMessage = (content: ContentBlock[], uuid?: string): SDKUserMessage =>
  ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, origin: { kind: 'human' }, ...(uuid ? { uuid } : {}) }) as unknown as SDKUserMessage;

/** A message that starts with a slash command (`/name`, `/plugin:name args`): Claude Code runs it as that command. */
const COMMAND = /^\/([A-Za-z0-9][\w:.-]*)(\s|$)/;

/** The transcript's line about the new message's images that were not sent, or null when all were. */
export const omittedImagesNotice = (omitted: Omission[]): string | null => newMessage.omittedImagesNotice(omitted, 'Claude Code');

/**
 * A note as content blocks: its text, then its images. A file, or an image
 * over the per-file cap or whose bytes aren't an image, becomes a line in
 * the text instead: Claude Code turns only take images.
 */
export async function noteContent(req: EngineRequest, note: { text: string; attachments: NoteAttachment[] }): Promise<ContentBlock[]> {
  const lines = note.text ? [note.text] : [];
  const images: ContentBlock[] = [];
  const notSent = (a: NoteAttachment): void => {
    lines.push(`(${listedName(a.filename) || 'unnamed file'} wasn't sent: Claude Code only takes images.)`);
  };
  for (const a of note.attachments) {
    const size = req.attachmentSize?.(a.attachmentId);
    if (!a.mime.startsWith('image/') || !req.loadAttachment || (typeof size === 'number' && size > MAX_REQUEST_ATTACHMENT_BYTES)) {
      notSent(a);
      continue;
    }
    const bytes = await req.loadAttachment(a.attachmentId);
    const mediaType = bytes.length > MAX_REQUEST_ATTACHMENT_BYTES ? null : sniffToolImageMime(bytes);
    if (mediaType === null) notSent(a);
    else images.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: bytes.toString('base64') } });
  }
  return [...(lines.length > 0 ? [{ type: 'text' as const, text: lines.join('\n') }] : []), ...images];
}

/** The new message's images as blocks, in the order of the parts, with a note for each left out (core's `newImages`). */
export async function newImages(req: EngineRequest): Promise<{ blocks: ContentBlock[]; omitted: Omission[] }> {
  const { images, omitted } = await newMessage.newImages(req);
  return {
    blocks: images.map((image) => ('note' in image ? { type: 'text', text: image.note } : { type: 'image', source: { type: 'base64', media_type: image.mime, data: image.base64 } })),
    omitted,
  };
}

/** What goes with the new message: the history for a fresh session, what a session returned to has missed, or '' for one carrying straight on. */
export function leadOf(req: EngineRequest, plan: SessionPlan): string {
  return plan.mode === 'fresh' ? renderHistory(req.messages, req.engineOf, req.historySummary) : (plan.catchUp ?? '');
}

/**
 * The new user message as content blocks: `lead` (see `leadOf`), text, then its images (see `newImages`). A /compact is the
 * command alone. A message starting with any other slash command sends only
 * that first text part (later ones, such as the artifacts note, would become
 * its arguments), with the lead after it: the command still
 * runs and the model sees the lead (live probe, test/fixtures/README.md).
 */
export function userContent(req: EngineRequest, lead: string, images: ContentBlock[]): ContentBlock[] {
  const focus = compactFocus(req);
  if (focus !== null) return [{ type: 'text', text: focus ? `/compact ${focus}` : '/compact' }];
  if (req.handover === true) return [{ type: 'text', text: HANDOVER_PROMPT }];
  const last = req.messages[req.messages.length - 1];
  const first = last?.parts.find((p) => p.type === 'text');
  if (first?.type === 'text' && COMMAND.test(first.text)) return [{ type: 'text', text: lead ? `${first.text}\n\n${lead}` : first.text }, ...images];
  const skipped = skippedFiles(last);
  const note = skipped.length > 0 ? `\n\n(Attached files not sent, because Claude Code turns in OtherBench only receive images: ${skipped.join(', ')}.)` : '';
  const text = [lead, textOf(last)].filter((s) => s.length > 0).join('\n\n') + note;
  return [{ type: 'text', text }, ...images];
}
