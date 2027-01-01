import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  constants as fsConstants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import {
  readFileTool,
  listDirTool,
  searchFilesTool,
  writeFileTool,
  editFileTool,
  fsTools,
  HardLinkError,
  ToctouGuardError,
  AlreadyExistsError,
  __testing,
} from '../src/fs-tools.js';

let base: string;
let ws: string;
let outside: string;

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    chatId: 'chat-1',
    messageId: 'msg-1',
    profileId: 'profile-1',
    workspaceRoot: ws,
    signal: new AbortController().signal,
    ...overrides,
  };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'otherbench-fs-tools-'));
  ws = join(base, 'ws');
  outside = join(base, 'outside');
  mkdirSync(ws);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE-SECRET');
});

afterEach(() => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

describe('fsTools export', () => {
  it('lists all five tools with source fs', () => {
    expect(fsTools.map((t) => t.name).sort()).toEqual(
      ['edit_file', 'list_dir', 'read_file', 'search_files', 'write_file'].sort()
    );
    for (const tool of fsTools) expect(tool.source).toBe('fs');
  });
});

describe('read_file', () => {
  it('reads the full content of a small file', async () => {
    writeFileSync(join(ws, 'a.txt'), 'line1\nline2\nline3');
    const result = (await readFileTool.execute({ path: 'a.txt' }, ctx())) as Record<string, unknown>;
    expect(result.content).toBe('line1\nline2\nline3');
    expect(result.truncated).toBe(false);
  });

  it('restricts output to a 1-indexed inclusive line range', async () => {
    writeFileSync(join(ws, 'a.txt'), 'line1\nline2\nline3\nline4');
    const result = (await readFileTool.execute({ path: 'a.txt', startLine: 2, endLine: 3 }, ctx())) as Record<string, unknown>;
    expect(result.content).toBe('line2\nline3');
    expect(result.startLine).toBe(2);
    expect(result.endLine).toBe(3);
  });

  it('clamps an out-of-range line request instead of erroring', async () => {
    writeFileSync(join(ws, 'a.txt'), 'line1\nline2');
    const result = (await readFileTool.execute({ path: 'a.txt', startLine: 1, endLine: 999 }, ctx())) as Record<string, unknown>;
    expect(result.content).toBe('line1\nline2');
    expect(result.endLine).toBe(2);
  });

  it('refuses a binary file with a structured error instead of decoding it to mojibake', async () => {
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6f, 0xff, 0xfe]));
    const result = (await readFileTool.execute({ path: 'bin.dat' }, ctx())) as Record<string, unknown>;
    expect(result.error).toBe(true);
    expect(result.code).toBe('binary_file');
  });

  it('truncates a file over the 1MB cap and reports it, without throwing', async () => {
    writeFileSync(join(ws, 'big.txt'), 'a'.repeat(1024 * 1024 + 500));
    const result = (await readFileTool.execute({ path: 'big.txt' }, ctx())) as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect(result.truncated).toBe(true);
    expect((result.content as string).length).toBeLessThanOrEqual(1024 * 1024);
    expect(typeof result.note).toBe('string');
  });

  it('returns at most 2,000 lines when no end line is asked for, and says where to read on', async () => {
    writeFileSync(join(ws, 'long.txt'), Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = (await readFileTool.execute({ path: 'long.txt' }, ctx())) as Record<string, unknown>;
    expect((result.content as string).split('\n')).toHaveLength(2000);
    expect(result).toMatchObject({ startLine: 1, endLine: 2000, linesInSample: 5000, truncated: true });
    expect(result.note).toContain('startLine 2001');
  });

  it('reads a later range of a long file whole', async () => {
    writeFileSync(join(ws, 'long.txt'), Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n'));
    const result = (await readFileTool.execute({ path: 'long.txt', startLine: 2001, endLine: 2100 }, ctx())) as Record<string, unknown>;
    expect((result.content as string).split('\n')).toHaveLength(100);
    expect(result).toMatchObject({ startLine: 2001, endLine: 2100, truncated: false });
  });

  it('cuts what it returns at 100,000 characters, at a line end where it can', async () => {
    writeFileSync(join(ws, 'wide.txt'), Array.from({ length: 1500 }, () => 'x'.repeat(99)).join('\n'));
    const result = (await readFileTool.execute({ path: 'wide.txt', startLine: 1, endLine: 1500 }, ctx())) as Record<string, unknown>;
    expect((result.content as string).length).toBeLessThanOrEqual(100_000);
    expect(result).toMatchObject({ endLine: 1000, truncated: true });
    expect(result.note).toContain('startLine 1001');

    writeFileSync(join(ws, 'one-line.min.js'), 'y'.repeat(150_000));
    const minified = (await readFileTool.execute({ path: 'one-line.min.js' }, ctx())) as Record<string, unknown>;
    expect((minified.content as string).length).toBe(100_000);
    expect(minified).toMatchObject({ endLine: 1, truncated: true });
  });

  it('returns a not_found tool error for a missing file rather than throwing', async () => {
    const result = (await readFileTool.execute({ path: 'nope.txt' }, ctx())) as Record<string, unknown>;
    expect(result.error).toBe(true);
    expect(result.code).toBe('not_found');
  });

  it('returns is_a_directory rather than throwing when given a directory', async () => {
    mkdirSync(join(ws, 'adir'));
    const result = (await readFileTool.execute({ path: 'adir' }, ctx())) as Record<string, unknown>;
    expect(result.error).toBe(true);
    expect(result.code).toBe('is_a_directory');
  });

  it('surfaces a path-escape attempt as a structured tool error, not an exception', async () => {
    const promise = readFileTool.execute({ path: '../outside/secret.txt' }, ctx());
    await expect(promise).resolves.toMatchObject({ error: true, code: 'path_escape' });
  });
});

describe('list_dir', () => {
  it('lists at most 1,000 entries and says how many there are', async () => {
    for (let i = 0; i < 1200; i++) writeFileSync(join(ws, `f${String(i).padStart(4, '0')}.txt`), '');
    const result = (await listDirTool.execute({}, ctx())) as { entries: unknown[]; truncated?: boolean; total?: number; note?: string };
    expect(result.entries).toHaveLength(1000);
    expect(result).toMatchObject({ truncated: true, total: 1200 });
    expect(result.note).toContain('search_files');
  });

  it('lists immediate entries sorted by name, with type', async () => {
    mkdirSync(join(ws, 'sub'));
    writeFileSync(join(ws, 'b.txt'), 'x');
    writeFileSync(join(ws, 'a.txt'), 'x');
    const result = (await listDirTool.execute({}, ctx())) as Record<string, unknown>;
    expect(result.entries).toEqual([
      { name: 'a.txt', type: 'file' },
      { name: 'b.txt', type: 'file' },
      { name: 'sub', type: 'dir' },
    ]);
  });

  it('surfaces a path-escape attempt as a structured tool error, not an exception', async () => {
    const promise = listDirTool.execute({ path: '../outside' }, ctx());
    await expect(promise).resolves.toMatchObject({ error: true, code: 'path_escape' });
  });
});

