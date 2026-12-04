import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { ExecutableNotFoundError, resolveExecutable } from '../../src/mcp/spawn.js';

// This whole suite is the "Windows trap" regression test the task explicitly
// requires: `spawn('npx', ..., { shell: false })` fails with ENOENT on
// Windows because `npx` is really `npx.cmd`/`npx.exe` on PATH, and
// `CreateProcess` (unlike `cmd.exe`) never consults PATHEXT itself. It can
// only genuinely fail (rather than vacuously pass) when actually run on
// Windows -- gated below, not skipped on this dev box, since we ARE on
// Windows here.
describe('resolveExecutable', () => {
  describe('non-Windows platforms', () => {
    it('returns the bare command unchanged -- POSIX PATH search has no PATHEXT ambiguity to resolve', () => {
      expect(resolveExecutable('npx', { platform: 'linux' })).toBe('npx');
      expect(resolveExecutable('uvx', { platform: 'darwin' })).toBe('uvx');
    });
  });

  describe('any platform', () => {
    it('returns an already-path-shaped command unchanged, without searching for it', () => {
      expect(resolveExecutable('./local/npx', { platform: 'win32' })).toBe('./local/npx');
      expect(resolveExecutable('C:\\tools\\npx.cmd', { platform: 'win32' })).toBe('C:\\tools\\npx.cmd');
    });
  });

  // Deliberately does NOT depend on `npx`/`uvx` actually being installed on
  // whatever box runs this suite -- a synthetic PATH with hand-built
  // `.cmd`/`.exe` shims makes the assertion on the *resolved extension*
  // deterministic regardless of this machine's toolchain. Only runs its
  // real assertions on win32 (the one platform this code path can execute
  // on at all); everywhere else this is a
  // structural no-op so `npm test` still passes cross-platform in CI.
  (process.platform === 'win32' ? describe : describe.skip)('on Windows, against a synthetic PATH', () => {
    let dir: string;
    let originalPath: string | undefined;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'otherbench-spawn-test-'));
      writeFileSync(join(dir, 'otherbench-fixture-cmd.cmd'), '@echo off\r\necho hi\r\n');
      writeFileSync(join(dir, 'otherbench-fixture-exe.exe'), Buffer.from([0x4d, 0x5a])); // MZ header stub -- never executed, only resolved
      try {
        chmodSync(join(dir, 'otherbench-fixture-cmd.cmd'), 0o755);
        chmodSync(join(dir, 'otherbench-fixture-exe.exe'), 0o755);
      } catch {
        /* mode bits are a no-op on Windows anyway */
      }
      originalPath = process.env['PATH'];
      process.env['PATH'] = `${dir}${delimiter}${originalPath ?? ''}`;
    });

    afterEach(() => {
      process.env['PATH'] = originalPath;
      rmSync(dir, { recursive: true, force: true });
    });

    it('resolves an npm-style launcher (bare name -> real .cmd shim), exactly the npx case', () => {
      const resolved = resolveExecutable('otherbench-fixture-cmd');
      expect(resolved.toLowerCase()).toContain('otherbench-fixture-cmd.cmd');
      expect(resolved).toMatch(/^[A-Za-z]:[\\/]/); // absolute -- the whole point, so a later shell:false spawn can find it
    });

    it('resolves a uv-style launcher (bare name -> real .exe binary), exactly the uvx case', () => {
      const resolved = resolveExecutable('otherbench-fixture-exe');
      expect(resolved.toLowerCase()).toContain('otherbench-fixture-exe.exe');
      expect(resolved).toMatch(/^[A-Za-z]:[\\/]/);
    });

    it('throws ExecutableNotFoundError (not ENOENT from a downstream spawn) for a command missing from PATH', () => {
      expect(() => resolveExecutable('otherbench-fixture-does-not-exist-anywhere')).toThrow(ExecutableNotFoundError);
    });
  });
  (process.platform === 'win32' ? describe : describe.skip)('what it finds', () => {
    let tmp: string;
    const make = (...parts: string[]): string => {
      const file = join(tmp, ...parts);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, 'x');
      return file;
    };
    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'otherbench-find-'));
    });
    afterEach(() => rmSync(tmp, { recursive: true, force: true }));
    const find = (command: string, path: string[], extra: NodeJS.ProcessEnv = {}): string => resolveExecutable(command, { platform: 'win32', env: { Path: path.join(';'), ...extra } });

    it("keeps PATH's order, then PATHEXT's", () => {
      const a = make('a', 'tool.cmd');
      const b = make('b', 'tool.exe');
      expect(find('tool', [join(tmp, 'a'), join(tmp, 'b')])).toBe(a);
      expect(find('tool', [join(tmp, 'b'), join(tmp, 'a')])).toBe(b);
      const exe = make('a', 'tool.exe');
      expect(find('tool', [join(tmp, 'a')])).toBe(exe);
      expect(find('tool', [join(tmp, 'a')], { PATHEXT: '.CMD;.EXE' })).toBe(a);
    });

    it('takes a name with its ending or a dot in it, and never the file with no ending that npm puts beside its .cmd', () => {
      make('a', 'npx');
      const cmd = make('a', 'npx.cmd');
      const dotted = make('a', 'python3.11.exe');
      const dir = [join(tmp, 'a')];
      expect(find('npx', dir)).toBe(cmd);
      expect(find('npx.cmd', dir)).toBe(cmd);
      expect(find('NPX', dir).toLowerCase()).toBe(cmd.toLowerCase());
      expect(find('python3.11', dir)).toBe(dotted);
      make('a', 'only');
      for (const none of ['only', '', ' ', '.', '..', 'C:npx', 'np?', 'npx*', 'a\0b']) expect(() => find(none, dir), JSON.stringify(none)).toThrow(ExecutableNotFoundError);
      mkdirSync(join(tmp, 'a', 'folder.exe'));
      expect(() => find('folder', dir)).toThrow(ExecutableNotFoundError);
    });

    it('looks only in full paths on PATH, quoted or with a missing folder among them', () => {
      const file = make('with space', 'tool.exe');
      expect(find('tool', ['', '.', '..', 'rel', '\\rooted', 'C:', 'C:rel', join(tmp, 'gone'), `"${join(tmp, 'with space')}"`])).toBe(file);
      expect(() => find('tool', [])).toThrow(ExecutableNotFoundError);
      expect(() => resolveExecutable('tool', { platform: 'win32', env: {} })).toThrow(ExecutableNotFoundError);
    });

    it('finds a Windows Store program, which can be run but not looked into', () => {
      const apps = join(process.env['LOCALAPPDATA'] ?? '', 'Microsoft', 'WindowsApps');
      if (!existsSync(apps)) return;
      let listed = '';
      try {
        listed = execFileSync(join(process.env['SystemRoot']!, 'System32', 'where.exe'), ['/r', apps, 'winget.exe'], { encoding: 'utf8', stdio: 'pipe' });
      } catch {
        return;
      }
      if (listed.trim() === '') return;
      expect(find('winget', [apps]).toLowerCase()).toBe(join(apps, 'winget.exe').toLowerCase());
    });

    it('never takes, or starts, what is planted in the working folder', () => {
      const planted = join(tmp, 'planted');
      mkdirSync(planted);
      const good = make('good', 'git.exe');
      const hostname = join(process.env['SystemRoot']!, 'System32', 'hostname.exe');
      for (const name of ['git.exe', 'git.cmd', 'where.exe', 'where.cmd', 'gh.exe']) copyFileSync(hostname, join(planted, name));
      const cwd = process.cwd();
      const kept = process.env['NoDefaultCurrentDirectoryInExePath'];
      try {
        // Set, Windows would not look there, and this would prove less.
        delete process.env['NoDefaultCurrentDirectoryInExePath'];
        process.chdir(planted);
        expect(spawnSync('where', ['git'], { encoding: 'utf8' }).stdout.toLowerCase(), 'the bare name runs the planted one').not.toContain('git.exe');
        const path = ['', '.', 'planted', '..\\planted', join(tmp, 'good')];
        expect(find('git', path)).toBe(good);
        expect(() => find('gh', path)).toThrow(ExecutableNotFoundError);
        for (const name of ['git', 'where']) expect(resolveExecutable(name).toLowerCase().startsWith(tmp.toLowerCase()), name).toBe(false);
      } finally {
        process.chdir(cwd);
        if (kept !== undefined) process.env['NoDefaultCurrentDirectoryInExePath'] = kept;
      }
    });
  });
});
