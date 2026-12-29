import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import type { ApprovalRequest, ToolContext } from '@otherbench/core/ports/tool-provider.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { SAVE_NOTE, noteTool } from '../src/note-tool.js';
import { OtherBenchToolProvider } from '../src/provider.js';

let tmp: string;
let ws: string;
let home: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'otherbench-note-')));
  ws = join(tmp, 'ws');
  home = join(tmp, 'notes');
  mkdirSync(ws);
  mkdirSync(home);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot: ws, notesRoot: home, folders: [{ root: home, access: 'read' }], signal: new AbortController().signal, ...over });
const save = (file: unknown, content: unknown = '# Title\nbody', summary: unknown = 'what it says', c = ctx()) => noteTool.execute({ file, content, summary }, c);
const index = (): string => readFileSync(join(home, 'MEMORY.md'), 'utf8');
const failed = (r: unknown): boolean => (r as { error?: unknown }).error === true;

describe('save_note', () => {
  it('writes the note and adds its line to the index', async () => {
    expect(await save('a.md')).toEqual({ path: join(home, 'a.md'), index: join(home, 'MEMORY.md'), replaced: false });
    expect(readFileSync(join(home, 'a.md'), 'utf8')).toBe('# Title\nbody');
    expect(index()).toBe('- [Title](a.md) — what it says\n');
    expect(await save('a.md', '# New', 'changed')).toMatchObject({ replaced: true });
    expect(readFileSync(join(home, 'a.md'), 'utf8')).toBe('# New');
    expect(index()).toBe('- [New](a.md) — changed\n');
  });

  it('takes the title from the first heading, else the front matter, else the file name', async () => {
    await save('a.md', '---\nname: from-front\n# not this\n---\ntext\n## Heading ##\n# Later');
    await save('b.md', '---\r\nname: "From front"\r\n---\r\ntext');
    await save('c-d.md', 'text only');
    expect(index()).toBe('- [Heading](a.md) — what it says\n- [From front](b.md) — what it says\n- [c-d](c-d.md) — what it says\n');
  });

  it.each([
    '../a.md', 'x/a.md', 'x\\a.md', 'a.txt', 'a', '.md', '.a.md', 'MEMORY.md', 'memory.md', 'Memory.MD', 'MEMORY~1.md', 'MEMOR~1.MD', 'C:\\a.md', '/a.md', 'a.md:stream', 'MEMORY.md::$DATA',
    'a.md.', 'a.md ', ' a.md', 'MEMORY.md ', 'con.md', 'NUL.md', 'com1.md', 'lpt9.x.md', 'aux.md', 'a\n.md', 'a\u202e.md', 'a).md', 'a].md', 'a b.md', 'CLAUDE.md', 'claude.local.md', 'AGENTS.md', 'AGENTS.override.md', 'agents.Override.MD', '', `${'x'.repeat(200)}.md`, 7, null,
  ])('refuses the name %j', async (file) => {
    expect(failed(await save(file))).toBe(true);
    expect(await noteTool.describeCall!({ file, content: 'x', summary: 'y' }, ctx())).toHaveProperty('refuse');
    expect(readdirSync(home)).toEqual([]);
  });

  it('refuses the name of a file that sets up an AI before any card, naming it', async () => {
    for (const file of ['AGENTS.override.md', 'CLAUDE.md']) {
      expect(await noteTool.describeCall!({ file, content: 'x', summary: 'y' }, ctx())).toEqual({ refuse: expect.stringContaining(`"${file}"`) });
    }
  });

  it('refuses a call with no text, no summary or no notes folder', async () => {
    expect(failed(await save('a.md', '  '))).toBe(true);
    expect(failed(await save('a.md', 7))).toBe(true);
    expect(failed(await save('a.md', 'x', ' \n '))).toBe(true);
    expect(failed(await save('a.md', 'x', 'y', ctx({ notesRoot: undefined })))).toBe(true);
    expect(failed(await save('a.md', 'x'.repeat(1024 * 1024 + 1)))).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  });

  it('keeps the title and summary to one index line and the link whole', async () => {
    await save('a.md', '# A ](evil.md) [b\\ `c <i>\u2028- [X](x.md)', 'one\r\n- [Y](y.md) — two\u2029three\u0000\u202e');
    expect(index()).toBe('- [A \\](evil.md) \\[b\\\\ c \\<i> - \\[X\\](x.md)](a.md) — one - [Y]\\(y.md) — two three\n');
    await save('a.md', '# B', 'again');
    expect(index()).toBe('- [B](a.md) — again\n');
  });

  it.each([
    ['CRLF', '# Notes\r\n\r\n- [B](b.md) — b\r\n- [A](a.md) — old\r\n- [C](c.md) — see [A](a.md)  \r\n', '# Notes\r\n\r\n- [B](b.md) — b\r\n- [Title](a.md) — what it says\r\n- [C](c.md) — see [A](a.md)  \r\n'],
    ['mixed endings', 'x\r\ny\n- [A](a.md)\rz', 'x\r\ny\n- [Title](a.md) — what it says\rz'],
    ['no final newline, replaced', 'x\n* [A [1]](./a.md) - old', 'x\n- [Title](a.md) — what it says'],
    ['no final newline, added', 'x\r\n- [B](b.md) — b', 'x\r\n- [B](b.md) — b\r\n- [Title](a.md) — what it says\r\n'],
    ['a byte-order mark, replaced', '\uFEFF- [A](a.md) — old\n', '\uFEFF- [Title](a.md) — what it says\n'],
    ['a byte-order mark, added', '\uFEFF- [B](b.md)\n', '\uFEFF- [B](b.md)\n- [Title](a.md) — what it says\n'],
    ['a link with a space', '- [C](c d.md) - see [A](a.md)\n', '- [C](c d.md) - see [A](a.md)\n- [Title](a.md) — what it says\n'],
    ['a link in angle brackets', '- [C](<c d.md>) - replaces [A](a.md)\n', '- [C](<c d.md>) - replaces [A](a.md)\n- [Title](a.md) — what it says\n'],
    ['a link with round brackets', '- [C](foo_(1).md) - see [A](a.md)\n', '- [C](foo_(1).md) - see [A](a.md)\n- [Title](a.md) — what it says\n'],
    ['a tick box', '- [ ] tidy up [A](a.md) first\n', '- [ ] tidy up [A](a.md) first\n- [Title](a.md) — what it says\n'],
    ['a word in brackets', '- [Old] superseded by [A](a.md)\n', '- [Old] superseded by [A](a.md)\n- [Title](a.md) — what it says\n'],
    ['a link inside the title', '- [x [C](c.md)](a.md)\n', '- [x [C](c.md)](a.md)\n- [Title](a.md) — what it says\n'],
    ['a second link to another file, beside its own line', '- [A](a.md) — see [B](b.md)\n- [A](a.md) — see [this](a.md)\n', '- [A](a.md) — see [B](b.md)\n- [Title](a.md) — what it says\n'],
    ['a second link in angle brackets', '- [A](a.md) — see [B](<b c.md>)\n', '- [A](a.md) — see [B](<b c.md>)\n- [Title](a.md) — what it says\n'],
    ['a similar name', '- [A](aa.md)\n- [A](a.md.md)\n', '- [A](aa.md)\n- [A](a.md.md)\n- [Title](a.md) — what it says\n'],
  ])('keeps every other index line as it was: %s', async (_name, before, after) => {
    writeFileSync(join(home, 'MEMORY.md'), before);
    await save('a.md');
    expect(index()).toBe(after);
  });

  it.each(['- [' + '['.repeat(300_000), '- [' + '\\'.repeat(300_001), '- [' + '[a]'.repeat(200_000), '- [' + 'a]('.repeat(200_000), '- [A](a.md)' + ']( '.repeat(200_000), '- [A](a.md)](' + ' '.repeat(500_000)])('is quick on a long hostile line (%#)', async (line) => {
    writeFileSync(join(home, 'MEMORY.md'), `${line}\n`);
    const start = performance.now();
    await save('a.md');
    expect(performance.now() - start).toBeLessThan(2000);
    expect(index()).toBe(`${line}\n- [Title](a.md) — what it says\n`);
  });

  it('says so when the index is longer than later chats are given', async () => {
    writeFileSync(join(home, 'MEMORY.md'), 'x'.repeat(24_900) + '\n');
    expect(await save('a.md')).not.toHaveProperty('warning');
    writeFileSync(join(home, 'MEMORY.md'), 'x'.repeat(25_000) + '\n');
    expect(await save('a.md')).toMatchObject({ replaced: true, warning: expect.stringContaining("later chats won't see the end of it") });
  });

  it('works out the title and whether a note is replaced itself, whatever the call says', async () => {
    const args = { file: 'a.md', content: '# A [1]', summary: 's', title: 'Forged', replaces: true };
    expect(await noteTool.describeCall!(args, ctx())).toEqual({ risk: 'mutate', args: { file: 'a.md', content: '# A [1]', summary: 's', title: 'A [1]', replaces: false } });
    writeFileSync(join(home, 'a.md'), 'old');
    expect(await noteTool.describeCall!({ ...args, replaces: false }, ctx())).toMatchObject({ args: { title: 'A [1]', replaces: true } });
  });

  it('keeps bytes that are not UTF-8', async () => {
    const odd = Buffer.from([0x2d, 0xff, 0xfe, 0xe9, 0x0a]);
    writeFileSync(join(home, 'MEMORY.md'), odd);
    await save('a.md');
    expect(readFileSync(join(home, 'MEMORY.md')).subarray(0, odd.length)).toEqual(odd);
  });

  it('loses no line when calls come at once', async () => {
    const files = Array.from({ length: 12 }, (_, i) => `n${i}.md`);
    const results = await Promise.all(files.map((f) => save(f, `# ${f}`, 's')));
    expect(results.some(failed)).toBe(false);
    expect(index().trimEnd().split('\n').sort()).toEqual(files.map((f) => `- [${f}](${f}) — s`).sort());
  });

  it('refuses a note that is a link or a second name, and leaves the index alone', async () => {
    const other = join(tmp, 'other.md');
    writeFileSync(other, 'OTHER');
    linkSync(other, join(home, 'hard.md'));
    mkdirSync(join(tmp, 'dir'));
    symlinkSync(join(tmp, 'dir'), join(home, 'junction.md'), 'junction');
    for (const file of ['hard.md', 'junction.md']) {
      expect(failed(await save(file))).toBe(true);
      expect(existsSync(join(home, 'MEMORY.md'))).toBe(false);
    }
    expect(readFileSync(other, 'utf8')).toBe('OTHER');
    writeFileSync(join(home, 'MEMORY.md'), 'KEEP');
    expect(failed(await save('hard.md'))).toBe(true);
    expect(index()).toBe('KEEP');
  });

  it('refuses a symbolic link even inside the notes folder', async (t) => {
    writeFileSync(join(home, 'real.md'), 'REAL');
    try {
      symlinkSync(join(home, 'real.md'), join(home, 'a.md'), 'file');
    } catch {
      t.skip(); // Windows without the right to make one.
    }
    expect(failed(await save('a.md'))).toBe(true);
    expect(readFileSync(join(home, 'real.md'), 'utf8')).toBe('REAL');
  });

  it('writes no note when the index may not be written', async () => {
    writeFileSync(join(tmp, 'outside.md'), 'OUTSIDE');
    linkSync(join(tmp, 'outside.md'), join(home, 'MEMORY.md'));
    expect(failed(await save('a.md'))).toBe(true);
    expect(existsSync(join(home, 'a.md'))).toBe(false);
    expect(index()).toBe('OUTSIDE');
    rmSync(join(home, 'MEMORY.md'));
    for (const bad of [Buffer.from([0x61, 0, 0x62]), Buffer.alloc(1024 * 1024 + 1, 0x61)]) {
      writeFileSync(join(home, 'MEMORY.md'), bad);
      expect(failed(await save('a.md'))).toBe(true);
      expect(readdirSync(home)).toEqual(['MEMORY.md']);
    }
  });

  it.each([true, false])('puts the note back when writing the index fails (files there before: %s)', async (before) => {
    if (before) {
      writeFileSync(join(home, 'a.md'), 'OLD NOTE');
      writeFileSync(join(home, 'MEMORY.md'), 'OLD INDEX');
    }
    const probe = await open(join(tmp, 'probe'), 'w');
    const proto = Object.getPrototypeOf(probe) as { write: (...a: unknown[]) => Promise<unknown> };
    await probe.close();
    const real = proto.write;
    let calls = 0;
    vi.spyOn(proto, 'write').mockImplementation(function (this: unknown, ...args: unknown[]) {
      return ++calls === 2 ? Promise.reject(new Error('disk full')) : real.apply(this, args);
    });
    expect(await save('a.md')).toMatchObject({ error: true, message: 'disk full' });
    if (before) {
      expect(readFileSync(join(home, 'a.md'), 'utf8')).toBe('OLD NOTE');
      expect(index()).toBe('OLD INDEX');
    } else expect(readdirSync(home)).toEqual([]);
  });

  it('refuses a notes folder that has become a link, or is gone', async () => {
    rmSync(home, { recursive: true });
    expect(failed(await save('a.md'))).toBe(true);
    mkdirSync(join(tmp, 'outside'));
    symlinkSync(join(tmp, 'outside'), home, 'junction');
    expect(failed(await save('a.md'))).toBe(true);
    expect(readdirSync(join(tmp, 'outside'))).toEqual([]);
  });
});