describe('search_files', () => {
  it('returns at most 1,000 matches whatever maxResults asks for', async () => {
    for (let i = 0; i < 1200; i++) writeFileSync(join(ws, `f${i}.txt`), '');
    const result = (await searchFilesTool.execute({ glob: '*.txt', maxResults: 5000 }, ctx())) as { matches: unknown[]; truncated: boolean };
    expect(result.matches).toHaveLength(1000);
    expect(result.truncated).toBe(true);
  });

  it('matches filenames by glob', async () => {
    mkdirSync(join(ws, 'src'));
    writeFileSync(join(ws, 'src', 'a.ts'), 'export const a = 1;');
    writeFileSync(join(ws, 'src', 'b.md'), '# not typescript');
    const result = (await searchFilesTool.execute({ glob: 'src/**/*.ts' }, ctx())) as Record<string, unknown>;
    const matches = result.matches as { path: string }[];
    expect(matches.map((m) => m.path)).toEqual(['src/a.ts']);
  });

  it('greps file content by plain substring, reporting line numbers', async () => {
    writeFileSync(join(ws, 'a.txt'), 'first\nfindme here\nlast');
    const result = (await searchFilesTool.execute({ query: 'findme' }, ctx())) as Record<string, unknown>;
    const matches = result.matches as { path: string; line?: number }[];
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ path: 'a.txt', line: 2 });
  });

  it('combines glob and query', async () => {
    writeFileSync(join(ws, 'a.ts'), 'findme');
    writeFileSync(join(ws, 'a.md'), 'findme');
    const result = (await searchFilesTool.execute({ glob: '*.ts', query: 'findme' }, ctx())) as Record<string, unknown>;
    const matches = result.matches as { path: string }[];
    expect(matches.map((m) => m.path)).toEqual(['a.ts']);
  });

  it('silently skips binary files during a content search instead of erroring', async () => {
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x66, 0x69, 0x6e, 0x64, 0x6d, 0x65]));
    writeFileSync(join(ws, 'text.txt'), 'findme');
    const result = (await searchFilesTool.execute({ query: 'findme' }, ctx())) as Record<string, unknown>;
    const matches = result.matches as { path: string }[];
    expect(matches.map((m) => m.path)).toEqual(['text.txt']);
  });

  it('excludes node_modules from the walk', async () => {
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'findme');
    writeFileSync(join(ws, 'app.js'), 'findme');
    const result = (await searchFilesTool.execute({ query: 'findme' }, ctx())) as Record<string, unknown>;
    const matches = result.matches as { path: string }[];
    expect(matches.map((m) => m.path)).toEqual(['app.js']);
  });

  it('requires at least one of glob or query', async () => {
    const result = (await searchFilesTool.execute({}, ctx())) as Record<string, unknown>;
    expect(result.error).toBe(true);
    expect(result.code).toBe('bad_args');
  });

  it('surfaces a path-escape attempt as a structured tool error, not an exception', async () => {
    const promise = searchFilesTool.execute({ path: '../outside', glob: '*' }, ctx());
    await expect(promise).resolves.toMatchObject({ error: true, code: 'path_escape' });
  });
});

describe('write_file', () => {
  it('creates a new file, including new nested parent directories', async () => {
    const result = (await writeFileTool.execute({ path: 'a/b/c/new.txt', content: 'hello' }, ctx())) as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect(result.bytesWritten).toBe(5);
  });

  it('overwrites an existing file', async () => {
    writeFileSync(join(ws, 'a.txt'), 'old content');
    await writeFileTool.execute({ path: 'a.txt', content: 'new' }, ctx());
    const after = (await readFileTool.execute({ path: 'a.txt' }, ctx())) as Record<string, unknown>;
    expect(after.content).toBe('new');
  });

  it('surfaces a path-escape attempt as a structured tool error, not an exception, and writes nothing outside', async () => {
    const promise = writeFileTool.execute({ path: '../outside/pwned.txt', content: 'evil' }, ctx());
    await expect(promise).resolves.toMatchObject({ error: true, code: 'path_escape' });
    const outsideListing = (await listDirTool.execute({}, ctx({ workspaceRoot: outside }))) as Record<string, unknown>;
    const names = (outsideListing.entries as { name: string }[]).map((e) => e.name);
    expect(names).not.toContain('pwned.txt');
  });
});

describe('edit_file', () => {
  it('replaces a unique match', async () => {
    writeFileSync(join(ws, 'a.txt'), 'hello world');
    const result = (await editFileTool.execute({ path: 'a.txt', oldString: 'world', newString: 'there' }, ctx())) as Record<
      string,
      unknown
    >;
    expect(result.replaced).toBe(true);
    const after = (await readFileTool.execute({ path: 'a.txt' }, ctx())) as Record<string, unknown>;
    expect(after.content).toBe('hello there');
  });

  it('fails on zero occurrences and leaves the file unchanged', async () => {
    writeFileSync(join(ws, 'a.txt'), 'hello world');
    const result = (await editFileTool.execute({ path: 'a.txt', oldString: 'nope', newString: 'x' }, ctx())) as Record<
      string,
      unknown
    >;
    expect(result.error).toBe(true);
    const after = (await readFileTool.execute({ path: 'a.txt' }, ctx())) as Record<string, unknown>;
    expect(after.content).toBe('hello world');
  });

  it('fails on a non-unique match and leaves the file unchanged', async () => {
    writeFileSync(join(ws, 'a.txt'), 'foo bar foo');
    const result = (await editFileTool.execute({ path: 'a.txt', oldString: 'foo', newString: 'baz' }, ctx())) as Record<
      string,
      unknown
    >;
    expect(result.error).toBe(true);
    expect(result.code).toBe('not_unique');
    const after = (await readFileTool.execute({ path: 'a.txt' }, ctx())) as Record<string, unknown>;
    expect(after.content).toBe('foo bar foo');
  });

  it('refuses to edit a binary file', async () => {
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02]));
    const result = (await editFileTool.execute({ path: 'bin.dat', oldString: 'a', newString: 'b' }, ctx())) as Record<
      string,
      unknown
    >;
    expect(result.error).toBe(true);
    expect(result.code).toBe('binary_file');
  });

  it('surfaces a path-escape attempt as a structured tool error, not an exception', async () => {
    const promise = editFileTool.execute({ path: '../outside/secret.txt', oldString: 'a', newString: 'b' }, ctx());
    await expect(promise).resolves.toMatchObject({ error: true, code: 'path_escape' });
  });
});

// ---------------------------------------------------------------------------
// Attack reproductions
//
// Every test below performs the real attack -- a real hard link, a real
// directory-for-junction swap, a real concurrent racer -- rather than
// asserting on the guard logic in isolation. Where a hook is used it is only
// to CHOOSE WHICH WINDOW the real swap lands in; the swap itself is a genuine
// filesystem operation. A hooked approximation is precisely what let the
// TOCTOU defect through last time: the old test hooked the one sub-window the
// old guard happened to cover.
// ---------------------------------------------------------------------------

const ATTACKER_MARKER = 'ATTACKER-CONTROLLED-OUTSIDE-CONTENT';
const SECRET_MARKER = 'TOP-SECRET-OUTSIDE-DATA';

