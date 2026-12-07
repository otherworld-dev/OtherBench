import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { withoutServerSecrets } from '@otherbench/core/domain/child-env.js';
import { AVD_NAME } from '@otherbench/core/domain/release-commands.js';
import { systemProgram } from '@otherbench/tools/system-program.js';
import type { runProcess } from '../code/process.js';

/**
 * An Android emulator for a release check (docs/features/release-commands.md, "Checks on an emulator"). OtherBench
 * starts the command's AVD itself, by the SDK's own programs at their full paths: headless, on a port of its own (never
 * one in use, and out of the range Android Studio uses), read-only and from a cold boot, so it changes nothing of the AVD
 * and can run beside one the user has open. It waits for the boot, runs the check with `ANDROID_SERIAL` set to it, and
 * closes it after, whatever happened: passed, failed, timed out or stopped. One started before OtherBench stopped part-way
 * is written down, and closed the next time the releaser starts.
 */

export const EMULATOR_PORTS = { first: 5682, last: 5700 } as const;
export const BOOT_MS = 5 * 60_000;
const CLOSE_MS = 20_000;
const POLL_MS = 2_000;

export interface EmulatorProcess {
  pid: number | null;
  /** Settles when it has exited. */
  exited: Promise<void>;
  hasExited(): boolean;
}

/** What the emulator code uses of this machine; tests pass their own. */
export interface EmulatorHost {
  /** The Android SDK's folder, or null when none is found. */
  sdkRoot(): string | null;
  /** Where the AVDs are. */
  avdHome(): string;
  start(file: string, args: string[]): EmulatorProcess;
  run: typeof runProcess;
  portFree(port: number): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Kills a process and what it started. */
  kill(pid: number): Promise<void>;
  /** Whether a process is still an emulator (its program's name), before one left from a crash is killed by its id. */
  isEmulator(pid: number): Promise<boolean>;
}

type Started<R> = { started: true; value: R } | { started: false; unavailable: boolean; summary: string };
interface Record_ {
  port: number;
  pid: number | null;
  avd: string;
  at: number;
}

