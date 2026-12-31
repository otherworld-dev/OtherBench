import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import type { AppServer, StartAppServer } from '../src/app-server.js';

const FAKE = pathToFileURL(fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url))).href;

export interface FakeOptions {
  silent?: boolean;
  exitAtStart?: number;
  stderr?: string;
  pidFile?: string;
  /** Written in the same chunk as the answer to `initialize`. */
  afterInitialize?: string;
}

/** A start folder in which `node app-server` is the fake, and everything to clear up after a test. */
export class FakeCodex {
  readonly dir = mkdtempSync(join(tmpdir(), 'ob-codex-'));
  readonly home = join(this.dir, 'homes', 'c1');
  readonly pidFile = join(this.dir, 'pid');
  readonly servers: AppServer[] = [];
  readonly pids: number[] = [];

  constructor() {
    writeFileSync(join(this.dir, 'app-server'), `import(${JSON.stringify(FAKE)});\n`);
  }

  input(options: FakeOptions = {}, over: Partial<StartAppServer> = {}): StartAppServer {
    return { exe: process.execPath, cwd: this.dir, home: this.home, config: [], env: { FAKE_CODEX: JSON.stringify(options) }, version: '1.2.3', ...over };
  }

  pid(): number {
    const pid = Number(readFileSync(this.pidFile, 'utf8'));
    this.pids.push(pid);
    return pid;
  }

  async clean(): Promise<void> {
    await Promise.all(this.servers.map((s) => s.close()));
    // What a test left running on purpose, or because it failed. Windows won't remove a folder one of them is still in.
    for (const pid of this.pids.filter(isRunning)) process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(this.pids.filter(isRunning)).toEqual([]), 10_000);
    // Not rmSync, which gives up at once on a folder Windows still holds for a moment.
    await rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** One of the fake's own `test/*` requests, which the protocol's types don't have. */
export function ask<T = unknown>(server: AppServer, method: string, params: unknown = {}): Promise<T> {
  return (server.request as unknown as (method: string, params: unknown) => Promise<T>)(method, params);
}
