/** `api.codex`: this machine's Codex program, and how each Codex connection is signed in (server/src/routes/codex.ts). */
import type { CodexInstallView, CodexSignedOut, CodexSignInStarted, CodexSignInView, CodexUsageView } from '@otherbench/core/types/codex.js';
import { post, request } from './http.js';

const signInPath = (connectionId: string): string => `/codex/sign-in/${encodeURIComponent(connectionId)}`;

export const codexApi = {
  install: () => request<CodexInstallView>('/codex/install'),
  startInstall: (folder: string) => post<CodexInstallView>('/codex/install', { folder }),
  removeInstall: () => request<CodexInstallView>('/codex/install', { method: 'DELETE' }),
  signIn: (connectionId: string) => request<CodexSignInView>(signInPath(connectionId)),
  startSignIn: (connectionId: string) => post<CodexSignInStarted>(signInPath(connectionId), {}),
  cancelSignIn: (connectionId: string) => request<void>(signInPath(connectionId), { method: 'DELETE' }),
  /** What is known of the plan's limits; it is kept from the replies, so asking costs nothing. */
  usage: (connectionId: string) => request<CodexUsageView>(`/codex/usage/${encodeURIComponent(connectionId)}`),
  signOut: (connectionId: string) => post<CodexSignedOut>(`/codex/sign-out/${encodeURIComponent(connectionId)}`, {}),
};
