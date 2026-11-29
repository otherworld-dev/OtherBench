import type { Artifact, Store } from '../ports/store.js';
import type { Part } from '../types/messages.js';
import { currentVersion, branchOf, languageForFile, MAX_ARTIFACT_BYTES, slugForFile, titleForFile } from './artifacts.js';
import { chatAttachment } from './attachment-binding.js';
import { classifyForExtraction, decodeTextFile, MAX_EXTRACTED_TEXT_CHARS, wasCut } from './attachment-text-kinds.js';
import { seededFor, type SeededFile } from './turn-attachments.js';

/**
 * A long attached text file made into an artifact. An upload keeps only the
 * first MAX_EXTRACTED_TEXT_CHARS characters of a file as text, and that is
 * all a model could ever read of it. Here the turn runner reads such a file
 * again, whole, and stores it as a code artifact on the user's message: the
 * model then reads it by line range, searches it and edits it with the
 * artifact tool, and the user downloads the result. What the model is sent
 * in the file's place is `seededFileText` (turn-attachments.ts).
 */
export { SEEDED_HEAD_CHARS, SEEDED_HEAD_LINES, seededFileText, seededFor, type SeededFile } from './turn-attachments.js';

/** Room for "-2", "-3", … on a short id that is already at its 64 characters. */
const SLUG_ROOM = 60;

/**
 * Copies each long text file among `parts` (the new user message's) into an
 * artifact version on that message, once: a file that is plain text, was cut
 * at upload, is this chat's own, and fits an artifact. Returns what it made.
 *
 * A file whose name an artifact on the branch was already made from, by an
 * earlier message, becomes that artifact's next version (the user's new file
 * is now the script; the model's edits stay in the earlier versions), unless
 * its text is what the artifact holds already. Two different files of one
 * name in the same message are two artifacts: the model is told each is in
 * an artifact, so it has to be able to read each. An id taken by anything
 * else gets -2, -3, … too.
 *
 * One file failing (its bytes gone, not text after all) is logged and passed
 * over: the model then gets the cut text as before.
 */
export async function seedLongAttachments(
  store: Store,
  input: { chatId: string; userMessageId: string; parts: Part[]; load: (attachmentId: string) => Promise<Buffer>; now: () => number; generateId: () => string }
): Promise<SeededFile[]> {
  const made: SeededFile[] = [];
  const seen = new Set<string>();
  for (const part of input.parts) {
    if (part.type !== 'file' || seen.has(part.attachmentId)) continue;
    seen.add(part.attachmentId);
    try {
      const one = await seedOne(store, input, part.attachmentId);
      if (one) made.push(one);
    } catch (err) {
      console.error(`[TurnRunner] couldn't copy attachment ${part.attachmentId} into an artifact; the model gets its cut text:`, err);
    }
  }
  return made;
}

async function seedOne(
  store: Store,
  input: { chatId: string; userMessageId: string; load: (attachmentId: string) => Promise<Buffer>; now: () => number; generateId: () => string },
  attachmentId: string
): Promise<SeededFile | null> {
  const row = chatAttachment(store, attachmentId, input.chatId);
  if (!row || classifyForExtraction(row.mime, row.filename) !== 'plain-text' || !wasCut(row.extractedText)) return null;
  const artifacts = store.artifacts.listByChat(input.chatId);
  const already = artifacts.some((a) => store.artifacts.versionInfos(a.id).some((v) => v.madeBy === 'user' && v.sourceAttachmentId === attachmentId && v.messageId === input.userMessageId));
  if (already) return null;

  const text = decodeTextFile(await input.load(attachmentId));
  if (text === null || text.length <= MAX_EXTRACTED_TEXT_CHARS || Buffer.byteLength(text, 'utf8') > MAX_ARTIFACT_BYTES) return null;

  const onBranch = branchOf(store, input.userMessageId);
  const name = row.filename.toLowerCase();
  /** Whether a version on the branch (`inMessage`: one on that message) was copied from a file of this name. */
  const fromThisName = (artifact: Artifact, inMessage?: string): boolean =>
    store.artifacts.versionInfos(artifact.id).some(
      (v) =>
        v.madeBy === 'user' && v.sourceAttachmentId !== null && v.messageId !== null && onBranch(v.messageId) &&
        (inMessage === undefined || v.messageId === inMessage) && store.attachments.get(v.sourceAttachmentId)?.filename.toLowerCase() === name
    );
  const add = (artifact: Artifact, parentVersionId: string | null): SeededFile => {
    const { content: _content, ...version } = store.artifacts.addVersion({
      id: input.generateId(), artifactId: artifact.id, title: titleForFile(row.filename), content: text, kind: 'code', language: languageForFile(row.filename),
      madeBy: 'user', messageId: input.userMessageId, parentVersionId, createdAt: input.now(), sourceAttachmentId: attachmentId,
    });
    return { artifact, version };
  };

  const base = slugForFile(row.filename).slice(0, SLUG_ROOM).replace(/-+$/, '') || 'artifact';
  for (let n = 1; ; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    // The other machine may have made the same id (sync can't refuse it): the one on this branch counts.
    const here = artifacts.flatMap((artifact) => {
      const current = currentVersion(store.artifacts.versionInfos(artifact.id), onBranch);
      return artifact.slug === slug && current ? [{ artifact, current }] : [];
    })[0];
    if (!here) {
      // Made on another branch (an edited prompt carrying the same file): this branch's first version of it.
      const elsewhere = artifacts.find((a) => a.slug === slug);
      return add(elsewhere ?? store.artifacts.create({ id: input.generateId(), chatId: input.chatId, slug, kind: 'code', language: languageForFile(row.filename), createdAt: input.now() }), null);
    }
    if (!fromThisName(here.artifact)) continue;
    // The same file attached again: nothing new to keep.
    if (store.artifacts.getVersion(here.current.id)?.content === text) return null;
    // Another file of this name in this same message: its own artifact.
    if (fromThisName(here.artifact, input.userMessageId)) continue;
    return add(here.artifact, here.current.id);
  }
}
