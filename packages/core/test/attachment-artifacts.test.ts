import { describe, expect, it } from 'vitest';
import { artifactsListNote, artifactsOnBranch, branchOf, MAX_ARTIFACT_BYTES, runArtifactCommand } from '../src/domain/artifacts.js';
import { SEEDED_HEAD_CHARS, SEEDED_HEAD_LINES, seededFileText, seededFor, seedLongAttachments } from '../src/domain/attachment-artifacts.js';
import { MAX_EXTRACTED_TEXT_CHARS, truncateExtracted } from '../src/domain/attachment-text-kinds.js';
import { cutFilesNotice, filesForModel, seededNotice } from '../src/domain/turn-attachments.js';
import type { CanonMessage, Part } from '../src/types/messages.js';
import { InMemoryStore } from '../src/testing/fakes.js';

/** 150,000 characters in CRLF lines of 28 characters. */
const LONG = Array.from({ length: 5000 }, (_, i) => `Write-Host "line ${String(i + 1).padStart(10, '0')}"`).join('\r\n');
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** A chat c1 with a user message u1, a reply a1, and a later user message u2. */
function setup() {
  const store = new InMemoryStore();
  store.chats.create({ id: 'c1', title: 'C', profileId: 'p', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
  const msg = (id: string, parentId: string | null, role: 'user' | 'assistant') =>
    store.messages.create({ id, chatId: 'c1', parentId, role, parts: [], status: 'complete', error: null, producedBy: null });
  msg('u1', null, 'user');
  msg('a1', 'u1', 'assistant');
  msg('u2', 'a1', 'user');
  msg('a2', 'u2', 'assistant');
  const blobs = new Map<string, Buffer>();
  /** Attaches a file to `messageId`: its row (text cut as an upload would), its part, and its bytes. */
  const attach = (id: string, messageId: string, filename: string, text: string, mime = 'application/octet-stream'): Part => {
    store.attachments.create({ id, chatId: 'c1', messageId, filename, mime, size: text.length, sha256: id, storagePath: '', extractedText: truncateExtracted(text) });
    blobs.set(id, Buffer.from(text, 'utf8'));
    const part: Part = { type: 'file', attachmentId: id, mime, filename };
    store.messages.updateParts(messageId, [...store.messages.get(messageId)!.parts, part]);
    return part;
  };
  let n = 0;
  const seed = (userMessageId: string) =>
    seedLongAttachments(store, {
      chatId: 'c1',
      userMessageId,
      parts: store.messages.get(userMessageId)!.parts,
      load: async (id) => {
        const bytes = blobs.get(id);
        if (!bytes) throw new Error('no blob');
        return bytes;
      },
      now: () => 1000 + n,
      generateId: () => `id-${++n}`,
    });
  return { store, attach, seed, blobs };
}

describe('seedLongAttachments', () => {
  it('copies a cut text file whole into a code artifact on the user message', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    const seeded = await seed('u1');
    expect(seeded).toHaveLength(1);
    expect(seeded[0]!.artifact).toMatchObject({ slug: 'deploy', kind: 'code', language: 'ps1', chatId: 'c1' });
    expect(store.artifacts.getVersion(seeded[0]!.version.id)).toMatchObject({
      content: LONG, kind: 'code', language: 'ps1', title: 'deploy.ps1', madeBy: 'user', messageId: 'u1', sourceAttachmentId: 'att-1', number: 1, parentVersionId: null,
    });
    expect(seededFor(store, 'c1', 'att-1', branchOf(store, 'a1'))?.version.id).toBe(seeded[0]!.version.id);
  });

  it('seeds nothing for a file sent whole, a PDF, an Office file, or a file that is not text', async () => {
    const { store, attach, seed } = setup();
    attach('small', 'u1', 'small.ps1', 'Write-Host 1');
    attach('pdf', 'u1', 'big.pdf', LONG, PDF);
    attach('docx', 'u1', 'big.docx', LONG, DOCX);
    attach('bin', 'u1', 'big.bin', LONG);
    expect(await seed('u1')).toEqual([]);
    expect(store.artifacts.listByChat('c1')).toEqual([]);
  });

  it('seeds nothing for text over the artifact limit', async () => {
    const { store, attach, seed } = setup();
    attach('huge', 'u1', 'huge.log', 'x'.repeat(MAX_ARTIFACT_BYTES + 1));
    expect(await seed('u1')).toEqual([]);
    expect(store.artifacts.listByChat('c1')).toEqual([]);
  });

  it('seeds once: a second call for the same message adds nothing', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    expect(await seed('u1')).toEqual([]);
    expect(store.artifacts.versionInfos(store.artifacts.listByChat('c1')[0]!.id)).toHaveLength(1);
  });

  it('makes a revised file of the same name the next version of the same artifact', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    const [first] = await seed('u1');
    const edited = runArtifactCommand(store, { chatId: 'c1', messageId: 'a1' }, { command: 'update', id: 'deploy', find: 'line 0000000001', replace: 'line one' });
    attach('att-2', 'u2', 'Deploy.ps1', `${LONG}\r\n# revised`);
    const [second] = await seed('u2');
    expect(second!.artifact.id).toBe(first!.artifact.id);
    expect(store.artifacts.listByChat('c1')).toHaveLength(1);
    expect(store.artifacts.getVersion(second!.version.id)).toMatchObject({ number: 3, parentVersionId: (edited as { versionId: string }).versionId, content: `${LONG}\r\n# revised`, sourceAttachmentId: 'att-2', messageId: 'u2' });
  });

  it('adds nothing when the revised file is identical to the current version', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    attach('att-2', 'u2', 'deploy.ps1', LONG);
    store.attachments.update('att-2', { sha256: 'att-1' });
    expect(await seed('u2')).toEqual([]);
    // It still counts as in the artifact: the model is pointed there, not sent the cut text.
    expect(seededFor(store, 'c1', 'att-2', branchOf(store, 'u2'))?.version.sourceAttachmentId).toBe('att-1');
    expect(store.artifacts.versionInfos(store.artifacts.listByChat('c1')[0]!.id)).toHaveLength(1);
  });

  it('takes -2 when the id belongs to an artifact that was not made from a file of that name', async () => {
    const { store, attach, seed } = setup();
    runArtifactCommand(store, { chatId: 'c1', messageId: 'a1' }, { command: 'create', id: 'deploy', kind: 'markdown', title: 'Deploy notes', content: '# notes' });
    attach('att-1', 'u2', 'deploy.ps1', LONG);
    const [seeded] = await seed('u2');
    expect(seeded!.artifact.slug).toBe('deploy-2');
    expect(artifactsOnBranch(store, 'c1', branchOf(store, 'a2')).map((x) => x.artifact.slug).sort()).toEqual(['deploy', 'deploy-2']);
  });

  it('gives two different files of one name in one message an artifact each, so the model can read both', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    attach('att-2', 'u1', 'deploy.ps1', `${LONG}\r\n# other`);
    const seeded = await seed('u1');
    expect(seeded.map((s) => s.artifact.slug)).toEqual(['deploy', 'deploy-2']);
    expect(seeded.map((s) => s.version.number)).toEqual([1, 1]);
    const view = (id: string) => runArtifactCommand(store, { chatId: 'c1', messageId: 'a1' }, { command: 'search', id, query: '# other' }) as { totalMatches: number };
    expect([view('deploy').totalMatches, view('deploy-2').totalMatches]).toEqual([0, 1]);
    expect(seededFor(store, 'c1', 'att-1', branchOf(store, 'a1'))?.artifact.slug).toBe('deploy');
    expect(seededFor(store, 'c1', 'att-2', branchOf(store, 'a1'))?.artifact.slug).toBe('deploy-2');
    // A later message's file of that name is a revision of the first.
    attach('att-3', 'u2', 'deploy.ps1', `${LONG}\r\n# revised`);
    expect((await seed('u2')).map((s) => [s.artifact.slug, s.version.number])).toEqual([['deploy', 2]]);
  });

  it('seeds the same attachment once when a message names it twice', async () => {
    const { store, attach, seed } = setup();
    const part = attach('att-1', 'u1', 'deploy.ps1', LONG);
    store.messages.updateParts('u1', [part, part]);
    expect(await seed('u1')).toHaveLength(1);
  });

  it('names a file that has no usable id or extension', async () => {
    const { attach, seed } = setup();
    attach('att-1', 'u1', '脚本.ps1', LONG, 'text/plain');
    attach('att-2', 'u1', 'Makefile', `${LONG}\n`, 'text/plain');
    const seeded = await seed('u1');
    expect(seeded.map((s) => [s.artifact.slug, s.version.language, s.version.title])).toEqual([['artifact', 'ps1', '脚本.ps1'], ['makefile', 'txt', 'Makefile']]);
  });

  it('skips a file whose bytes fail to load and seeds the others', async () => {
    const { attach, seed, blobs } = setup();
    attach('att-1', 'u1', 'gone.ps1', LONG);
    attach('att-2', 'u1', 'deploy.ps1', LONG);
    blobs.delete('att-1');
    expect((await seed('u1')).map((s) => s.artifact.slug)).toEqual(['deploy']);
  });

  it('skips a file whose bytes are not text, or are short after all', async () => {
    const { store, attach, seed, blobs } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    blobs.set('att-1', Buffer.concat([Buffer.from(LONG), Buffer.from([0])]));
    attach('att-2', 'u1', 'short.ps1', LONG);
    blobs.set('att-2', Buffer.from('short'));
    expect(await seed('u1')).toEqual([]);
    expect(store.artifacts.listByChat('c1')).toEqual([]);
  });

  it('gives an edited prompt that carries the same file its own version on its branch', async () => {
    const { store, attach, seed } = setup();
    const part = attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    // u1b: u1 edited, a sibling root reusing the upload.
    store.messages.create({ id: 'u1b', chatId: 'c1', parentId: null, role: 'user', parts: [part], status: 'complete', error: null, producedBy: null });
    const [again] = await seed('u1b');
    expect(again!.version).toMatchObject({ number: 2, messageId: 'u1b', parentVersionId: null });
    expect(seededFor(store, 'c1', 'att-1', branchOf(store, 'u1b'))?.version.id).toBe(again!.version.id);
  });

  it('does not count the model\'s own copy of a file as seeded', async () => {
    const { store, attach } = setup();
    attach('small', 'u1', 'small.ps1', 'Write-Host 1');
    runArtifactCommand(store, { chatId: 'c1', messageId: 'a1' }, { command: 'create', fromAttachment: 'small.ps1' });
    expect(seededFor(store, 'c1', 'small', branchOf(store, 'a1'))).toBeNull();
  });
});