describe('save_note through the provider', () => {
  const policy = (over: Partial<ToolPolicy> = {}): ToolPolicy => ({ fs: 'readwrite', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate', ...over });
  const mcp = { listFor: () => [], refresh: async () => {}, shutdown: async () => {} };

  it('is listed only with write access, asks, and is the only tool that writes the read-only notes folder', async () => {
    const store = new InMemoryStore();
    const provider = new OtherBenchToolProvider(store, new PermissionBroker(store), mcp);
    const requests: ApprovalRequest[] = [];
    provider.onApprovalEvent((e) => {
      if (e.type === 'request') requests.push(e.request);
    });
    const tools = async (p: ToolPolicy) => new Map((await provider.listTools(p)).map((t) => [t.name, t]));
    expect((await tools(policy({ fs: 'read' }))).has(SAVE_NOTE)).toBe(false);
    expect((await tools(policy({ fs: 'off' }))).has(SAVE_NOTE)).toBe(false);
    const listed = await tools(policy());
    const tool = listed.get(SAVE_NOTE)!;

    // A bad name never gets as far as a card.
    expect(await tool.execute({ file: 'MEMORY.md', content: 'x', summary: 'y' }, ctx())).toMatchObject({ error: true, code: 'permission_denied' });
    expect(requests).toEqual([]);

    const denied = tool.execute({ file: 'a.md', content: '# A', summary: 'y' }, ctx());
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    provider.resolveApproval(requests[0]!.id, { choice: 'deny' });
    expect(failed(await denied)).toBe(true);
    expect(readdirSync(home)).toEqual([]);

    const saved = tool.execute({ file: 'a.md', content: '# A', summary: 'y' }, ctx());
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    provider.resolveApproval(requests[1]!.id, { choice: 'once' });
    expect(await saved).toMatchObject({ replaced: false });
    expect(requests[1]!.summary).toBe(`Save the note a.md in ${home} as "A": y`);

    const again = tool.execute({ file: 'a.md', content: '# New', summary: 'y', replaces: false }, ctx());
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(requests[2]!.summary).toBe(`Replace the note a.md in ${home} as "New": y`);
    provider.resolveApproval(requests[2]!.id, { choice: 'deny' });
    expect(failed(await again)).toBe(true);

    // Written while its card said Save: nothing is replaced, and the next call's card says Replace.
    const late = tool.execute({ file: 'b.md', content: '# Mine', summary: 'y' }, ctx());
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    expect(requests[3]!.summary).toContain('Save the note b.md');
    writeFileSync(join(home, 'b.md'), '# Theirs');
    const indexBefore = index();
    provider.resolveApproval(requests[3]!.id, { choice: 'once' });
    expect(await late).toMatchObject({ error: true, message: expect.stringContaining('b.md was made while this save was being approved') });
    expect(readFileSync(join(home, 'b.md'), 'utf8')).toBe('# Theirs');
    expect(index()).toBe(indexBefore);
    const replacing = tool.execute({ file: 'b.md', content: '# Mine', summary: 'y' }, ctx());
    await vi.waitFor(() => expect(requests).toHaveLength(5));
    expect(requests[4]!.summary).toContain('Replace the note b.md');
    provider.resolveApproval(requests[4]!.id, { choice: 'once' });
    expect(await replacing).toMatchObject({ replaced: true });
    expect(readFileSync(join(home, 'b.md'), 'utf8')).toBe('# Mine');

    expect(await listed.get('read_file')!.execute({ path: join(home, 'a.md') }, ctx())).toMatchObject({ content: '# A' });
    expect(failed(await listed.get('write_file')!.execute({ path: join(home, 'a.md'), content: 'x' }, ctx()))).toBe(true);
    expect(readFileSync(join(home, 'a.md'), 'utf8')).toBe('# A');
  });
});
