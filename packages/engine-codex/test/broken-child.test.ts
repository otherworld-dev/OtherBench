import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startAppServer } from '../src/app-server.js';

// Failures a real program can't be made to have on demand.
const spawned = vi.hoisted((): { next: unknown } => ({ next: null }));
vi.mock('node:child_process', async (original) => ({ ...(await original<typeof import('node:child_process')>()), spawn: () => spawned.next }));
vi.mock('@otherbench/tools/shell-tool.js', () => ({ terminate: async () => {} }));

const input = { exe: process.execPath, cwd: tmpdir(), home: tmpdir(), config: [], env: {}, version: '1' };
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a child that goes wrong', () => {
  it('one refused before it has any streams (too many open files) is a failed start', async () => {
    const child = new EventEmitter() as ChildProcess;
    spawned.next = child;
    // Once it is listened to, however long the start took to get there.
    child.once('newListener', () => setImmediate(() => child.emit('error', new Error('spawn EMFILE'))));
    await expect(startAppServer(input)).rejects.toThrow(/could not be started \(spawn EMFILE\)/);
  });

  it('requests fail when it stops reading but runs on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const child = Object.assign(new EventEmitter(), { pid: 987654, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => child.emit('exit', null) });
    spawned.next = child;
    child.stdin.once('data', () => child.stdout.write('{"id":1,"result":{}}\n'));
    const server = await startAppServer(input);
    const waiting = expect(server.request('model/list', {})).rejects.toThrow(/stopped reading/);
    child.stdin.destroy(new Error('EPIPE'));
    await waiting;
    expect(server.alive).toBe(false);
  });

  it('one that cannot be killed is given up on, and its id logged', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    spawned.next = Object.assign(new EventEmitter(), { pid: 987654, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const failed = expect(startAppServer({ ...input, startTimeoutMs: 1000 })).rejects.toThrow(/did not answer/);
    // The start makes its folder first, in real time.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
    await vi.advanceTimersByTimeAsync(30_000);
    await failed;
    expect(said.mock.calls.flat().join(' ')).toContain('987654');
  });
});
