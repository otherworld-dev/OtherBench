import type { ToolContext } from './tool-provider.js';

/** A write to an AI's setup file that a person approved. */
export interface SetupWrite {
  /** Absolute, links resolved. */
  path: string;
  /** What the file held when only part of it was replaced; null when the approved call gave the whole content. */
  from: Uint8Array | null;
  bytes: Uint8Array;
}

/** What the tool provider tells the setup watch while an API reply runs (server shared/setup-replies.ts). */
export interface ReplySetupWatch {
  /** Called before each shell command of a reply runs: null to go ahead, or why it must not. Each null is followed by one `afterShell`. */
  beforeShell(ctx: ToolContext): Promise<string | null>;
  /** `leftRunning`: the command left a program running behind it. */
  afterShell(ctx: ToolContext, leftRunning?: boolean): void;
  /** An approved write is not a surprise. */
  approvedWrite(write: SetupWrite): void;
}