const exe = (name: string): string => (process.platform === 'win32' ? `${name}.exe` : name);
const isFile = (p: string): boolean => {
  try {
    return isAbsolute(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The SDK's emulator and adb, by full path, or why not. */
function programs(host: EmulatorHost): { emulator: string; adb: string } | string {
  const sdk = host.sdkRoot();
  if (!sdk) return 'No Android SDK was found on this machine (ANDROID_HOME, ANDROID_SDK_ROOT or where Android Studio puts it).';
  const emulator = join(sdk, 'emulator', exe('emulator'));
  const adb = join(sdk, 'platform-tools', exe('adb'));
  if (!isFile(emulator)) return "The Android SDK has no emulator (install it in Android Studio's SDK Manager).";
  if (!isFile(adb)) return "The Android SDK has no adb (install Platform-Tools in Android Studio's SDK Manager).";
  return { emulator, adb };
}

function readRecords(file: string): Record_[] {
  try {
    const list = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(list)) return [];
    return list.filter((r): r is Record_ => typeof r === 'object' && r !== null && Number.isInteger((r as Record_).port) && (r as Record_).port >= EMULATOR_PORTS.first && (r as Record_).port <= EMULATOR_PORTS.last).slice(0, 20);
  } catch {
    return [];
  }
}
const writeRecords = (file: string, list: Record_[]): void => writeFileSync(file, JSON.stringify(list.slice(-20)));

/**
 * Starts the AVD, waits for its boot, gives `use` its serial, and closes it after, always. Not started (no SDK, no such
 * AVD, no free port, no boot): `unavailable`, which an optional check may be passed over for, except when it was stopped.
 */
export async function withEmulator<R>(o: { host: EmulatorHost; stateFile: string; avd: string; signal: AbortSignal; bootMs?: number }, use: (serial: string) => Promise<R>): Promise<Started<R>> {
  const { host } = o;
  const no = (summary: string, unavailable = true): Started<R> => ({ started: false, unavailable, summary });
  if (o.signal.aborted) return no('It was stopped.', false);
  const found = programs(host);
  if (typeof found === 'string') return no(found);
  if (!AVD_NAME.test(o.avd) || !existsSync(join(host.avdHome(), `${o.avd}.ini`))) return no(`There is no emulator (AVD) named ${o.avd} on this machine.`);
  let port: number | null = null;
  for (let p = EMULATOR_PORTS.first; p < EMULATOR_PORTS.last; p += 2) {
    if ((await host.portFree(p)) && (await host.portFree(p + 1))) {
      port = p;
      break;
    }
  }
  if (port === null) return no(`No port from ${EMULATOR_PORTS.first} to ${EMULATOR_PORTS.last} was free for the emulator.`);
  const serial = `emulator-${port}`;
  const proc = host.start(found.emulator, ['-avd', o.avd, '-port', String(port), '-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-read-only']);
  const record: Record_ = { port, pid: proc.pid, avd: o.avd, at: host.now() };
  writeRecords(o.stateFile, [...readRecords(o.stateFile), record]);
  try {
    const boot = await waitForBoot(host, found.adb, serial, proc, o.signal, o.bootMs ?? BOOT_MS);
    if (boot !== null) return no(boot, !o.signal.aborted);
    return { started: true, value: await use(serial) };
  } finally {
    await close(host, found.adb, serial, proc);
    writeRecords(o.stateFile, readRecords(o.stateFile).filter((r) => !(r.port === record.port && r.at === record.at)));
  }
}

/** Null once booted, or why not. */
async function waitForBoot(host: EmulatorHost, adb: string, serial: string, proc: EmulatorProcess, signal: AbortSignal, bootMs: number): Promise<string | null> {
  const until = host.now() + bootMs;
  while (host.now() < until) {
    if (signal.aborted) return 'It was stopped.';
    if (proc.hasExited()) return 'The emulator stopped before it had started (is the AVD working, with the hypervisor it needs?).';
    try {
      const r = await host.run(adb, ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], { cwd: host.avdHome(), timeoutMs: 15_000, signal });
      if (r.code === 0 && r.stdout.trim() === '1') return null;
    } catch {
      // Not answering yet.
    }
    await host.sleep(POLL_MS);
  }
  return `The emulator didn't finish starting within ${Math.round(bootMs / 60_000)} minutes.`;
}

/** Asks it to close, then kills it and what it started if it hasn't. */
async function close(host: EmulatorHost, adb: string, serial: string, proc: EmulatorProcess): Promise<void> {
  if (proc.hasExited()) return;
  try {
    await host.run(adb, ['-s', serial, 'emu', 'kill'], { cwd: host.avdHome(), timeoutMs: 15_000 });
  } catch {
    // Killed below.
  }
  const gone = await Promise.race([proc.exited.then(() => true), host.sleep(CLOSE_MS).then(() => false)]);
  if (!gone && proc.pid !== null) await host.kill(proc.pid);
}

/** Emulators a release started before OtherBench stopped part-way: closed, by their port, and their process if it is still one. */
export async function closeLeftEmulators(host: EmulatorHost, stateFile: string): Promise<number> {
  const left = readRecords(stateFile);
  if (left.length === 0) return 0;
  const found = programs(host);
  for (const r of left) {
    if (typeof found !== 'string') {
      try {
        await host.run(found.adb, ['-s', `emulator-${r.port}`, 'emu', 'kill'], { cwd: host.avdHome(), timeoutMs: 15_000 });
      } catch {
        // Not there.
      }
    }
    if (r.pid !== null && (await host.isEmulator(r.pid))) await host.kill(r.pid);
  }
  writeRecords(stateFile, []);
  return left.length;
}

// ---------------------------------------------------------------- this machine

/** The Android SDK where Android Studio and its tools look: ANDROID_HOME, ANDROID_SDK_ROOT, then the usual folder. */
export function androidSdkRoot(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const usual = process.platform === 'win32' ? (env['LOCALAPPDATA'] ? join(env['LOCALAPPDATA'], 'Android', 'Sdk') : null) : process.platform === 'darwin' ? join(home, 'Library', 'Android', 'sdk') : join(home, 'Android', 'Sdk');
  for (const dir of [env['ANDROID_HOME'], env['ANDROID_SDK_ROOT'], usual]) {
    if (!dir || !isAbsolute(dir)) continue;
    try {
      if (statSync(dir).isDirectory()) return dir;
    } catch {
      // Not there.
    }
  }
  return null;
}

/** Where the AVDs are: ANDROID_AVD_HOME, ANDROID_USER_HOME/avd, or ~/.android/avd. */
export function avdHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env['ANDROID_AVD_HOME'] && isAbsolute(env['ANDROID_AVD_HOME'])) return env['ANDROID_AVD_HOME'];
  if (env['ANDROID_USER_HOME'] && isAbsolute(env['ANDROID_USER_HOME'])) return join(env['ANDROID_USER_HOME'], 'avd');
  return join(home, '.android', 'avd');
}

export function machineEmulatorHost(run: typeof runProcess): EmulatorHost {
  return {
    sdkRoot: () => androidSdkRoot(),
    avdHome: () => avdHome(),
    run,
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    start(file, args) {
      const child = spawn(file, args, { cwd: join(file, '..'), env: withoutServerSecrets(process.env), shell: false, windowsHide: true, stdio: 'ignore' });
      let done = false;
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => ((done = true), resolve()));
        child.once('error', () => ((done = true), resolve()));
      });
      return { pid: child.pid ?? null, exited, hasExited: () => done };
    },
    portFree: (port) =>
      new Promise((resolve) => {
        const s = createServer();
        s.once('error', () => resolve(false));
        s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
      }),
    kill: (pid) =>
      new Promise((resolve) => {
        if (process.platform === 'win32') {
          execFile(systemProgram('taskkill.exe'), ['/pid', String(pid), '/t', '/f'], { windowsHide: true }, () => resolve());
          return;
        }
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone.
        }
        resolve();
      }),
    isEmulator: (pid) =>
      new Promise((resolve) => {
        if (process.platform !== 'win32') return resolve(false);
        execFile(systemProgram('tasklist.exe'), ['/fi', `PID eq ${pid}`, '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 10_000 }, (_err, out) => resolve(/^"(?:emulator|qemu-system-[A-Za-z0-9_-]{1,40})\.exe",/im.test(String(out ?? ''))));
      }),
  };
}