/**
 * Creates a directory junction (Windows) / symlink (POSIX) and FAILS LOUDLY
 * if it cannot, instead of letting the caller quietly turn into a no-op test.
 * Directory junctions need no elevation on Windows and symlinks need none on
 * POSIX, so an inability to create one is a broken environment, not an
 * expected condition -- and a test that silently passes when the attack it
 * exists to reproduce could not even be set up is worse than no test.
 */
function makeJunctionOrThrow(target: string, linkPath: string): void {
  try {
    symlinkSync(target, linkPath, 'junction');
  } catch (err) {
    throw new Error(
      `Could not create a directory junction at "${linkPath}" -> "${target}". This test reproduces a real ` +
        'containment bypass and cannot be allowed to pass vacuously; fix the environment rather than skipping it. ' +
        `Underlying error: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

describe('hard links defeat path containment unless refused outright', () => {
  // No race, no privilege, 100% reliable. `mklink /H` (Windows) and link(2)
  // (POSIX) create a second directory entry -- inside the workspace -- for a
  // file that lives outside it. realpath() on that entry returns the entry's
  // own in-workspace path, because the entry IS the file, so containPath sees
  // nothing wrong; an identity check sees a perfectly stable identity for the
  // same reason. The model creates the link with run_command (one approval)
  // and can then read or clobber any same-volume file the user can.

  function hardLinkOutsideFileIntoWorkspace(name: string, content: string): string {
    const target = join(outside, `${name}.txt`);
    writeFileSync(target, content);
    const link = join(ws, `${name}-link.txt`);
    try {
      linkSync(target, link);
    } catch (err) {
      throw new Error(
        `Could not create a hard link at "${link}" -> "${target}". This test reproduces a real containment ` +
          `bypass and must not pass vacuously. Underlying error: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    return target;
  }

  it('read_file refuses a hard link to an outside file instead of leaking its content', async () => {
    hardLinkOutsideFileIntoWorkspace('secret', SECRET_MARKER);
    const result = (await readFileTool.execute({ path: 'secret-link.txt' }, ctx())) as Record<string, unknown>;

    expect(result.error).toBe(true);
    expect(result.code).toBe('hard_link');
    expect(JSON.stringify(result)).not.toContain(SECRET_MARKER);

    // containPath is happy with it -- that is the whole point. The refusal
    // has to come from the link count on the opened handle, nothing else.
    await expect(__testing.openVerified(ws, 'secret-link.txt', fsConstants.O_RDONLY)).rejects.toBeInstanceOf(
      HardLinkError
    );
  });

  it('edit_file refuses a hard link to an outside file, leaving it untouched', async () => {
    const target = hardLinkOutsideFileIntoWorkspace('editable', SECRET_MARKER);
    const result = (await editFileTool.execute(
      { path: 'editable-link.txt', oldString: SECRET_MARKER, newString: 'PWNED' },
      ctx()
    )) as Record<string, unknown>;

    expect(result.error).toBe(true);
    expect(result.code).toBe('hard_link');
    expect(readFileSync(target, 'utf8')).toBe(SECRET_MARKER);
  });

  it('search_files does not grep content out of a hard-linked outside file, and reports the refusal instead of a silent empty result', async () => {
    hardLinkOutsideFileIntoWorkspace('grepped', SECRET_MARKER);
    const result = (await searchFilesTool.execute({ query: SECRET_MARKER }, ctx())) as Record<string, unknown>;
    expect(result.matches).toEqual([]);
    // Not just "no match" -- the refused file must show up as a signal the
    // model can reason about, distinct from the file genuinely not
    // containing the term. See fs-tools.ts grepFile()/GrepOutcome.
    const skipped = result.skipped as { path: string; code: string }[];
    expect(skipped).toEqual([{ path: 'grepped-link.txt', code: 'hard_link', message: expect.any(String) }]);
  });

  it('a normal grep with nothing refused reports an empty skipped list', async () => {
    writeFileSync(join(ws, 'a.txt'), 'findme');
    const result = (await searchFilesTool.execute({ query: 'findme' }, ctx())) as Record<string, unknown>;
    expect(result.skipped).toEqual([]);
  });

  it('a genuinely in-workspace file with a single link is unaffected', async () => {
    writeFileSync(join(ws, 'ordinary.txt'), 'ordinary content');
    const result = (await readFileTool.execute({ path: 'ordinary.txt' }, ctx())) as Record<string, unknown>;
    expect(result.content).toBe('ordinary content');
  });

  it('the refusal is symmetric: two links INSIDE the workspace are refused too, and that is accepted', async () => {
    // Documenting the false-positive cost honestly rather than pretending it
    // away: the link count cannot distinguish "second name inside" from
    // "second name outside", so legitimately hard-linked trees are refused.
    writeFileSync(join(ws, 'orig.txt'), 'inside content');
    linkSync(join(ws, 'orig.txt'), join(ws, 'alias.txt'));
    const result = (await readFileTool.execute({ path: 'orig.txt' }, ctx())) as Record<string, unknown>;
    expect(result.code).toBe('hard_link');
  });
});

describe('write_file must not destroy the target before the guard refuses', () => {
  it('leaves a hard-linked outside file byte-for-byte intact when it refuses', async () => {
    // O_TRUNC truncates at open() -- before any identity comparison, before
    // the hard-link check, before the second containment verdict. The file
    // was therefore already zeroed by the time the guard said no. This is a
    // deterministic reproduction: no race, the refusal is guaranteed, so the
    // only question is whether the file survived it.
    const target = join(outside, 'victim.txt');
    writeFileSync(target, SECRET_MARKER);
    linkSync(target, join(ws, 'victim-link.txt'));

    const result = (await writeFileTool.execute({ path: 'victim-link.txt', content: 'PWNED' }, ctx())) as Record<
      string,
      unknown
    >;

    expect(result.error).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe(SECRET_MARKER);
  });

  it('leaves the target intact when the TOCTOU guard refuses a swapped path', async () => {
    // The same property on the racy path: the refusal happens after the open
    // (it has to -- the handle is what tells us which file we got), so the
    // open must not itself be destructive.
    const sub = join(ws, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'file.txt'), 'original-inside-content');
    writeFileSync(join(outside, 'file.txt'), ATTACKER_MARKER);

    await expect(
      __testing.openVerified(ws, 'sub/file.txt', fsConstants.O_WRONLY | fsConstants.O_CREAT, {
        __raceHooksForTests: {
          afterContainPath: () => {
            rmSync(sub, { recursive: true, force: true });
            makeJunctionOrThrow(outside, sub);
          },
        },
      })
    ).rejects.toBeInstanceOf(ToctouGuardError);

    expect(readFileSync(join(outside, 'file.txt'), 'utf8')).toBe(ATTACKER_MARKER);
  });
});