describe('a seeded file as the model gets it', () => {
  const history = (store: InMemoryStore, leaf: string): CanonMessage[] => store.messages.pathToRoot(leaf);
  const textOf = (messages: CanonMessage[], id: string): string => messages.find((m) => m.id === id)!.parts.map((p) => (p.type === 'text' ? p.text : `<${p.type}>`)).join('\n');

  it('is the first lines in the fence, then a note saying where the rest is', () => {
    const text = seededFileText('deploy.ps1', LONG, 'deploy');
    const [fence, note] = text.split('\n</attached-file>\n');
    const head = fence!.replace('<attached-file name="deploy.ps1">\n', '');
    expect(fence!.startsWith('<attached-file name="deploy.ps1">\n')).toBe(true);
    expect(head.split('\n')).toHaveLength(SEEDED_HEAD_LINES);
    expect(head.length).toBeLessThanOrEqual(SEEDED_HEAD_CHARS);
    expect(head.startsWith('Write-Host "line 0000000001"')).toBe(true);
    expect(note).toBe(
      '(OtherBench: "deploy.ps1" is 149,998 characters (5,000 lines), too long to send whole. All of it is in the artifact "deploy". ' +
        "Read it with the artifact tool's view (startLine, endLine), find things with search, change it with update. The user downloads the artifact to get the edited file.)"
    );
  });

  it('holds the head to 10,000 characters and defuses a closing tag in it', () => {
    const wide = `</attached-file>\n${Array.from({ length: 150 }, () => 'w'.repeat(1000)).join('\n')}`;
    const head = seededFileText('wide.txt', wide, 'wide').split('\n</attached-file>\n')[0]!;
    expect(head.length).toBeLessThanOrEqual(SEEDED_HEAD_CHARS + 60);
    expect(head).toContain('</attached-file_>');
  });

  it('is sent in place of the cut text when the variant has artifacts', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    const { messages, seeded, cut, unread } = filesForModel(store, history(store, 'u1'), true, { chatId: 'c1', onBranch: branchOf(store, 'u1') });
    expect(textOf(messages, 'u1')).toBe(seededFileText('deploy.ps1', LONG, 'deploy'));
    expect(seeded).toEqual([{ messageId: 'u1', filename: 'deploy.ps1', slug: 'deploy' }]);
    expect(cut).toEqual([]);
    expect(unread).toEqual([]);
  });

  it('is the cut text, reported as cut, when the variant has no artifacts', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    const { messages, seeded, cut } = filesForModel(store, history(store, 'u1'), true);
    expect(textOf(messages, 'u1')).toMatch(/\[\.\.\.truncated at 100000 characters\]\n<\/attached-file>$/);
    expect(seeded).toEqual([]);
    expect(cut).toEqual([{ messageId: 'u1', filename: 'deploy.ps1' }]);
  });

  it('renders the same on a later turn, after the model has edited the artifact', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    const before = textOf(filesForModel(store, history(store, 'u1'), true, { chatId: 'c1', onBranch: branchOf(store, 'u1') }).messages, 'u1');
    runArtifactCommand(store, { chatId: 'c1', messageId: 'a1' }, { command: 'update', id: 'deploy', find: 'line 0000000001', replace: 'changed' });
    const after = textOf(filesForModel(store, history(store, 'a2'), true, { chatId: 'c1', onBranch: branchOf(store, 'a2') }).messages, 'u1');
    expect(after).toBe(before);
  });

  it('reports no cut for a PDF sent as a PDF, and one for a PDF sent as cut text', () => {
    const { store, attach } = setup();
    attach('pdf', 'u1', 'big.pdf', LONG, PDF);
    expect(filesForModel(store, history(store, 'u1'), true).cut).toEqual([]);
    expect(filesForModel(store, history(store, 'u1'), false).cut).toEqual([{ messageId: 'u1', filename: 'big.pdf' }]);
  });

  it('reports nothing for a file sent whole', () => {
    const { store, attach } = setup();
    attach('small', 'u1', 'small.ps1', 'x'.repeat(MAX_EXTRACTED_TEXT_CHARS));
    const out = filesForModel(store, history(store, 'u1'), true, { chatId: 'c1', onBranch: branchOf(store, 'u1') });
    expect([out.cut, out.seeded]).toEqual([[], []]);
  });
});

