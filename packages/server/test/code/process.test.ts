import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runProcess } from '../../src/code/process.js';

describe('runProcess', () => {
  it("stops what runs too long, whatever taskkill is in the server's folder", { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'otherbench-process-'));
    const cwd = process.cwd();
    const kept = process.env['NoDefaultCurrentDirectoryInExePath'];
    try {
      // Set, Windows would not look in the folder, and this would prove nothing.
      delete process.env['NoDefaultCurrentDirectoryInExePath'];
      if (process.platform === 'win32') copyFileSync(join(process.env['SystemRoot']!, 'System32', 'hostname.exe'), join(dir, 'taskkill.exe'));
      process.chdir(dir);
      const started = Date.now();
      const r = await runProcess(process.execPath, ['-e', 'setTimeout(()=>{},25000)'], { cwd, timeoutMs: 500 });
      expect(r.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(20_000);
    } finally {
      process.chdir(cwd);
      if (kept !== undefined) process.env['NoDefaultCurrentDirectoryInExePath'] = kept;
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        // Windows can hold a program's file a while after it has run; what is left is in the temporary folder.
      }
    }
  });
});