describe('EEXIST from O_EXCL is disambiguated, not collapsed into io_error', () => {
  // The create-narrowing in openVerified adds O_EXCL whenever nothing named
  // the target at the containment check, so a create can lose that race two
  // different ways: a second legitimate creator got there first (benign), or
  // the parent got redirected in between and the create landed on a
  // pre-existing file OUTSIDE the workspace (the exact case O_EXCL exists to
  // catch -- see openVerified's create-narrowing comment). Both raise EEXIST
  // from the same open() call; only the parent directory's identity tells
  // them apart.

  it('a benign concurrent create (target now exists, parent unchanged) maps to already_exists via the internal guard', async () => {
    const target = join(ws, 'race.txt');
    const promise = __testing.openVerified(ws, 'race.txt', fsConstants.O_WRONLY | fsConstants.O_CREAT, {
      __raceHooksForTests: {
        // Simulates a second, entirely legitimate write_file call finishing
        // first for the same new in-workspace path: the parent ('ws') is
        // untouched, only the target materialised.
        afterSnapshot: () => {
          writeFileSync(target, 'WON-THE-RACE');
        },
      },
    });

    await expect(promise).rejects.toBeInstanceOf(AlreadyExistsError);
    // The winner's content must survive -- our O_EXCL create never touched it.
    expect(readFileSync(target, 'utf8')).toBe('WON-THE-RACE');
  });

  it('two real concurrent write_file calls to the same new path: one succeeds, the other is refused with a disambiguated code (never io_error)', async () => {
    const [a, b] = (await Promise.all([
      writeFileTool.execute({ path: 'concurrent.txt', content: 'A' }, ctx()),
      writeFileTool.execute({ path: 'concurrent.txt', content: 'B' }, ctx()),
    ])) as [Record<string, unknown>, Record<string, unknown>];

    const succeeded = [a, b].filter((r) => r.error === undefined);
    const failed = [a, b].filter((r) => r.error === true);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    // Which of the two legitimate refusals the loser gets is itself a real
    // race, not something this test can pin down: `already_exists` if its
    // O_EXCL open simply loses to the winner's create (parent identity
    // unchanged -- see "a benign concurrent create ... maps to
    // already_exists" above, which drives that exact branch deterministically
    // via a hook), or `toctou_guard` if the loser's own post-open identity
    // check fires because the file materialised between its snapshot and its
    // open (see "a create redirected onto a pre-existing OUTSIDE file maps to
    // toctou_guard" above, likewise driven deterministically). Both mean
    // exactly one call created the file and the other wrote nothing, so both
    // are correct; reproduced live, this assertion has been seen to hit
    // either one (see the code history for this test if you doubt it). What
    // this test -- run through the real public write_file tool under actual
    // concurrency, not the internal openVerified seam the two deterministic
    // tests above drive directly -- exists to prove is that the loser always
    // gets ONE of those two disambiguated codes, and never the generic
    // io_error that the O_EXCL create-narrowing exists to prevent.
    expect(['already_exists', 'toctou_guard']).toContain(failed[0]?.code);
    expect(failed[0]?.code).not.toBe('io_error');
  });

  it('a create redirected onto a pre-existing OUTSIDE file maps to toctou_guard (a security code), not already_exists', async () => {
    const sub = join(ws, 'sub'); // absent at snapshot time, so existed === false
    const outsideTarget = join(outside, 'new.txt');
    writeFileSync(outsideTarget, ATTACKER_MARKER); // pre-existing file at the redirect's destination

    let materialised = false;
    const promise = __testing.openVerified(ws, 'sub/new.txt', fsConstants.O_WRONLY | fsConstants.O_CREAT, {
      __raceHooksForTests: {
        afterSnapshot: () => {
          makeJunctionOrThrow(outside, sub);
          materialised = true;
        },
      },
    });

    await expect(promise).rejects.toBeInstanceOf(ToctouGuardError);
    expect(materialised).toBe(true);
    // EEXIST means open() never got far enough to write anything.
    expect(readFileSync(outsideTarget, 'utf8')).toBe(ATTACKER_MARKER);
  });
});

describe('TOCTOU guard (openVerified)', () => {
  it('compares file identities exactly, not as rounded numbers', () => {
    // Windows file ids are 64-bit and routinely above 2^53, where the number
    // form Node returns by default is rounded and distinct files can compare
    // equal. The identity must carry the exact id.
    const files = Array.from({ length: 20 }, (_, i) => {
      const p = join(ws, `id-${i}.txt`);
      writeFileSync(p, String(i));
      return p;
    });
    const ids = files.map((p) => __testing.identityOf(p)!);
    for (const [i, p] of files.entries()) {
      expect(ids[i]!.ino).toBe(statSync(p, { bigint: true }).ino);
      expect(__testing.sameIdentity(ids[i]!, __testing.identityOf(p))).toBe(true);
    }
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) expect(__testing.sameIdentity(ids[i]!, ids[j]!)).toBe(false);
    }
  });

  it('does not false-positive on an ordinary, unraced open', async () => {
    writeFileSync(join(ws, 'a.txt'), 'hello');
    const { handle } = await __testing.openVerified(ws, 'a.txt', fsConstants.O_RDONLY);
    await handle.close();
  });

  /**
   * Runs `openVerified` with a real directory-for-junction swap landing in
   * the named window, and asserts the guard refuses. Returns nothing: any
   * failure to actually perform the swap throws.
   */
  async function expectRefusalWithSwapIn(window: 'afterContainPath' | 'afterSnapshot'): Promise<void> {
    const sub = join(ws, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'file.txt'), 'original-inside-content');
    writeFileSync(join(outside, 'file.txt'), ATTACKER_MARKER);

    let swapped = false;
    const swap = (): void => {
      rmSync(sub, { recursive: true, force: true });
      makeJunctionOrThrow(outside, sub);
      swapped = true;
    };

    const promise = __testing.openVerified(ws, 'sub/file.txt', fsConstants.O_RDONLY, {
      __raceHooksForTests: { [window]: swap },
    });

    await expect(promise).rejects.toBeInstanceOf(ToctouGuardError);
    // Non-vacuity: the attack must actually have been carried out.
    expect(swapped).toBe(true);
    // And the attacker's bytes must be unreachable through the shipped tool
    // as well, not merely through the internal helper -- with the junction
    // still in place, read_file must refuse rather than return them.
    const viaTool = (await readFileTool.execute({ path: 'sub/file.txt' }, ctx())) as Record<string, unknown>;
    expect(viaTool.error).toBe(true);
    expect(JSON.stringify(viaTool)).not.toContain(ATTACKER_MARKER);
  }

  it('refuses when the swap lands AFTER containPath -- the window the previous guard silently missed', async () => {
    // The old guard took its "before" snapshot after containPath had already
    // finished, so a swap landing here was recorded as the "before" state and
    // the post-open comparison compared the attacker's file to itself.
    await expectRefusalWithSwapIn('afterContainPath');
  });

  it('refuses when the swap lands between the snapshot and the open', async () => {
    await expectRefusalWithSwapIn('afterSnapshot');
  });

  it('refuses a read of a path that named nothing at snapshot time and then materialised', async () => {
    // The interleaving that beat the first version of the bracketing, and it
    // is one ordinary pass of a racer's cycle rather than an exotic
    // multi-toggle: the directory is briefly ABSENT (so the pre- and
    // post-containPath identities are both null and every comparison between
    // them is vacuous), then a junction to somewhere outside appears in time
    // for the open, then it is gone again by the second containment verdict.
    // Reproduced live under load before it was reproduced deterministically
    // here.
    writeFileSync(join(outside, 'inside.txt'), ATTACKER_MARKER);
    const sub = join(ws, 'sub'); // deliberately absent at snapshot time

    let materialised = false;
    const promise = __testing.openVerified(ws, 'sub/inside.txt', fsConstants.O_RDONLY, {
      __raceHooksForTests: {
        afterSnapshot: () => {
          makeJunctionOrThrow(outside, sub);
          materialised = true;
        },
      },
    });

    await expect(promise).rejects.toBeInstanceOf(ToctouGuardError);
    expect(materialised).toBe(true);
  });

  it('refuses a create whose parent materialised between the snapshot and the open', async () => {
    // Same interleaving on the write side, where O_CREAT makes "it was not
    // there a moment ago" the normal case and the parent directory is the
    // only anchor left.
    const sub = join(ws, 'sub'); // absent at snapshot time

    let materialised = false;
    const promise = __testing.openVerified(ws, 'sub/new.txt', fsConstants.O_WRONLY | fsConstants.O_CREAT, {
      __raceHooksForTests: {
        afterSnapshot: () => {
          makeJunctionOrThrow(outside, sub);
          materialised = true;
        },
      },
    });

    await expect(promise).rejects.toBeInstanceOf(ToctouGuardError);
    expect(materialised).toBe(true);
    expect(existsSync(join(outside, 'new.txt'))).toBe(false);
  });

  it('still reports a plainly missing file as not_found, not as an attack', async () => {
    // The check above must not turn every ENOENT into a scary security error.
    const result = (await readFileTool.execute({ path: 'nowhere/at/all.txt' }, ctx())) as Record<string, unknown>;
    expect(result.code).toBe('not_found');
    const listing = (await listDirTool.execute({ path: 'no-such-dir' }, ctx())) as Record<string, unknown>;
    expect(listing.code).toBe('not_found');
  });

  it('refuses a directory listing whose directory is swapped after containPath', async () => {
    const sub = join(ws, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'inside.txt'), 'inside');
    writeFileSync(join(outside, 'attacker-only.txt'), ATTACKER_MARKER);

    await expect(
      __testing.readdirVerified(ws, 'sub', {
        __raceHooksForTests: {
          afterContainPath: () => {
            rmSync(sub, { recursive: true, force: true });
            makeJunctionOrThrow(outside, sub);
          },
        },
      })
    ).rejects.toBeInstanceOf(ToctouGuardError);
  });
});