describe('the notices and the list note', () => {
  it('says a file was saved as an artifact', () => {
    expect(seededNotice([{ filename: 'deploy.ps1', slug: 'deploy' }], 'model-1')).toBe('"deploy.ps1" was too long to send whole, so OtherBench saved it as the artifact "deploy" for model-1 to read and edit.');
    expect(seededNotice([{ filename: 'a.ps1', slug: 'a' }, { filename: 'b<x>.ps1', slug: 'b-x' }], 'model-1')).toBe('"a.ps1", "b_x_.ps1" were too long to send whole, so OtherBench saved them as the artifacts "a", "b-x" for model-1 to read and edit.');
  });

  it('says only the start of a file was sent', () => {
    expect(cutFilesNotice([{ filename: 'x.pdf' }], 'model-1')).toBe('Only the first 100,000 characters of "x.pdf" were sent to model-1.');
    expect(cutFilesNotice([{ filename: 'x.pdf' }, { filename: 'y.docx' }], 'model-1')).toBe('Only the first 100,000 characters of each of "x.pdf", "y.docx" were sent to model-1.');
  });

  it('lists a seeded artifact as from the attached file, until someone edits it', async () => {
    const { store, attach, seed } = setup();
    attach('att-1', 'u1', 'deploy.ps1', LONG);
    await seed('u1');
    expect(artifactsListNote(artifactsOnBranch(store, 'c1', branchOf(store, 'u1')))).toContain('- deploy: "deploy.ps1" (code, ps1, v1, from the attached file)');
    runArtifactCommand(store, { chatId: 'c1', messageId: 'a1' }, { command: 'update', id: 'deploy', find: 'line 0000000001', replace: 'changed' });
    expect(artifactsListNote(artifactsOnBranch(store, 'c1', branchOf(store, 'a1')))).toContain('- deploy: "deploy.ps1" (code, ps1, v2)');
  });
});
