import type { AuditRepo, EngineSessionStore } from '@otherbench/core/ports/store.js';
import type { ReplySetupWatch } from '@otherbench/core/ports/setup-watch.js';
import type { ToolProvider } from '@otherbench/core/ports/tool-provider.js';
import type { startAppServer } from './app-server.js';
import type { TokenSource } from './hook-server.js';

/** What the engine needs of the server. */
export interface CodexEngineDeps {
  /** codex.exe, by full path. Throws, in words for the user, when it isn't installed. */
  exe(): Promise<string>;
  /** A connection's CODEX_HOME: a folder of its own, by full path. Codex keeps its threads there. */
  home(connectionId: string): string;
  /** Which account a connection is signed in to. A process is never used for another. */
  account(connectionId: string): string;
  tokens: TokenSource;
  /** Whether a connection runs on an API key, not a ChatGPT plan. Only then may Codex search the web. Without it, never. */
  usesKey?(connectionId: string): boolean;
  /** hook-program.js, by full path. */
  hookProgram: string;
  approvals: Pick<ToolProvider, 'requestApproval'>;
  audit: Pick<AuditRepo, 'create'>;
  /** The chat's own switches as they are now, or null when it is gone. Without it, Auto stays as the request has it. */
  chatSettings?(chatId: string): { autoMode: boolean } | null;
  /** Which replies each thread holds. Without it, a chat that comes back from another engine always starts a fresh thread. */
  sessions?: EngineSessionStore;
  /** Looks at the files that set up AIs before and after a reply that runs a command. */
  setupWatch?: Pick<ReplySetupWatch, 'beforeShell' | 'afterShell'>;
  /** Folders no command may read: OtherBench's data folder, with the Codex homes in it. */
  secretFolders: readonly string[];
  /** An empty folder of a chat's own that exists, always the same one: where a chat with no folder runs. Not in the temp folder. */
  scratchFolder(chatId: string): string;
  /** OtherBench's. */
  version: string;
  /** More for Codex's environment, a proxy say. Never a sign-in. */
  env?: () => Record<string, string>;
  idleMs?: number;
  maxLive?: number;
  /** Another way to start Codex. The server keeps hold of each process with it until that is gone (server/src/codex/host.ts). */
  startServer?: typeof startAppServer;
  waits?: Partial<Waits>;
}

export interface Waits {
  /** For Codex to say whether its sandbox works, to open a new thread, and to begin a turn. After that the process is closed. */
  answerMs: number;
  /** For Codex to open an earlier thread again, which takes longer the longer it is. After that the process is closed. */
  resumeMs: number;
  /** For everything a stopped reply left to end, and for the terminals of one that ended by itself. After that the process is closed. */
  cleanMs: number;
  /** For the results of calls still running when a reply ends by itself. */
  resultsMs: number;
  /** For Codex to end the turn it planned in by itself once its plan is approved. */
  planMs: number;
}

export const WAITS: Waits = { answerMs: 60_000, resumeMs: 180_000, cleanMs: 5_000, resultsMs: 2_000, planMs: 20_000 };
