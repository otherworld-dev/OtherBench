import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/code/process.js';
import { closeLeftEmulators, withEmulator, type EmulatorHost } from '../../src/release/emulator.js';

const exe = (n: string): string => (process.platform === 'win32' ? `${n}.exe` : n);
let tmp: string;
let sdk: string;
let avds: string;
let state: string;
let calls: string[];
let host: EmulatorHost;
let busy: Set<number>;
let bootAfter: number;
let exitsOnKill: boolean;
let exitEarly: boolean;
let alive: boolean;
let resolveExit: () => void;

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false });

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ob-emulator-'));
  sdk = join(tmp, 'sdk');
  avds = join(tmp, 'avd');
  mkdirSync(join(sdk, 'emulator'), { recursive: true });
  mkdirSync(join(sdk, 'platform-tools'), { recursive: true });
  mkdirSync(avds);
  writeFileSync(join(sdk, 'emulator', exe('emulator')), '');
  writeFileSync(join(sdk, 'platform-tools', exe('adb')), '');
  writeFileSync(join(avds, 'Test_AVD.ini'), 'path=x\n');
  state = join(tmp, 'emulators.json');
  calls = [];
  busy = new Set();
  bootAfter = 2;
  exitsOnKill = true;
  exitEarly = false;
  alive = false;
  let polls = 0;
  let clock = 0;
  host = {
    sdkRoot: () => sdk,
    avdHome: () => avds,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    portFree: async (p) => !busy.has(p),
    start: (file, args) => {
      calls.push(`start ${file.endsWith(exe('emulator'))} ${args.join(' ')}`);
      alive = !exitEarly;
      const exited = new Promise<void>((r) => (resolveExit = r));
      if (exitEarly) resolveExit();
      return { pid: 4242, exited, hasExited: () => !alive };
    },
    run: async (file, args) => {
      calls.push(`adb ${args.join(' ')}`);
      if (args.includes('getprop')) return ok(++polls >= bootAfter ? '1\n' : '\n');
      if (args.includes('emu') && exitsOnKill) {
        alive = false;
        resolveExit();
      }
      return ok();
    },
    kill: async (pid) => {
      calls.push(`kill ${pid}`);
      alive = false;
      resolveExit();
    },
    isEmulator: async () => true,
  };
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));
const signal = new AbortController().signal;

describe('an emulator for a release check', () => {
  it('starts the AVD headless, read-only, on a free port of its own, waits for the boot, and closes it after', async () => {
    busy.add(5683);
    const out = await withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal }, async (serial) => {
      calls.push(`use ${serial}`);
      expect(JSON.parse(readFileSync(state, 'utf8'))).toHaveLength(1);
      return 'passed';
    });
    expect(out).toEqual({ started: true, value: 'passed' });
    expect(calls).toEqual([
      'start true -avd Test_AVD -port 5684 -no-window -no-audio -no-boot-anim -no-snapshot -read-only',
      'adb -s emulator-5684 shell getprop sys.boot_completed',
      'adb -s emulator-5684 shell getprop sys.boot_completed',
      'use emulator-5684',
      'adb -s emulator-5684 emu kill',
    ]);
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual([]);
  });

  it('closes it however the check ends: failed, thrown, or not closing when asked', async () => {
    await expect(withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal }, async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(calls.at(-1)).toBe('adb -s emulator-5682 emu kill');
    exitsOnKill = false;
    calls = [];
    await withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal }, async () => 'x');
    expect(calls.slice(-2)).toEqual(['adb -s emulator-5682 emu kill', 'kill 4242']);
  });

  it('is stopped, and closed, when the release is stopped while it boots', async () => {
    bootAfter = 1000;
    const ctl = new AbortController();
    host.sleep = async () => ctl.abort();
    const out = await withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal: ctl.signal }, async () => 'never');
    expect(out).toEqual({ started: false, unavailable: false, summary: 'It was stopped.' });
    expect(calls.at(-1)).toBe('adb -s emulator-5682 emu kill');
  });

  it('is unavailable without an SDK, the AVD, a free port or a boot, and starts nothing it cannot use', async () => {
    const use = async () => 'never';
    expect(await withEmulator({ host: { ...host, sdkRoot: () => null }, stateFile: state, avd: 'Test_AVD', signal }, use)).toMatchObject({ started: false, unavailable: true, summary: expect.stringContaining('No Android SDK') });
    expect(await withEmulator({ host, stateFile: state, avd: 'Other_AVD', signal }, use)).toMatchObject({ started: false, unavailable: true, summary: expect.stringContaining('no emulator (AVD) named') });
    expect(await withEmulator({ host, stateFile: state, avd: '../x', signal }, use)).toMatchObject({ started: false, unavailable: true });
    for (let p = 5682; p <= 5700; p++) busy.add(p);
    expect(await withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal }, use)).toMatchObject({ started: false, unavailable: true, summary: expect.stringContaining('No port') });
    expect(calls).toEqual([]);
    busy.clear();
    bootAfter = 1e9;
    expect(await withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal, bootMs: 10_000 }, use)).toMatchObject({ started: false, unavailable: true, summary: expect.stringContaining("didn't finish starting") });
    expect(calls.at(-1)).toBe('adb -s emulator-5682 emu kill');
    exitEarly = true;
    expect(await withEmulator({ host, stateFile: state, avd: 'Test_AVD', signal }, use)).toMatchObject({ started: false, unavailable: true, summary: expect.stringContaining('stopped before') });
  });

  it('closes one left by a crash at the next start, by its port, and kills its process only if it is still an emulator', async () => {
    writeFileSync(state, JSON.stringify([{ port: 5686, pid: 777, avd: 'Test_AVD', at: 1 }, { port: 5554, pid: 1, avd: 'Theirs', at: 1 }]));
    expect(await closeLeftEmulators(host, state)).toBe(1);
    expect(calls).toEqual(['adb -s emulator-5686 emu kill', 'kill 777']);
    expect(JSON.parse(readFileSync(state, 'utf8'))).toEqual([]);
    writeFileSync(state, JSON.stringify([{ port: 5686, pid: 777, avd: 'Test_AVD', at: 1 }]));
    calls = [];
    await closeLeftEmulators({ ...host, isEmulator: async () => false }, state);
    expect(calls).toEqual(['adb -s emulator-5686 emu kill']);
  });
});
