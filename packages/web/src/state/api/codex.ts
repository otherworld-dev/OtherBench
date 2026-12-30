/** `api.codex`: this machine's Codex program, and how each Codex connection is signed in (server/src/routes/codex.ts). */
import { post, request } from './http.js';

export interface CodexInstallView {
  version: string;
  downloadMb: number;
  unpackedMb: number;
  licence: string;
  folder: string;
  install:
    | { state: 'missing' }
    | { state: 'installing'; percent: number }
    | { state: 'ready'; exe: string }
    | { state: 'wrong_version'; found: string }
    | { state: 'failed'; reason: string }
    | { state: 'unsupported'; reason: string };
  /** Why the last try failed, in words, when another copy is still there. */
  lastFailure: string | null;
  /** Only in the desktop app's own window, at this machine. */
  canChange: boolean;
}

export interface CodexSignInView {
  account: { via: 'plan'; email: string | null } | { via: 'api_key' } | { via: 'none' } | { via: 'expired' };
  /** A sign-in is under way in the browser. */
  waiting: boolean;
  /** Why the last sign-in or sign-out didn't work, in words. */
  problem: string | null;
  canChange: boolean;
}

const signInPath = (connectionId: string): string => `/codex/sign-in/${encodeURIComponent(connectionId)}`;

export const codexApi = {
  install: () => request<CodexInstallView>('/codex/install'),
  startInstall: (folder: string) => post<CodexInstallView>('/codex/install', { folder }),
  removeInstall: () => request<CodexInstallView>('/codex/install', { method: 'DELETE' }),
  signIn: (connectionId: string) => request<CodexSignInView>(signInPath(connectionId)),
  /** The address to open in the system's browser. */
  startSignIn: (connectionId: string) => post<{ url: string }>(signInPath(connectionId), {}),
  cancelSignIn: (connectionId: string) => request<void>(signInPath(connectionId), { method: 'DELETE' }),
  /** `revoked`: whether OpenAI confirmed it. */
  signOut: (connectionId: string) => post<{ revoked: boolean }>(`/codex/sign-out/${encodeURIComponent(connectionId)}`, {}),
};
