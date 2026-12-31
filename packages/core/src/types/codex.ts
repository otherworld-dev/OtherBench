/** What `/api/codex` answers (server/src/routes/codex.ts), typed once for the server that sends it and the web app that shows it. */

import type { PlanUsage } from './usage.js';

/** The Codex program on this machine. */
export type CodexInstall =
  | { state: 'missing' }
  | { state: 'installing'; percent: number }
  | { state: 'ready'; exe: string }
  | { state: 'wrong_version'; found: string }
  | { state: 'failed'; reason: string }
  | { state: 'unsupported'; reason: string };

export interface CodexInstallView {
  version: string;
  downloadMb: number;
  unpackedMb: number;
  licence: string;
  /** Where the last install that worked went. Null until one has. */
  folder: string | null;
  /** Where the install under way goes, or the one that just failed was to go. Null otherwise, and after a restart. */
  triedFolder: string | null;
  install: CodexInstall;
  /** Why the last try failed, in words, also when another copy is still there. */
  lastFailure: string | null;
  /** Only in the desktop app's own window, at this machine. */
  canChange: boolean;
}

/** How a connection is signed in. */
export type CodexAccount = { via: 'plan'; email: string | null } | { via: 'api_key' } | { via: 'none' } | { via: 'expired' };

export interface CodexSignInView {
  account: CodexAccount;
  /** A sign-in is under way in the browser. */
  waiting: boolean;
  /** Why the last sign-in or sign-out didn't work, in words. */
  problem: string | null;
  canChange: boolean;
}

/** The address to open in the system's browser. It holds no token. */
export interface CodexSignInStarted {
  url: string;
}

/** `usage` is what Codex last told of the plan. `seeAt` is where to look it up, for a connection signed in with a ChatGPT plan. */
export interface CodexUsageView {
  usage: PlanUsage | null;
  seeAt: string | null;
}

/** `revoked`: whether OpenAI confirmed it. */
export interface CodexSignedOut {
  revoked: boolean;
}