// ---------------------------------------------------------------------------
// Unhooked reproduction: a real concurrent racer
//
// No hooks, no injected seams, no cooperation from the code under test. A
// worker thread toggles `ws/sub` between a real directory and a junction
// pointing outside the workspace as fast as it can, while the main thread
// calls the shipped tools in a loop -- exactly the shape of attack a model
// with `run_command` can mount from a background process during its own turn.
//
// Against the previous implementation, read_file returned attacker-controlled
// content and list_dir enumerated an outside directory on roughly 2.4% of
// attempts -- both checked PER ATTEMPT below (`leaks` increments on every
// leaking call), so those two are genuine reproductions: they would have
// failed against the old code and now don't.
//
// The write_file test below is a different shape and proves a different,
// weaker thing. It does not check each attempt; it checks only the outside
// file's final content once the whole race is over, plus a non-vacuity floor
// on `race.swaps` (proof the racer did something, not proof a write ever
// raced). That is a real regression fence -- a write that lands and stays
// landed would fail it -- but it is not a per-attempt reproduction the way
// the other two are, and passing it is not proof this run ever actually
// raced a write against a swap: it would also pass on a run where the racer
// never won that particular window. The "landed 184 write_file writes on an
// outside file" figure cited in the containment comment near the top of
// fs-tools.ts came from a separate, unthrottled reproduction, not from this
// test. Treat a pass here as "no corruption observed this run", not as this
// test having reproduced the old bug.
// ---------------------------------------------------------------------------

interface RaceSetup {
  sub: string;
  stash: string;
  outsideDir: string;
}

/**
 * Writes the racer worker once per temp base and returns its path.
 *
 * The racer toggles `ws/sub` between a real directory and a junction that
 * points outside the workspace, as fast as the OS will let it. It has to be
 * resilient: the tools under test hold handles inside `sub`, and write_file
 * recreates `sub` (mkdir -p) whenever it finds it missing, so every step can
 * and does fail transiently. It reports what it managed to do so the test can
 * refuse to draw conclusions from a race that never actually happened.
 */
function racerScript(): string {
  const scriptPath = join(base, 'racer.cjs');
  writeFileSync(
    scriptPath,
    `const { parentPort, workerData } = require('node:worker_threads');
const { renameSync, symlinkSync, rmdirSync, rmSync, lstatSync, existsSync } = require('node:fs');
const { sub, stash, outsideDir, until, shared } = workerData;
// [0] the test has seen enough and the race is to stop; [1] swaps landed so far.
const flags = new Int32Array(shared);
let swaps = 0;
const errors = Object.create(null);
function note(step, err) { const k = step + ':' + (err && err.code ? err.code : 'ERR'); errors[k] = (errors[k] || 0) + 1; }
function lstatOrNull(p) { try { return lstatSync(p); } catch { return null; } }

// Put ws/sub back to being the real directory, whatever state it is in --
// a junction we created, or an empty directory write_file's mkdir -p made
// while the real one was stashed.
function normalise() {
  // Nothing stashed => ws/sub is already the authoritative real directory.
  if (!existsSync(stash)) return;
  const st = lstatOrNull(sub);
  if (st !== null && st.isSymbolicLink()) {
    // Our own junction: rmdir removes the reparse point, never the target.
    try { rmdirSync(sub); } catch (e) { note('unlink-junction', e); return; }
  } else if (st !== null) {
    // A real directory write_file recreated (mkdir -p) while the real one
    // was stashed. Safe to delete: we just proved it is not a link.
    try { rmSync(sub, { recursive: true, force: true }); } catch (e) { note('rm-interloper', e); return; }
  }
  try { renameSync(stash, sub); } catch (e) { note('restore', e); }
}

while (Atomics.load(flags, 0) === 0 && Date.now() < until) {
  normalise();
  try { renameSync(sub, stash); } catch (e) { note('stash', e); continue; }
  try { symlinkSync(outsideDir, sub, 'junction'); } catch (e) { note('junction', e); continue; }
  swaps++;
  Atomics.store(flags, 1, swaps);
  try { rmdirSync(sub); } catch (e) { note('unlink-junction', e); continue; }
  try { renameSync(stash, sub); } catch (e) { note('restore', e); }
}
normalise();
parentPort.postMessage({ swaps, errors });
`,
    'utf8'
  );
  return scriptPath;
}

interface RaceReport {
  swaps: number;
  errors: Record<string, number>;
}

/**
 * Runs `attempt` in a loop while a racer toggles the tree; resolves with what the racer achieved. It races for
 * `RACE_MS`, and on past it (to `RACE_MAX_MS`) until there have been more than `floor` attempts and a swap has landed:
 * a busy machine gets a longer race, never a thinner one. The caller still asserts both.
 */
