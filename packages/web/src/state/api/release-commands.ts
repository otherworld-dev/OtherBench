/** `api.releaseCommands`: an app's release commands, saved and approved at this machine (docs/features/release-commands.md). */
import type { ReleaseCommand, ReleaseCommandPlace, ReleaseCommandPurpose } from '@otherbench/core/domain/release-commands.js';
import { request, post, patch, del } from './http.js';

/** A command as the server sends it: with the hash an approval is of, and whether it is approved as it is now. */
export type ReleaseCommandView = ReleaseCommand & { hash: string; approved: boolean };

export interface ReleaseCommandBody {
  name: string;
  purpose: ReleaseCommandPurpose;
  place: ReleaseCommandPlace;
  command: string;
  subfolder: string;
  timeoutMinutes: number;
  /** A check only: reported as not run, rather than stopping the release, when it can't run here. */
  optional: boolean;
  /** The emulator to start, for a command run on one; '' otherwise. */
  avd: string;
}

export const releaseCommandsApi = {
  list: (appId: string) => request<{ commands: ReleaseCommandView[] }>(`/release-commands?appId=${encodeURIComponent(appId)}`),
  create: (appId: string, body: ReleaseCommandBody) => post<{ command: ReleaseCommandView }>('/release-commands', { appId, ...body }),
  update: (id: string, body: Partial<ReleaseCommandBody>) => patch<{ command: ReleaseCommandView }>(`/release-commands/${id}`, body),
  /** Approves exactly what the page showed: a 409 if it changed since. */
  approve: (id: string, hash: string) => post<{ command: ReleaseCommandView }>(`/release-commands/${id}/approve`, { hash }),
  remove: (id: string) => del(`/release-commands/${id}`),
};
