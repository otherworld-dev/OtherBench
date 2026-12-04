import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import { runCommandTool } from '../src/shell-tool.js';
import { systemProgram, windowsFolder } from '../src/system-program.js';

(process.platform === 'win32' ? describe : describe.skip)("Windows' own programs", () => {
  let dir: string;
  let kept: string | undefined;
  let cwd: string;
  const ctx = (): ToolContext => ({ chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot: dir, signal: new AbortController().signal });
  const run = async (command: string, timeoutMs?: number): Promise<Record<string, unknown>> => (await runCommandTool.execute({ command, ...(timeoutMs ? { timeoutMs } : {}) }, ctx())) as Record<string, unknown>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'otherbench-system-'));
    // A harmless program under the names: it prints this machine's name and is gone.
    for (const name of ['cmd.exe', 'taskkill.exe']) copyFileSync(join(process.env['SystemRoot']!, 'System32', 'hostname.exe'), join(dir, name));
    // Set, Windows would not look in the folder, and this would prove nothing.
    kept = process.env['NoDefaultCurrentDirectoryInExePath'];
    delete process.env['NoDefaultCurrentDirectoryInExePath'];
    cwd = process.cwd();
  });
  afterEach(() => {
    process.chdir(cwd);
    if (kept !== undefined) process.env['NoDefaultCurrentDirectoryInExePath'] = kept;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // Windows can hold a program's file a while after it has run; what is left is in the temporary folder.
    }
  });

  it('are full paths that exist', () => {
    for (const name of ['cmd.exe', 'taskkill.exe'] as const) {
      expect(systemProgram(name)).toMatch(/^[A-Za-z]:\\.*\\System32\\/i);
      expect(existsSync(systemProgram(name))).toBe(true);
    }
  });

  it('come from no folder but a real Windows one', () => {
    const real = process.env['SystemRoot']!;
    expect(windowsFolder({ SystemRoot: real })).toBe(real);
    for (const bad of ['', 'Windows', '.', '\\Windows', '\\\\host\\share\\Windows', dir, `${real}\\..\\x`]) expect(windowsFolder({ SystemRoot: bad }), bad).toBe('C:\\Windows');
    expect(windowsFolder({ SystemRoot: dir, windir: real })).toBe(real);
    expect(windowsFolder({})).toBe('C:\\Windows');
  });

  it('run a command with the real cmd.exe, not one in the chat folder', async () => {
    expect(spawnSync('cmd.exe', ['/d', '/c', 'echo real'], { cwd: dir, encoding: 'utf8' }).stdout, 'the bare name runs the planted one').not.toContain('real');
    const before = process.env['SystemRoot'];
    try {
      process.env['SystemRoot'] = dir;
      expect(JSON.stringify(await run('echo real-%PATHEXT:~0,1%'))).toContain('real-.');
    } finally {
      process.env['SystemRoot'] = before;
    }
  });

  it('still let a command find a program in the chat folder by its bare name', async () => {
    writeFileSync(join(dir, 'gradlew.bat'), '@echo from-%~n0\r\n');
    mkdirSync(join(dir, 'sub'));
    expect(JSON.stringify(await run('gradlew'))).toContain('from-gradlew');
  });

  it("stop a command that runs too long, whatever taskkill is in the server's folder", { timeout: 60_000 }, async () => {
    process.chdir(dir);
    const script = join(dir, 'wait.js');
    writeFileSync(script, "require('fs').writeFileSync('pid', String(process.pid)); setTimeout(() => {}, 25000);");
    const out = await run(`"${process.execPath}" "${script}"`, 3000);
    expect(JSON.stringify(out)).toMatch(/timed|timeout/i);
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    const left = alive();
    if (left) process.kill(pid);
    expect(left).toBe(false);
  });
});