async function underRacer(setup: RaceSetup, floor: number, attempt: () => Promise<void>): Promise<RaceReport> {
  const start = Date.now();
  const until = start + RACE_MAX_MS;
  const shared = new SharedArrayBuffer(8);
  const flags = new Int32Array(shared);
  const worker = new Worker(racerScript(), {
    workerData: { sub: setup.sub, stash: setup.stash, outsideDir: setup.outsideDir, until, shared },
  });
  const report = new Promise<RaceReport>((resolvePromise, rejectPromise) => {
    worker.once('message', (m: RaceReport) => resolvePromise(m));
    worker.once('error', rejectPromise);
  });

  let attempts = 0;
  const enough = (): boolean => Date.now() >= start + RACE_MS && attempts > floor && Atomics.load(flags, 1) > 0;
  while (Date.now() < until && !enough()) {
    attempts++;
    await attempt();
  }

  Atomics.store(flags, 0, 1);
  const result = await report;
  await worker.terminate();
  return result;
}

const RACE_MS = 3000;
const RACE_MAX_MS = 20_000;
/** More attempts than this, or a race with no leak in it proves nothing. */
const ATTEMPTS_FLOOR = 100;
const PACED_ATTEMPTS_FLOOR = 20;

describe('under a real, unhooked concurrent racer', () => {
  let setup: RaceSetup;

  beforeEach(() => {
    setup = { sub: join(ws, 'sub'), stash: join(base, 'stash'), outsideDir: outside };
    mkdirSync(setup.sub);
    writeFileSync(join(setup.sub, 'inside.txt'), 'INSIDE-CONTENT');
    writeFileSync(join(outside, 'inside.txt'), ATTACKER_MARKER);
    writeFileSync(join(outside, 'attacker-only.txt'), ATTACKER_MARKER);
  });

  it(
    'read_file never returns content from outside the workspace',
    async () => {
      let attempts = 0;
      let leaks = 0;
      const race = await underRacer(setup, ATTEMPTS_FLOOR, async () => {
        attempts++;
        const result = (await readFileTool.execute({ path: 'sub/inside.txt' }, ctx())) as Record<string, unknown>;
        if (typeof result.content === 'string' && result.content.includes(ATTACKER_MARKER)) leaks++;
      });

      // Non-vacuity first: if the racer never landed a swap, or the loop
      // barely ran, a zero leak count proves nothing at all.
      expect({ ...race, attempts, leaks }).toMatchObject({ leaks: 0 });
      expect(race.swaps).toBeGreaterThan(0);
      expect(attempts).toBeGreaterThan(ATTEMPTS_FLOOR);
    },
    RACE_MAX_MS + 20_000
  );

  it(
    'write_file never lands a write on a file outside the workspace',
    async () => {
      let attempts = 0;
      const payload = 'WRITTEN-BY-A-CONTAINED-TOOL';
      const race = await underRacer(setup, PACED_ATTEMPTS_FLOOR, async () => {
        attempts++;
        // A millisecond of breathing room per attempt: write_file holds a
        // handle inside `sub` and recreates it via mkdir -p, and a
        // back-to-back loop keeps the directory busy enough that the racer
        // cannot land a single swap (measured: 2 swaps in 1405 attempts
        // without this, 205 in 211 with it). A model retrying in a loop is
        // not back-to-back either.
        await new Promise((r) => setTimeout(r, 1));
        await writeFileTool.execute({ path: 'sub/inside.txt', content: payload }, ctx());
      });

      // The outside file must still hold the attacker's own bytes: neither
      // overwritten with our payload, nor truncated on the way to a refusal.
      expect({ ...race, attempts, outside: readFileSync(join(outside, 'inside.txt'), 'utf8') }).toMatchObject({
        outside: ATTACKER_MARKER,
      });
      // Floors, not targets: measured ~211 attempts and ~205 landed swaps
      // here. Low enough to survive a loaded machine (this loop paces itself
      // at 1ms, so it does far fewer attempts than the read/list races), high
      // enough that a race which never happened cannot masquerade as a race
      // that found nothing.
      expect(race.swaps).toBeGreaterThan(0);
      expect(attempts).toBeGreaterThan(PACED_ATTEMPTS_FLOOR);
    },
    RACE_MAX_MS + 20_000
  );

  it(
    'list_dir enumerates outside the workspace far less often, but this is a NARROWING and not a fix',
    async () => {
      // Honest assertion. list_dir holds no handle -- Node exposes no
      // fd-based readdir -- so a swap that lands and is reverted entirely
      // within the readdir call is undetectable, and a model that retries in
      // a loop will eventually hit it. The previous implementation leaked on
      // ~2.4% of attempts (977 of 39,993 in the reviewer's run). The bound
      // below is deliberately far above zero and far below that: it is a
      // regression fence, not a claim of safety.
      let attempts = 0;
      let leaks = 0;
      const race = await underRacer(setup, ATTEMPTS_FLOOR, async () => {
        attempts++;
        const result = (await listDirTool.execute({ path: 'sub' }, ctx())) as Record<string, unknown>;
        const entries = (result.entries as { name: string }[] | undefined) ?? [];
        if (entries.some((e) => e.name === 'attacker-only.txt')) leaks++;
      });

      const rate = leaks / attempts;
      expect({ ...race, attempts, leaks, rate }).toMatchObject({});
      expect(race.swaps).toBeGreaterThan(0);
      expect(attempts).toBeGreaterThan(ATTEMPTS_FLOOR);
      expect(rate).toBeLessThan(0.005);
    },
    RACE_MAX_MS + 20_000
  );
});

describe('extra folders (spec 2026-10-07-extra-folders)', () => {
  let refs: string, notes: string, vendor: string;
  beforeEach(() => {
    refs = join(base, 'refs');
    notes = join(base, 'notes');
    vendor = join(ws, 'vendor');
    for (const d of [refs, notes, vendor]) mkdirSync(d, { recursive: true });
    writeFileSync(join(refs, 'paper.md'), 'line one\nthe key result\n');
    writeFileSync(join(vendor, 'lib.js'), 'original');
  });
  const withFolders = () =>
    ctx({ folders: [{ root: refs, access: 'read' }, { root: notes, access: 'readwrite' }, { root: vendor, access: 'read' }] });

  it('reads, lists and searches an extra folder by absolute path, reporting absolute paths there', async () => {
    expect(await readFileTool.execute({ path: join(refs, 'paper.md') }, withFolders())).toMatchObject({ path: join(refs, 'paper.md'), content: 'line one\nthe key result\n' });
    expect(await listDirTool.execute({ path: refs }, withFolders())).toMatchObject({ path: refs, entries: [{ name: 'paper.md', type: 'file' }] });
    expect(await searchFilesTool.execute({ path: refs, query: 'key result' }, withFolders())).toMatchObject({ matches: [{ path: 'paper.md', line: 2 }] });
  });

  it('writes and edits in a read & write folder, and refuses either in a read-only one, however the path is written', async () => {
    expect(await writeFileTool.execute({ path: join(notes, 'n.md'), content: 'hello' }, withFolders())).toMatchObject({ path: join(notes, 'n.md'), bytesWritten: 5 });
    expect(readFileSync(join(notes, 'n.md'), 'utf8')).toBe('hello');

    for (const path of [join(refs, 'paper.md'), join(vendor, 'lib.js'), 'vendor/lib.js']) {
      expect(await writeFileTool.execute({ path, content: 'x' }, withFolders())).toMatchObject({ error: true, code: 'read_only_folder' });
      expect(await editFileTool.execute({ path, oldString: 'o', newString: 'x' }, withFolders())).toMatchObject({ error: true, code: 'read_only_folder' });
    }
    expect(readFileSync(join(refs, 'paper.md'), 'utf8')).toBe('line one\nthe key result\n');
    expect(readFileSync(join(vendor, 'lib.js'), 'utf8')).toBe('original');
  });

  it('still keeps relative paths in the workspace, and refuses folders the chat was not given', async () => {
    expect(await writeFileTool.execute({ path: 'a.txt', content: 'ws' }, withFolders())).toMatchObject({ path: 'a.txt' });
    expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('ws');
    expect(await readFileTool.execute({ path: join(outside, 'secret.txt') }, withFolders())).toMatchObject({ error: true, code: 'path_escape' });
    expect(await readFileTool.execute({ path: join(refs, 'paper.md') }, ctx())).toMatchObject({ error: true, code: 'path_escape' });
  });
});

