export interface FakeCodexNote {
  started?: { pid: number; cwd: string; home: string; env: string[]; settings: string[] };
  request?: { method: string; params: Record<string, unknown> };
  hook?: { command: string; code: number | null; deny: string | null };
  signIn?: { code: number | null; given: boolean };
}
export function installFakeCodex(folder: string, codex: { version: string; integrity: string }): string;
export function fakeCodexStartsIn(cwd: string, log: string): void;
export function readFakeCodex(log: string): FakeCodexNote[];
