import type { EngineRequest } from '../ports/chat-engine.js';
import type { CanonMessage, Part } from '../types/messages.js';
import { MAX_HISTORY_ATTACHMENT_BYTES } from './attachment-binding.js';
import { contextLineOf, isClearName } from './context-lines.js';
import { listedName, MAX_REQUEST_ATTACHMENT_BYTES, MAX_REQUEST_ATTACHMENTS, OMISSION_REASONS, omissionNote, selectWithinBudget, withinAfterLoad, type Omission } from './request-budget.js';
import { sniffToolImageMime } from './tool-images.js';

/** What an engine that keeps the history itself sends for a turn: the new message, its images, and what it leaves out. */

const lastOf = (req: EngineRequest): CanonMessage | undefined => req.messages[req.messages.length - 1];

/** The focus of the /compact the new message is ('' for none), or null when it isn't one. */
export function compactFocus(req: EngineRequest): string | null {
  const last = lastOf(req);
  const line = last ? contextLineOf(last) : null;
  return line?.kind === 'compact' ? (line.focus ?? '') : null;
}

/**
 * Whether the new message starts with /clear (or /reset, /new) in any case. It is never sent: OtherBench would still
 * think the session holds the whole chat. The turns route refuses it first; this is the backstop.
 */
export function sendsClear(req: EngineRequest): boolean {
  const first = lastOf(req)?.parts.find((p) => p.type === 'text');
  const name = first?.type === 'text' ? /^\/([A-Za-z0-9][\w:.-]*)(\s|$)/.exec(first.text)?.[1] : undefined;
  return name !== undefined && isClearName(name);
}

export const textOf = (m: CanonMessage | undefined): string => (m?.parts ?? []).filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n');

/**
 * The names of the new message's non-image attachments, which these engines
 * are not given, as they go into the transcript's notice and into the
 * prompt: each cleaned by `listedName` (one line, no control or hidden
 * character, at most 80 characters, no quote, no bracket that could close a
 * note, no comma that could pass for two names). A name with nothing left in
 * it is still listed, so the file is not dropped from the count.
 */
export const skippedFiles = (m: CanonMessage | undefined): string[] => (m?.parts ?? []).flatMap((p) => (p.type === 'file' ? [listedName(p.filename) || 'unnamed file'] : []));

/** The transcript's line about the new message's images that were not sent to `to` (how many, and each reason once), or null when all were. */
export function omittedImagesNotice(omitted: Omission[], to: string): string | null {
  if (omitted.length === 0) return null;
  const reasons = [...new Set(omitted.map((why) => OMISSION_REASONS[why]))];
  return `Not sent to ${to}: ${omitted.length} ${omitted.length === 1 ? 'image' : 'images'} (${reasons.join('; ')}).`;
}

/** An image to send, or the note that goes in its place. */
export type NewImage = { mime: string; base64: string } | { note: string };

/**
 * The new message's images, when the model takes them, each as what goes in
 * its place: the image, or the note for one left out
 * (the notes the API engine writes), in the order of the parts. They are
 * picked from the references and the sizes their rows state before any is
 * read (the same selector the API engine uses): the newest few, each within
 * the upload cap and all together within the request's room, each file once;
 * the type sent is the one the bytes have. Nothing is left out silently:
 * `omitted` says why for each, for the transcript's notice.
 */
export async function newImages(req: EngineRequest): Promise<{ images: NewImage[]; omitted: Omission[] }> {
  const sent: NewImage[] = [];
  const omitted: Omission[] = [];
  const images = (lastOf(req)?.parts ?? []).filter((p): p is Extract<Part, { type: 'image' }> => p.type === 'image');
  if (images.length === 0 || !req.loadAttachment || !(req.profile.model?.supportsVision ?? true)) return { images: sent, omitted };
  const leaveOut = (why: Omission): void => {
    omitted.push(why);
    sent.push({ note: omissionNote(why) });
  };
  const distinct = [...new Map(images.map((p) => [p.attachmentId, p])).values()];
  const limits = { maxCount: MAX_REQUEST_ATTACHMENTS, maxEach: MAX_HISTORY_ATTACHMENT_BYTES, maxTotal: MAX_REQUEST_ATTACHMENT_BYTES };
  const newestFirst = [...distinct].reverse().map((p) => ({ key: p.attachmentId, size: req.attachmentSize ? req.attachmentSize(p.attachmentId) : undefined }));
  const verdicts = selectWithinBudget(newestFirst, limits);
  const loaded = { bytes: 0 };
  for (const part of distinct) {
    const verdict = verdicts.get(part.attachmentId) ?? 'unknown';
    if (verdict !== 'load') {
      leaveOut(verdict);
      continue;
    }
    const bytes = await req.loadAttachment(part.attachmentId);
    if (!withinAfterLoad(bytes.length, loaded, limits)) {
      leaveOut(bytes.length > limits.maxEach ? 'too-large' : 'over-budget');
      continue;
    }
    const mime = sniffToolImageMime(bytes);
    if (mime === null) leaveOut('not-image');
    else sent.push({ mime, base64: bytes.toString('base64') });
  }
  return { images: sent, omitted };
}