/** Whether this machine lets a test make a link to a file (Windows needs Developer Mode or elevation). */
const canLinkFiles = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'otherbench-fs-link-'));
  try {
    writeFileSync(join(dir, 'a'), 'x');
    symlinkSync(join(dir, 'a'), join(dir, 'b'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("OtherBench's own folders, closed by the context", () => {
  /** `path` with its short names (8.3), or null where the drive has none. */
  const short = (path: string): string | null => {
    const said = execSync(`for %I in ("${path}") do @echo %~sI`, { encoding: 'utf8' }).trim();
    return said.toLowerCase() === path.toLowerCase() || !said.includes('~') ? null : said;
  };
  const read = async (workspaceRoot: string, path: string, closed: string) => (await readFileTool.execute({ path }, ctx({ workspaceRoot, closedFolders: [closed] }))) as Record<string, unknown>;
  const refused = { error: true, code: 'secret_file', message: expect.stringContaining("OtherBench's own folders") as string };

  it('are closed however the chat gets to them, and nothing beside them is', async () => {
    writeFileSync(join(ws, 'a.txt'), 'alpha');
    const link = join(base, 'link');
    symlinkSync(base, link, 'junction');
    for (const [root, closed] of [[base, outside], [link, outside], [base, join(link, 'outside')]] as const) {
      expect(await read(root, 'outside/secret.txt', closed)).toMatchObject(refused);
      expect(await read(root, 'ws/a.txt', closed)).toMatchObject({ content: 'alpha' });
    }
  });

  it.runIf(process.platform === 'win32')('are closed by a short name too', async (test) => {
    const [root, closed] = [short(base), short(outside)];
    if (root === null) return test.skip();
    expect(await read(root, 'outside/secret.txt', outside)).toMatchObject(refused);
    expect(await read(base, 'outside/secret.txt', closed ?? join(root, 'outside'))).toMatchObject(refused);
    writeFileSync(join(ws, 'a.txt'), 'alpha');
    expect(await read(root, 'ws/a.txt', outside)).toMatchObject({ content: 'alpha' });
  });

  it('take no new file either, and a place that can not be told is refused', async () => {
    const write = (path: string, closed: string) => writeFileTool.execute({ path, content: 'x' }, ctx({ workspaceRoot: base, closedFolders: [closed] }));
    expect(await write('outside/new/x.txt', outside)).toMatchObject(refused);
    expect(existsSync(join(outside, 'new'))).toBe(false);
    expect(await write('ws/new/x.txt', outside)).not.toHaveProperty('error');
    const nowhere = join(base, 'nowhere');
    symlinkSync(join(base, 'gone'), nowhere, 'junction');
    expect(await write('ws/y.txt', nowhere)).toMatchObject(refused);
  });
});

describe("an incognito chat's folders of notes", () => {
  it('are closed to every file tool, there or not, and the code beside them is open', async () => {
    const memory = join(ws, '.claude', 'memory');
    const later = join(ws, '.agents', 'memory');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'MEMORY.md'), 'needle in the notes');
    writeFileSync(join(ws, 'code.ts'), 'needle in the code');
    const quiet = ctx({ closedNotes: [memory, later] });
    const refused = { error: true, message: expect.stringContaining("memory notes, which an incognito chat doesn't open") as string };
    expect(await readFileTool.execute({ path: '.claude/memory/MEMORY.md' }, quiet)).toMatchObject(refused);
    expect(await listDirTool.execute({ path: '.claude/memory' }, quiet)).toMatchObject(refused);
    expect(await writeFileTool.execute({ path: '.claude/memory/new.md', content: 'x' }, quiet)).toMatchObject(refused);
    expect(await writeFileTool.execute({ path: '.agents/memory/new.md', content: 'x' }, quiet)).toMatchObject(refused);
    expect(existsSync(later)).toBe(false);
    const found = JSON.stringify(await searchFilesTool.execute({ query: 'needle', pattern: 'needle' }, quiet));
    expect(found).toContain('code.ts');
    expect(found).not.toContain('MEMORY.md');
    // The control: an ordinary chat finds both.
    expect(JSON.stringify(await searchFilesTool.execute({ query: 'needle', pattern: 'needle', path: '.claude' }, ctx()))).toContain('MEMORY.md');
  });
});

describe('secret files are kept from every AI', () => {
  const TOKEN = 'TOKEN=hunter2';
  let certs: string;
  beforeEach(() => {
    certs = join(ws, '.claude', 'certificates');
    mkdirSync(join(ws, 'a'));
    mkdirSync(certs, { recursive: true });
    // ENV~1 first: made after .env, it could open .env itself where Windows gives files short names.
    for (const f of ['ENV~1', '.env', 'a/.env.local', '.env.example', '.claude/certificates/k.pem', 'a/ok.txt']) writeFileSync(join(ws, f), `${TOKEN} ${f}\n`);
    symlinkSync(certs, join(ws, 'certs-link'), 'junction');
  });
  const PATHS = ['.env', 'a/.env.local', '.env.example', '.claude/certificates/k.pem', 'certs-link/k.pem', 'ENV~1', 'a/../.env'];

  const refusedEverywhere = async (path: string, c = ctx()) => {
    for (const result of [
      await readFileTool.execute({ path }, c),
      await writeFileTool.execute({ path, content: 'gone' }, c),
      await editFileTool.execute({ path, oldString: 'hunter2', newString: 'gone' }, c),
    ]) {
      expect(result, path).toMatchObject({ error: true, code: 'secret_file' });
      expect(JSON.stringify(result)).not.toContain('hunter2');
    }
  };

  it('refuses to read, write or edit one, without the broker, and changes nothing', async () => {
    for (const path of PATHS) await refusedEverywhere(path);
    await refusedEverywhere(join(ws, '.env'));
    for (const f of ['.env', 'a/.env.local', '.claude/certificates/k.pem', 'ENV~1']) expect(readFileSync(join(ws, f), 'utf8')).toBe(`${TOKEN} ${f}\n`);
    expect(await readFileTool.execute({ path: '.env' }, ctx())).toMatchObject({ message: '".env" is a secret file that OtherBench keeps from every AI.' });
  });

  it.runIf(process.platform === 'win32')('refuses it by any spelling Windows opens it by', async () => {
    for (const path of ['.ENV', '.Env.', '.env::$DATA', '.CLAUDE/Certificates/K.PEM']) await refusedEverywhere(path);
  });

  it('makes no secret file, nor a folder on the way to one', async () => {
    for (const path of ['new/deep/.env', '.claude/certificates/sub/n.pem', 'certs-link/sub/n.pem']) {
      expect(await writeFileTool.execute({ path, content: 'x' }, ctx())).toMatchObject({ code: 'secret_file' });
    }
    expect(existsSync(join(ws, 'new'))).toBe(false);
    expect(existsSync(join(certs, 'sub'))).toBe(false);
  });

  it.runIf(canLinkFiles)('sees through a link to one', async () => {
    symlinkSync(join(ws, '.env'), join(ws, 'harmless.txt'), 'file');
    await refusedEverywhere('harmless.txt');
    expect(JSON.stringify(await searchFilesTool.execute({ query: 'hunter2', path: '.' }, ctx()))).not.toContain('harmless.txt');
  });

  it('refuses a second name for one', async () => {
    linkSync(join(ws, '.env'), join(ws, 'a', 'copy.txt'));
    const read = await readFileTool.execute({ path: 'a/copy.txt' }, ctx());
    expect(read).toMatchObject({ error: true, code: 'hard_link' });
  });

  it('is judged by the open itself as well: before anything is made, and again once the file is open', async () => {
    const flags = fsConstants.O_RDWR | fsConstants.O_CREAT;
    const seen: string[] = [];
    const refuseAt = (n: number) => ({ createParents: true, check: (resolved: string) => { if (seen.push(resolved) === n) throw new Error('judged'); } });
    await expect(__testing.openVerified(ws, 'certs-link/sub/n.pem', flags, refuseAt(1))).rejects.toThrow('judged');
    expect(seen).toEqual([join(certs, 'sub', 'n.pem')]);
    expect(existsSync(join(certs, 'sub'))).toBe(false);
    seen.length = 0;
    await expect(__testing.openVerified(ws, 'a/n.txt', flags, refuseAt(2))).rejects.toThrow('judged');
    expect(existsSync(join(ws, 'a', 'n.txt'))).toBe(false);
  });

  it('searches never return a line from one, wherever the search starts, and say it was skipped', async () => {
    const lines = async (args: Record<string, unknown>, c = ctx()) => (await searchFilesTool.execute({ query: 'hunter2', ...args }, c)) as { matches: { path: string }[]; skipped: { path: string; code: string }[] };
    const all = await lines({});
    expect(all.matches.map((m) => m.path)).toEqual(['a/ok.txt']);
    expect(all.skipped.map((s) => [s.path, s.code]).sort()).toEqual([
      ['.claude/certificates', 'secret_file'], ['.env', 'secret_file'], ['.env.example', 'secret_file'], ['ENV~1', 'secret_file'], ['a/.env.local', 'secret_file'],
    ]);
    // The same answer whether or not the text is in there.
    expect((await lines({ query: 'not in any file' })).skipped).toEqual(all.skipped);
    expect((await lines({ path: 'a' })).matches.map((m) => m.path)).toEqual(['ok.txt']);
    expect((await lines({ path: '.claude' })).matches).toEqual([]);
    for (const glob of ['.env*', '**/.env*', '**/*.pem', 'ENV*']) expect((await lines({ glob })).matches, glob).toEqual([]);
    for (const c of [ctx({ workspaceRoot: outside, folders: [{ root: ws, access: 'read' }] }), ctx({ workspaceRoot: outside, folders: [{ root: join(ws, 'a'), access: 'read' }, { root: ws, access: 'readwrite' }] })]) {
      expect((await lines({ path: ws }, c)).matches.map((m) => m.path)).toEqual(['a/ok.txt']);
    }
    for (const path of ['.claude/certificates', 'certs-link', '.env', certs]) expect(await searchFilesTool.execute({ path, query: 'hunter2' }, ctx()), path).toMatchObject({ error: true, code: 'secret_file' });
  });

  it('still names a secret file in a listing and a search by name, but never what the certificates folder holds', async () => {
    const root = (await listDirTool.execute({}, ctx())) as { entries: { name: string }[] };
    expect(root.entries.map((e) => e.name)).toEqual(expect.arrayContaining(['.env', '.env.example']));
    expect(((await listDirTool.execute({ path: '.claude' }, ctx())) as { entries: { name: string }[] }).entries.map((e) => e.name)).toEqual(['certificates']);
    for (const path of ['.claude/certificates', 'certs-link']) expect(await listDirTool.execute({ path }, ctx())).toMatchObject({ error: true, code: 'secret_file' });
    const named = (await searchFilesTool.execute({ glob: '**/*' }, ctx())) as { matches: { path: string }[] };
    expect(named.matches.map((m) => m.path)).toContain('.env');
    expect(JSON.stringify(named)).not.toContain('k.pem');
  });

  it('refuses everything in a folder that is itself inside the certificates folder', async () => {
    for (const c of [ctx({ workspaceRoot: certs }), ctx({ workspaceRoot: outside, folders: [{ root: certs, access: 'readwrite' }] })]) {
      const at = c.workspaceRoot === certs ? '' : certs;
      expect(await readFileTool.execute({ path: join(at, 'k.pem') }, c)).toMatchObject({ code: 'secret_file' });
      expect(await listDirTool.execute({ path: at || '.' }, c)).toMatchObject({ code: 'secret_file' });
      expect(await searchFilesTool.execute({ path: at || '.', query: 'hunter2' }, c)).toMatchObject({ code: 'secret_file' });
    }
  });

  it('works as before in a worktree under .claude, and in a folder whose own name is a short one', async () => {
    for (const root of [join(ws, '.claude', 'worktrees', 'w'), join(base, 'RUNNER~1')]) {
      mkdirSync(root, { recursive: true });
      const c = ctx({ workspaceRoot: root });
      // A `~1` name counts as a possible setup file, so the broker asks about it as one.
      expect(await writeFileTool.execute({ path: 'src/my-long-name~1.txt', content: 'hello' }, { ...c, setupApproved: true })).toMatchObject({ bytesWritten: 5 });
      expect(await readFileTool.execute({ path: join(root, 'src', 'my-long-name~1.txt') }, c)).toMatchObject({ content: 'hello' });
      expect(await searchFilesTool.execute({ query: 'hello' }, c)).toMatchObject({ matches: [{ path: 'src/my-long-name~1.txt' }], skipped: [] });
    }
  });

  it("leaves the viewer's own open alone: the user may look at their file", async () => {
    const { handle } = await __testing.openVerified(ws, '.env', fsConstants.O_RDONLY);
    expect(await handle.readFile('utf8')).toContain(TOKEN);
    await handle.close();
  });
});
