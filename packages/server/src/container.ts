import type { GiteaService } from './code/gitea.js';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { engineOfMessage } from '@otherbench/core/domain/engine-traits.js';
import { claudeConfigDir } from '@otherbench/core/domain/claude-config-dir.js';
import { runArtifactCommand } from '@otherbench/core/domain/artifacts.js';
import { CHAT_STATUS_OFFERED } from '@otherbench/core/domain/chat-status-tool.js';
import { runRecallCommand } from '@otherbench/core/domain/recall.js';
import { ownFolderCheck } from '@otherbench/core/domain/own-folders.js';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import { reconcileInterruptedTurns } from '@otherbench/core/domain/reconcile.js';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import type { ChatEngine } from '@otherbench/core/ports/chat-engine.js';
import type { Sandbox } from '@otherbench/core/ports/sandbox.js';
import type { ComputerDriver } from '@otherbench/core/ports/computer.js';
import type { HostConfirm } from '@otherbench/core/ports/host-confirm.js';
import { MAIN_ACCOUNT } from '@otherbench/core/types/claude-accounts.js';
import type { SecretStore } from '@otherbench/core/ports/secret-store.js';
import type { Store } from '@otherbench/core/ports/store.js';
import type { ToolProvider } from '@otherbench/core/ports/tool-provider.js';
import { FakeComputerDriver } from '@otherbench/core/testing/fake-computer.js';
import { AiSdkChatEngine } from '@otherbench/engine-aisdk/engine.js';
import { ProviderRegistry } from '@otherbench/engine-aisdk/registry.js';
import { ClaudeCodeChatEngine, type QueryFn } from '@otherbench/engine-claude-code/engine.js';
import { sweepOrphanedBlobs } from '@otherbench/store-sqlite/blob-gc.js';
import { createBlobStore, resolveAttachmentsRoots, type BlobStore } from '@otherbench/store-sqlite/blob-store.js';
import { backupBeforeMigration } from '@otherbench/store-sqlite/backup.js';
import { openDatabase } from '@otherbench/store-sqlite/db.js';
import { runMigrations, SCHEMA_VERSION } from '@otherbench/store-sqlite/migrations/index.js';
import { createSecretStore } from '@otherbench/store-sqlite/secret-store.js';
import { SqliteStore } from '@otherbench/store-sqlite/store.js';
import { liveToolRisks } from '@otherbench/tools/artifact-tool.js';
import { ChromiumSessions } from '@otherbench/tools/browser/chromium.js';
import { BrowserManager } from '@otherbench/tools/browser/manager.js';
import { BrowserProfile } from '@otherbench/tools/browser/profile.js';
import { McpServerManager } from '@otherbench/tools/mcp/manager.js';
import { OtherBenchToolProvider } from '@otherbench/tools/provider.js';
import { cancelChatReplies, ComputerSessions, endSessionsLeftWithoutAReply, endSessionsOfChatsThatAreGone } from './computer/sessions.js';
import { acquireDbLock } from './db-lock.js';
import { ClaudeLoginRunner } from './claude-accounts/login.js';
import { ClaudeAccountService } from './claude-accounts/service.js';
import { HandoverService } from './handover/service.js';
import { attachAccountSwitcher } from './claude-accounts/switcher.js';
import type { BrowserPort } from './routes/browser.js';
import { endpointModelLister, RoutingChatEngine } from './engine-router.js';
import { ClaudeImportService } from './import/claude-import.js';
import { defaultCoworkRoot } from './import/cowork-reader.js';
import { GlobalMemoryService } from './memory/global.js';
import { MemoryServices } from './memory/index.js';
import { ProjectMemoryService } from './memory/service.js';
import { MemoryQueue } from './memory/shared.js';
import { AppNotesService } from './app-notes/service.js';
import { createPeerApp } from './peer/app.js';
import { startSyncLogSweep } from './sync-log-sweep.js';
import { DEFAULT_PEER_PORT } from './peer/client.js';
import { IdentityStore } from './peer/identity.js';
import { chatIsIdle, forwardedApi, PeerInfluence, peerComputerOffReason, RemoteRuns, settleRemoteRunsOnPeerEvents } from './peer/forward.js';
import { handleBackground } from './background.js';
import { closeEngineChatsThatAreGone, followChatSettings } from './engine-chats.js';
import { PeerService } from './peer/service.js';
import { Syncer } from './peer/syncer.js';
import { appDefaultProfileId, resolveProfile } from './profile-resolution.js';
import { createMediaHost } from './media.js';
import { createSandbox } from './sandbox.js';
import { CodexHost } from './codex/host.js';
import { CodexInstaller } from './codex/install.js';
import { CodexSignIn } from './codex/sign-in.js';
import { CodexTokens } from './codex/tokens.js';
import { subscribeAutoTitle } from './routes/chats.js';
import { ScheduleService } from './schedule/service.js';
import { ownSchedules } from './peer/schedules.js';
import { serverTimeZone } from './routes/schedules.js';
import { AppEventBus, announceMcpChanges, markUnreadOnFinish, withStoreEvents } from './stream/events.js';
import { StreamRegistry } from './stream/registry.js';
import type { StreamTimings } from './stream/sse.js';
import { backgroundBlocksSwitch } from './background-switch.js';
import { startTurn } from './turn-start.js';
import { TurnGate } from './turn-gate.js';
import { realFolderPath } from './real-folder.js';
import { ownFoldersOf } from './own-folders.js';
import { SetupReplies } from './shared/setup-replies.js';
import { overlaps, SetupWatchService } from './shared/setup-watch.js';
import { ChatSendService } from './chat-sends/service.js';
import { peerChatSendRemote } from './chat-sends/remote.js';
import { createAppChat } from './routes/chats.js';
import type { ChatMessenger } from '@otherbench/core/ports/chat-messenger.js';
import type { Context } from 'hono';
import { JobGit, OWN_JOB_BRANCH_PREFIX } from './jobs/git.js';
import { disposeAddons, loadAddons, type LoadedAddon } from './addons/loader.js';
import { makeAddonHost } from './addons/host.js';
import { createJobRunner, type JobRunner } from './jobs/runner.js';
import { createGuidedRunner, type GuidedRunner } from './guided/runner.js';
import { NotesService } from './notes/service.js';
import { runAbandonedAttachmentSweep, startAbandonedAttachmentSweep, type AbandonedSweeper } from './attachment-sweep.js';
import { workspaceResolver } from './workspace-view.js';
import type { GithubService } from './code/github.js';
import type { NextcloudClient, NextcloudConfig } from './nextcloud/client.js';
import { nextcloudOrThrow } from './nextcloud/config.js';
import { CodeRouteError } from './code/route-errors.js';
import { OverviewService } from './overview/service.js';
import { githubOf } from './routes/apps.js';
import { toolImageSaver } from './tool-images.js';
import { notesPlaces } from './shared/notes-home.js';
import { loadProjectFiles } from './shared/rules-loader.js';
import { createClaudeCopies, type ClaudeCopies } from './library/claude-copies-service.js';
import { createSkillLibrary } from './library/skills.js';
import type { SkillLibrary } from '@otherbench/core/domain/skills.js';
import { createSkillImport, type SkillImport } from './library/import.js';
import { createCommandLibrary, type CommandLibrary } from './library/commands.js';
import { createCommandShelf, type LibraryCommands } from './library/command-shelf.js';
import { createProjectTrust, type ProjectTrust } from './library/trust.js';
import { createTurnSkills } from './library/turn-skills.js';
import { killTree } from './terminal/kill-tree.js';
import { killTerminalsOfGoneApps, TerminalManager } from './terminal/manager.js';
import { loadNodePty } from './terminal/node-pty.js';
import type { DesktopDoor } from './remote/desktop-door.js';
import { detectShells, realShellProbe, type ShellOption } from './terminal/shells.js';

/** The wired-up dependency set every route handler is given. */
export interface Container {
  store: Store;
  secrets: SecretStore;
  engine: ChatEngine;
  registry: ProviderRegistry;
  /** The turn lifecycle state machine (packages/core/src/domain/turn.ts) -- one instance per server process, shared by every chat. */
  turnRunner: TurnRunner;
  /** Live/recently-completed SSE buffers, fed by `turnRunner`'s events -- see src/stream/registry.ts. */
  streamRegistry: StreamRegistry;
  /** Assembles fs/shell/MCP tools and gates every call behind `PermissionBroker` (task 26) -- shared by `turnRunner` (via `TurnRunnerOptions.toolProvider`) and routes/tools.ts (approval resolution, MCP refresh). */
  toolProvider: ToolProvider;
  /**
   * This machine's sandbox for profiles whose shell runs there (spec
   * 2026-10-12-sandbox-design). Always set by `createContainer`; optional so
   * route tests can build a Container without one.
   */
  sandbox?: Sandbox;
  /** Owns live MCP server connections; `toolProvider` reads its cached tools, routes/tools.ts calls `sync()` after any write to the `mcp_server` table. */
  mcpManager: McpServerManager;
  /**
   * Where Claude Code clean chats (no folder) run, one folder per chat
   * (spec 2026-10-11-claude-code-clean-chat-and-mcp-design §1): next to the
   * database, or a private temp folder for `:memory:`. Deleting a chat
   * removes its folder. Optional so hand-built test containers can leave it out.
   */
  claudeScratchRoot?: string;
  /** Content-addressed blob storage for attachments (task 21) -- `routes/attachments.ts` writes to it on upload; `TurnRunner`'s `loadAttachment` (wired below) reads from it to embed real bytes for a vision-capable model. */
  blobStore: BlobStore;
  /**
   * The memory summarisers, project (spec 2026-10-03-project-memory-design §2)
   * and global (spec 2026-10-08-global-memory-design §2): quiet timers, the
   * one update queue they share and their last failures. Always set by
   * `createContainer`; optional only so route tests that never touch memory
   * can build a Container without one.
   */
  memory?: MemoryServices;
  /** App notes (spec 2026-11-05-app-notes-design): filing facts and the Collectives copy. Optional like `memory`, for hand-built test containers. */
  appNotes?: AppNotesService;
  /**
   * Scheduled tasks (spec 2026-10-12-scheduled-tasks-design): runs due
   * schedules unattended. Always set by `createContainer`; optional so route
   * tests can build a Container without one.
   */
  schedules?: ScheduleService;
  /** Unattended job chats (docs/features/jobs.md): the one way a job chat is made. Always set by `createContainer`. */
  jobs?: JobRunner;
  /** Guided chats (docs/features/guided-chats.md). Set by `createContainer`. */
  guided?: GuidedRunner;
  /** Git for job folders, its branches under `prefix/` (docs/features/jobs.md). Always set by `createContainer`. */
  jobGitFor?: (branchPrefix: string) => JobGit;
  /** Add-ons found in `<data dir>/addons` (docs/features/addons.md), loaded or not. Set by `createContainer`. */
  addons?: LoadedAddon[];
  /** Whether a request came from this machine; set by `createApp`, which knows the mode and token. */
  atThisMachine?: (c: Context) => boolean;
  /** Remote access from the desktop app (`cli.ts` makes it for a loopback server that isn't itself a sign-in server). */
  remoteDoor?: DesktopDoor;
  /**
   * Messages sent while a reply runs (spec 2026-10-18-send-while-replying-design):
   * which path each takes, the waiting set, and what becomes of them. Always
   * set by `createContainer`; optional so route tests can build a Container
   * without one.
   */
  notes?: NotesService;
  /**
   * Chats that message each other (spec 2026-11-06-chat-to-chat-design): the
   * sends, their delivery and the sender's resume. Always set by
   * `createContainer`; optional so route tests can build a Container without one.
   */
  chatSends?: ChatSendService;
  /** Setup files a command changed, waiting for Keep or Undo (docs/features/setup-changes.md). */
  setupWatch?: SetupWatchService;
  /** The skills library. Always set by `createContainer`; optional so route tests can build a Container without one. */
  skills?: SkillsService;
  /** The commands library: this machine's and each project's. Set and optional as `skills` is. */
  commands?: CommandLibrary;
  /** This machine's own commands, to change. */
  commandShelf?: LibraryCommands;
  /** Claude Code's copies of the skills library: `sync()` after any change to it. Absent when `ContainerOptions.claudeConfigDir` isn't given. */
  claudeCopies?: ClaudeCopies;
  /**
   * Import from claude.ai (spec 2026-10-09-claude-import-design). Always set
   * by `createContainer`; optional so route tests can build a Container
   * without one.
   */
  claudeImport?: ClaudeImportService;
  /** This machine's Codex program (routes/codex.ts). Always set by `createContainer`. */
  codexInstaller?: CodexInstaller;
  /** Each Codex connection's ChatGPT sign-in, and the token it gives out. Always set by `createContainer`. */
  codexSignIn?: CodexSignIn;
  codexTokens?: CodexTokens;
  /** The Codex engine's processes and folders. Always set by `createContainer`. */
  codex?: CodexHost;
  /**
   * App-wide events behind `GET /api/events` (v2 plan, Task 34). Always set by
   * `createContainer`, whose store announces chat changes on it; optional
   * only so route tests can build a Container without one.
   */
  events?: AppEventBus;
  /**
   * The one answer to "is this chat busy", and where a chat is taken for a
   * turn being started (turn-gate.ts). Always set by `createContainer`;
   * optional only so route tests can build a Container without one.
   */
  turnGate?: TurnGate;
  /**
   * This machine's Claude account logins (spec 2026-10-28-claude-accounts-design):
   * which one each Claude Code turn runs on, and each one's plan usage. Always
   * set by `createContainer`; optional so route tests can build a Container
   * without one.
   */
  claudeAccounts?: ClaudeAccountService;
  /** Hands a big Claude Code chat over to a fresh chat (spec 2026-11-06-fresh-chat-handover-design). Always set by `createContainer`. */
  handover?: HandoverService;
  /** Signs those accounts in and out, and reads who is signed in, through the bundled Claude Code CLI. Always set by `createContainer`. */
  claudeLogin?: ClaudeLoginRunner;
  /** Whether a folder exists, for resolving chat folders; unset means the real disk. Tests set it. */
  pathExists?: (path: string) => boolean;
  /**
   * Lets a local folder be an app's git remote (spec 2026-12-08-git-tab-design), so a test can clone from a bare repo
   * it made. Tests only: nothing in `createContainer` or the CLI sets it, and a normal run refuses such a remote.
   */
  allowLocalRemotes?: boolean;
  /**
   * The Git tab's Gitea calls (code/gitea.ts). Unset means the real service over `fetch`; tests pass a fake so no test
   * ever reaches a server.
   */
  gitea?: GiteaService;
  /**
   * The Code tab's GitHub issues, through the machine's own `gh` (spec
   * 2026-10-20-code-tab-design). Unset means `githubService(ghRunner())`, the
   * real gh (routes/apps.ts); tests pass a fake so no test ever runs gh.
   */
  github?: GithubService;
  /**
   * Makes the client for the Deck, Wiki and Links tabs from this machine's
   * Nextcloud settings (nextcloud/config.ts). Unset means
   * `httpNextcloudClient(config)`, the real server; tests pass a fake so no
   * test ever reaches a Nextcloud.
   */
  nextcloud?: (config: NextcloudConfig) => NextcloudClient;
  /** Replies and approvals running on paired machines, for the calls this machine forwards (Task 52). */
  remoteRuns?: RemoteRuns;
  /** The chats a paired machine has put input into that may still reach a reply (computer use's start check). */
  peerInfluence?: PeerInfluence;
  /**
   * Paired machines and the peer listener (v2 plan, Tasks 46-47). Always set
   * by `createContainer`; optional so route tests can build a Container
   * without one.
   */
  peers?: PeerService;
  /** Keepalive and idle limits for streams; unset means the defaults in stream/sse.ts. */
  streamTimings?: StreamTimings;
  /**
   * The model's browsers (spec 2026-10-12-model-browser-design): always set
   * by `createContainer` (nothing launches until a call); optional so route
   * tests can leave it out or pass a fake.
   */
  browser?: BrowserPort;
  /**
   * Computer use (spec 2026-10-12-computer-use-design section 7): the
   * control sessions over the driver, which is the desktop shell's on
   * Windows and the fake one under OTHERBENCH_COMPUTER_FAKE_DRIVER=1 (tests only).
   * Absent when there is no driver, and then no profile is offered the
   * `computer` tool whatever it says.
   */
  computer?: ComputerSessions;
  /**
   * The desktop app's native yes/no question to the person at this machine (`settings.confirm` over the shell's
   * channel): only a desktop server has it. Turning on `peerComputerControl` needs its OK (routes/settings.ts).
   */
  hostConfirm?: HostConfirm;
  /**
   * The Code tab's terminals (spec 2026-10-21-code-terminal-design). Always set by `createContainer`; whether the
   * routes exist is app.ts's `terminals` option. Optional so route tests can leave it out or pass one with a fake PTY.
   */
  terminals?: TerminalManager;
  /** The Claude Code processes up now, for the memory log (memory-log.ts). Always set by `createContainer`. */
  claudeCounts?(): { processes: number; idle: number; tasks: number };
  codexCounts?(): { processes: number; idle: number };
  /**
   * The Overview (spec 2026-10-26-overview-design): checks GitHub and Deck
   * every 15 minutes and builds the Overview on request. Always set by
   * `createContainer`; optional so route tests can leave it out or pass a stub.
   */
  overview?: OverviewService;
  close(): void;
  /**
   * After close(): settles (never rejects) once the shutdown work close() starts without waiting has finished:
   * the sandbox closing its agents and unmounting its folders in the VM. Always set by `createContainer`.
   */
  settled?(): Promise<void>;
}

/** `OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS` (tests only): ports on 127.0.0.1 the model's browser may reach. */
export function loopbackPortsFromEnv(value: string | undefined): number[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s)) // decimal digits only: no 0x1F90, 1e3 or +80
    .map(Number)
    .filter((n) => n >= 1 && n <= 65535);
}

/**
 * The loopback ports the model's browser may reach (from
 * OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS) without OtherBench's own: its API and peer
 * listeners are never a test fixture, and the browser reaching them would be
 * the model driving OtherBench. `dropped` lists what was taken out.
 */
export function withoutOwnPorts(ports: readonly number[], own: readonly (number | undefined)[]): { ports: number[]; dropped: number[] } {
  const mine = new Set(own.filter((p): p is number => p !== undefined && p > 0));
  return { ports: ports.filter((p) => !mine.has(p)), dropped: ports.filter((p) => mine.has(p)) };
}

/** The skills library behind Settings, Skills (routes/library.ts). */
export interface SkillsService {
  library: SkillLibrary;
  imports: SkillImport;
  /** Which projects' own skills may be used. */
  trust: ProjectTrust;
  dataDir: string;
}

export interface ContainerOptions {
  dbPath: string;
  secretsPath: string;
  /** `OTHERBENCH_SECRETS_PASSPHRASE` as cli.ts read it before scrubbing the environment; unset or null uses the key file. */
  secretsPassphrase?: string | null;
  /** The port OtherBench's API listens on, when known (0 = any free port): never one the model's browser may reach. */
  apiPort?: number;
  /** The peer listener's port (default 4748; 0 = any free port). */
  peerPort?: number;
  /** Addresses the peer listener binds (default every interface). */
  peerHosts?: string[];
  /**
   * This machine's own Claude config folder, where Claude Code's copies of the skills library are kept; with it, those
   * of the other Claude accounts and of the projects allowed. Only cli.ts and tests of the copies give it. Without it,
   * or with a `:memory:` database, no Claude folder is ever written to.
   */
  claudeConfigDir?: string;
  /** Keepalive and idle limits for streams (defaults in stream/sse.ts); tests shorten them. */
  streamTimings?: StreamTimings;
  /** The port the API ends up on (cli.ts knows it after binding); the sandbox's self-test checks the VM can't reach it. */
  serverPort?: () => number | null;
  /** This build's version for paired machines. Defaults to `OTHERBENCH_APP_VERSION` (the desktop shell sets it), else the server package's. */
  appVersion?: string;
  /** The desktop shell's computer-use driver; cli.ts passes it only when the shell asked for the desktop channel. */
  computer?: ComputerDriver;
  /** The desktop shell's native yes/no question to the person here; cli.ts passes it with the desktop channel (the same driver). */
  hostConfirm?: HostConfirm;
}

export { realFolderPath };

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/** True if `path` exists (any type), false for ENOENT specifically. Used only for the one-time "does the legacy attachments directory still exist" startup check below. */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if (isEnoent(err)) return false;
    throw err;
  }
}

/**
 * Resolves the passphrase `EncryptedFileSecretStore` (packages/store-sqlite)
 * derives its AES-256-GCM key from.
 *
 * `OTHERBENCH_SECRETS_PASSPHRASE` wins if set -- an operator or the desktop shell
 * can supply and manage it explicitly. cli.ts reads it and deletes it from the
 * environment before anything is started (core/domain/child-env.ts), so it
 * arrives here as `given`, never from `process.env`. Otherwise a random 256-bit passphrase
 * is generated once and persisted next to the secrets file
 * (`<secretsPath>.key`, mode 0600 *on POSIX*; Node's `mode` option is a
 * documented no-op on Windows, whose ACL model `fs.chmod`/`fs.writeFile`'s
 * `mode` cannot express -- verified empirically on this machine, the
 * resulting file is 644-equivalent there. Stated here explicitly rather than
 * silently claimed as fact; see `EncryptedFileSecretStore`'s docstring in
 * secret-store.ts for the same caveat on the secrets file itself) so the
 * same key is reused across restarts without requiring OtherBench's single local
 * user to remember or type one anywhere -- `otherbench serve` has no
 * `--secrets-passphrase` flag in the brief, and the global constraint that
 * API keys must never sit in SQLite still needs *something* to key the
 * encrypted file with. This is a pragmatic default for a local, single-user
 * tool, not a substitute for a real secret manager; see
 * task-14-15-report.md for the full reasoning.
 *
 * Also worth being honest about: keeping this key file beside the ciphertext
 * it unlocks, under the same OS-user access boundary, adds no
 * confidentiality against anyone who can already read the encrypted secrets
 * file or the SQLite database on this machine -- whoever can read one can
 * read the other and decrypt everything. It only protects against casual
 * disclosure (e.g. the secrets file leaking on its own, without its key) and
 * backup/copy leakage where the key file is left behind by accident; it is
 * not a defense against local filesystem access.
 */
export async function resolveSecretsPassphrase(secretsPath: string, given?: string | null): Promise<string> {
  if (given) return given;

  const keyPath = `${secretsPath}.key`;
  try {
    const existing = await readFile(keyPath, 'utf8');
    return existing.trim();
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  const generated = randomBytes(32).toString('base64');
  await mkdir(dirname(keyPath), { recursive: true });
  // mode 0600 is honored on POSIX; a documented no-op on Windows -- see this
  // function's docstring above.
  await writeFile(keyPath, generated, { mode: 0o600 });
  return generated;
}

/**
 * Opens (migrating if needed) the real SQLite-backed `Container` the CLI
 * serves from, holding the database lock (db-lock.ts) for its whole life:
 * taken before anything reads the store -- in particular before
 * `reconcileInterruptedTurns` -- and released once `close()` has closed the
 * database (which, with an add-on to stop first, is after `close()` returns),
 * or straight away if startup fails part-way.
 */
/** Whether a chat with a reply or background work under way has a folder that is `folder`, or is around or in it. */
function replyIn(container: Container, folder: string): boolean {
  const { events, store } = container;
  const busy = new Set([...(events?.runningTurns() ?? []), ...(events?.backgroundChats() ?? [])].map((running) => running.chatId));
  const resolve = workspaceResolver(container);
  const real = realFolderPath(folder);
  return [...busy].some((id) => {
    const chat = store.chats.get(id);
    return [chat?.workspace ?? null, ...(chat?.folders ?? []).map((extra) => extra.workspace)].some((workspace) => {
      const found = resolve(workspace);
      return found.status === 'ok' && overlaps(realFolderPath(found.root), real);
    });
  });
}

/**
 * Whether Claude Code is at work on this machine, on any account: a chat's account can change while something it left
 * running goes on, so they aren't told apart. A reply on a paired machine reads that one's folders.
 */
function claudeReplyRunning({ events, store, remoteRuns }: Container): boolean {
  if ((events?.backgroundChats() ?? []).length > 0) return true;
  return (events?.runningTurns() ?? []).some(({ messageId }) => {
    if (remoteRuns?.messageNode(messageId) !== undefined) return false;
    const message = store.messages.get(messageId);
    return message !== undefined && message !== null && engineOfMessage(message, (id) => store.connections.get(id)?.kind ?? null) === 'claude_code';
  });
}

/** The desktop shell's version when it started this server; otherwise this package's (a checkout run). */
function appVersion(): string {
  const fromShell = process.env['OTHERBENCH_APP_VERSION'];
  if (fromShell) return fromShell;
  try {
    return (createRequire(import.meta.url)('../package.json') as { version: string }).version;
  } catch {
    // The bundled server has no package.json beside it; the shell always sets the variable there.
    return 'unknown';
  }
}

export async function createContainer(options: ContainerOptions): Promise<Container> {
  if (options.dbPath !== ':memory:') {
    await mkdir(dirname(options.dbPath), { recursive: true });
  }
  const lock = acquireDbLock(options.dbPath);
  try {
    // The lock goes when the database has closed, never before: another server let in while this one still has it
    // open would take its unfinished replies for abandoned ones (db-lock.ts).
    return await openContainer(options, () => lock?.release());
  } catch (err) {
    lock?.release();
    throw err;
  }
}

async function openContainer(options: ContainerOptions, onStoreClosed: () => void): Promise<Container> {
  const db = openDatabase(options.dbPath);
  // An update that brings a migration leaves the old database beside the new one (throws, so nothing migrates, if it can't).
  // A database from a newer build is refused by `runMigrations` (NewerDatabaseError), before anything is written.
  try {
    backupBeforeMigration(db, options.dbPath, SCHEMA_VERSION);
    runMigrations(db);
  } catch (err) {
    db.close();
    throw err;
  }
  // Every chat change, whoever makes it, is announced on the app-wide stream.
  const events = new AppEventBus();
  const store = withStoreEvents(new SqliteStore(db), events);

  // A message row left `status: 'streaming'` means the process that was
  // writing it is gone -- ASSUMING a single OtherBench server process per
  // database: this process's own `TurnRunner.controllers` (the only thing
  // that could still be driving one) is empty on every fresh start, so any
  // such row found here looks orphaned to it. `openDatabase`'s WAL mode
  // and `busy_timeout` would happily let a second process open the same
  // database, and this runs before the port bind, so without a guard a
  // second launch (even one about to fail with `EADDRINUSE`) could
  // reconcile out from under a still-live first process's stream,
  // flipping its row to `error` while it's genuinely streaming. The
  // database lock taken in `createContainer` is that guard: a second
  // process never gets this far. Reconciled synchronously, before anything else can reach the store, so
  // within a single well-behaved process no route or SSE client ever
  // observes a `streaming` row that process did not itself just start. See
  // reconcile.ts for the full reasoning and for why the dead end this closes
  // has no in-app escape otherwise.
  const reconciled = reconcileInterruptedTurns(store);
  if (reconciled.length > 0) {
    console.warn(
      `[otherbench-server] reconciled ${reconciled.length} message(s) left "streaming" by a previous process: ` +
        reconciled.map((m) => m.id).join(', ')
    );
  }

  const passphrase = await resolveSecretsPassphrase(options.secretsPath, options.secretsPassphrase);
  const secrets = createSecretStore(options.secretsPath, passphrase);

  // Per-database attachment roots (task 32 fix round 1, Critical #2):
  // derived from THIS database's own path, never shared with any other
  // database that happens to sit next to the same secrets.json (or, for
  // `:memory:`, the same default ~/.otherbench directory) -- see
  // resolveAttachmentsRoots's doc for the incident this fixes. The legacy
  // shared root is read-only from here on: `blobStore.get()` falls back to
  // it, but nothing ever writes to or sweeps it again.
  const roots = resolveAttachmentsRoots(options.dbPath, options.secretsPath);
  const blobStore = createBlobStore(roots.writeRoot, roots.legacyRoot);

  if (await pathExists(roots.legacyRoot)) {
    console.warn(
      `[otherbench-server] legacy shared attachments directory "${roots.legacyRoot}" still exists. New uploads for ` +
        `this database go to "${roots.writeRoot}" instead, and it is never written to or swept -- but it is ` +
        `STILL READ: any attachment uploaded before this change is served from there. Do NOT delete it -- doing ` +
        `so will make those older attachments 404.`
    );
  }

  // Startup blob sweep (task 32 decision #2c): reclaims anything orphaned
  // before this GC existed, or left behind by a crash between a row delete
  // and its blob cleanup. Enumerates disk and diffs it against the
  // `attachment` table, never the other way round -- see
  // `sweepOrphanedBlobs`'s own doc. Awaited (not fire-and-forget) so the
  // server never briefly serves with stale garbage still on disk. Only ever
  // touches `roots.writeRoot` -- see resolveAttachmentsRoots's doc for why
  // that's now safe to run unconditionally, even with another database's
  // own file sitting in the same parent directory.
  //
  // Before it: unsent attachments left longer than the grace period go,
  // each through the same row-then-blob GC as a delete (attachment-sweep.ts,
  // `sweepAbandonedAttachments`). No note can be holding one yet: notes live
  // in memory and the service is built below. It runs daily from then on.
  await runAbandonedAttachmentSweep({ store, blobStore });
  const swept = await sweepOrphanedBlobs(store, blobStore);
  if (swept.removed > 0) {
    console.warn(`[otherbench-server] startup blob sweep removed ${swept.removed} orphaned attachment blob(s) (of ${swept.scanned} scanned).`);
  }

  // Before anything below can start Claude Code: a reply the last run never finished may have changed its setup files.
  let retryCopies = (): void => {};
  const setupWatch = new SetupWatchService({
    store: store.setupChanges,
    changed: () => events.emit({ type: 'setup-changes-changed' }),
    ended: () => retryCopies(),
    log: (message) => console.warn(`[otherbench-server] ${message}`),
  });
  await setupWatch.recover();
  const setupReplies = new SetupReplies(setupWatch);

  const registry = new ProviderRegistry();
  const aisdkEngine = new AiSdkChatEngine(registry);

  // Read once at start; set only by the e2e run (spec 2026-10-12-model-browser-design §5).
  const loopback = withoutOwnPorts(loopbackPortsFromEnv(process.env['OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS']), [options.apiPort, options.peerPort ?? DEFAULT_PEER_PORT]);
  if (loopback.dropped.length > 0) {
    console.warn(`[otherbench-server] OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS names OtherBench's own port(s) ${loopback.dropped.join(', ')}; the model's browser may not reach them, so they are left out.`);
  }
  const allowLoopbackPorts = loopback.ports;
  if (allowLoopbackPorts.length > 0) {
    console.warn(`[otherbench-server] OTHERBENCH_BROWSER_ALLOW_LOOPBACK_PORTS is set: the model's browser may reach 127.0.0.1 on port(s) ${allowLoopbackPorts.join(', ')}. This is for tests only.`);
  }
  const dataDir = options.dbPath === ':memory:' ? join(tmpdir(), `otherbench-data-${process.pid}`) : dirname(options.dbPath);
  const broker = new PermissionBroker(store, { allowLoopbackPorts, library: join(dataDir, 'library') });
  const mcpManager = new McpServerManager(store, secrets);
  announceMcpChanges(events, mcpManager);
  // Next to the database, like its attachments; a :memory: database (tests) uses the temp folder.
  const sandbox = await createSandbox({ store, dataDir, serverPort: options.serverPort ?? (() => null) });
  // Job chats' git (docs/features/jobs.md): OtherBench's own folder beside the database, holding the empty hooks folder.
  const jobGitRoot = join(dataDir, 'job-git');
  mkdirSync(jobGitRoot, { recursive: true });
  // A continued job's update merges in its own chat's sandbox (JobGit.updateBranch): a job chat for that folder only, no network.
  const jobSandboxRun: NonNullable<ConstructorParameters<typeof JobGit>[0]['sandboxRun']> = async ({ chatId, folder, command, signal }) => {
    if (store.jobChats.folderFor(chatId) !== folder) return null;
    const r = await sandbox.run({ chatId, command, timeoutMs: 600_000, fs: 'readwrite', workspaceRoot: folder, folders: [], allowedHosts: [], signal: signal ?? new AbortController().signal, askHost: async () => false });
    return { exitCode: r.exitCode, output: r.output, timedOut: r.timedOut };
  };
  const jobGitFor = (branchPrefix: string): JobGit => new JobGit({ root: jobGitRoot, branchPrefix, sandboxRun: jobSandboxRun });
  const jobGit = jobGitFor(OWN_JOB_BRANCH_PREFIX);
  // Lazy: no Chromium starts until the first browser call.
  const browser = new BrowserManager({ factory: new ChromiumSessions(process.env, { profile: new BrowserProfile(secrets) }), allowLoopbackPorts });
  // Computer use: the shell's driver when the CLI passed one (the desktop
  // channel exists: the shell started this server with --desktop-rpc). It is
  // not available, and the tool is not offered, until the shell has said
  // hello with computer use on. For tests only, OTHERBENCH_COMPUTER_FAKE_DRIVER=1
  // wires a fake that touches nothing. Read once. With neither (a server
  // started by hand, one that takes sign-ins) there is no driver, and no
  // profile is offered the tool.
  const fakeComputer = options.computer === undefined && process.env['OTHERBENCH_COMPUTER_FAKE_DRIVER'] === '1';
  if (fakeComputer) {
    console.warn('[otherbench-server] OTHERBENCH_COMPUTER_FAKE_DRIVER is set: computer use is carried out by a fake driver that touches nothing on this machine. This is for tests only.');
  }
  const computerDriver = options.computer ?? (fakeComputer ? new FakeComputerDriver() : undefined);
  // One chat in control at a time; every start, action and end announced for
  // the banner; Stop cancels the chat's reply. `turnRunner` exists by the
  // time anything calls cancelChat. The tool provider is given the sessions,
  // not the driver: every call goes through them, and the tool's own
  // "session stopped" hook (it forgets that chat's last screenshot) listens
  // to them, so it hears the ends the server makes itself too. The sessions
  // also take the desktop driver's word that the shell started over
  // (`onReset`), which the fake has no need to give.
  // The chats paired machines have put input into; a chat's mark goes once nothing that input could reach is left.
  // `container` is assigned below, before any event can arrive.
  const peerInfluence = new PeerInfluence();
  // Whether a chat is busy, and the one place a chat is taken for a turn being started (turn-gate.ts).
  const turnGate = new TurnGate((chatId) => events.runningTurns().some((t) => t.chatId === chatId));
  events.subscribe((e) => {
    // A chat that is gone holds nothing: a start still on its way there fails on its own.
    if (e.type === 'chat-deleted') turnGate.forget(e.chatId);
  });
  events.subscribe((e) => {
    // A reply started while the chat is marked is remembered, so a turn its agent later starts by itself inherits it.
    if (e.type === 'turn-started') peerInfluence.started(e.chatId, e.messageIds);
    // Only a chat that is gone forgets its replies' marks: nothing can carry them on any more.
    if (e.type === 'chat-deleted') peerInfluence.forgetChat(e.chatId);
    // After the event's other listeners (the notes service gives back or sends its notes on the same finish).
    if (e.type === 'turn-finished' || e.type === 'background-tasks') setTimeout(() => peerInfluence.settleIfIdle(e.chatId, (id) => chatIsIdle(container, id)), 0);
  });
  const computer = computerDriver
    ? new ComputerSessions(computerDriver, {
        emit: (e) => events.emit(e),
        cancelChat: (chatId) => cancelChatReplies(events, turnRunner, chatId),
        chatExists: (chatId) => store.chats.get(chatId) !== null,
        // A start in a chat a paired machine has put input into (while that input may still reach its replies) is that
        // machine's: refused unless this machine lets paired machines start computer use, and named in the native start
        // dialog (which still asks the person here) and on the session (the banner) when it does.
        startCheck: (chatId) => {
          peerInfluence.settleIfIdle(chatId, (id) => chatIsIdle(container, id));
          const nodeId = peerInfluence.of(chatId);
          if (nodeId === null) return { from: null };
          const from = store.peers.get(nodeId)?.name ?? 'a paired machine';
          if (!store.settings.get().peerComputerControl) return { refuse: peerComputerOffReason(store.nodes.self().name, from) };
          return { from };
        },
      })
    : undefined;
  if (computer) {
    // A start nobody waits for any more, or a session never used, does not outlive the chat's last reply.
    endSessionsLeftWithoutAReply(events, computer);
    // Nor does a session outlive its chat: one deleted through the store, or by a paired machine's changes.
    // (The profile and connection routes, whose deletes cascade past every event, call endIfChatGone themselves.)
    endSessionsOfChatsThatAreGone(events, computer);
  }
  // Image and video generation: backends are resolved per call, from the profile's choice.
  const media = createMediaHost({ store, secrets });
  // The service is built once the container exists (it starts turns); until then the tool has nothing to send with.
  let chatSends: ChatSendService | null = null;
  const chats: ChatMessenger = {
    list: async (ctx) => (chatSends ? chatSends.list(ctx) : { chats: [], apps: [] }),
    send: async (ctx, targets) => (chatSends ? chatSends.send(ctx, targets) : { refused: 'OtherBench is still starting. Try again in a moment.' }),
  };
  const codexInstaller = new CodexInstaller({ settings: store.settings, dataDir });
  const codexTokens = new CodexTokens({ secrets, settings: store.settings, connection: (id) => store.connections.get(id) });
  const codexSignIn = new CodexSignIn({ tokens: codexTokens, settings: store.settings });
  const trust = createProjectTrust(store.settings);
  const skillLibrary = createSkillLibrary({ dataDir, trust });
  const skillImport = createSkillImport({ dataDir, settings: store.settings });
  // Read once now, with nothing waiting on it, so the first reply doesn't have to read every file; first what an import
  // that was cut off had moved out of the way goes back.
  const settled = options.dbPath === ':memory:' ? Promise.resolve() : skillImport.settle();
  void settled.then(() => skillLibrary.list(null)).catch((err: unknown) => console.error('[otherbench-server] could not read the skills library:', err));
  const turnSkills = createTurnSkills(skillLibrary);
  // Claude's folders are looked in for the names of its commands only once someone changes or proposes one.
  const claudeDirs = (): string[] => [...(options.claudeConfigDir === undefined ? [] : [options.claudeConfigDir]), ...(claudeAccounts?.list() ?? []).map((account) => account.configDir)];
  const commandShelf = createCommandShelf({ dataDir, claudeDirs, changed: () => events.emit({ type: 'project-skills-changed' }) });
  const ownFolders = ownFoldersOf({ dbPath: options.dbPath, secretsPath: options.secretsPath, dataDir });
  const toolProvider = new OtherBenchToolProvider(store, broker, mcpManager, { ownFolders, skills: skillLibrary, commands: commandShelf, sandbox, browser, media, chats, setupWatch: setupReplies, gitFacts: jobGit.branchFacts(), ...(computer ? { computer } : {}) });
  const claudeScratchRoot =
    options.dbPath === ':memory:' ? mkdtempSync(join(tmpdir(), 'otherbench-claude-scratch-')) : join(dirname(options.dbPath), 'claude-scratch');
  // Built after the engine, which reads it only once a request is made.
  let claudeAccounts: ClaudeAccountService | null = null;
  const claudeEngine = new ClaudeCodeChatEngine({
    query: query,
    approvals: toolProvider,
    ownFolders,
    listEndpointModels: endpointModelLister(aisdkEngine),
    // Which replies each Claude Code session holds, so a chat can come back to one after another engine replied.
    sessions: store.engineSessions,
    // Artifacts (Deck #896) and recall: the same executors as the API engines' tools.
    // A live declaration may name only the profile's read-only MCP tools (relayed names are normalised).
    artifactTool: async (ctx, args) =>
      runArtifactCommand(store, { chatId: ctx.chatId, messageId: ctx.messageId, liveTools: () => liveToolRisks(toolProvider.relayMcpTools(ctx.mcpServerIds)) }, args),
    recallTool: async (ctx, args) => runRecallCommand(store, ctx, args),
    // set_chat_status (spec 2026-11-15-chat-done-status-design), as the API engines get it from the thread tools: off with them.
    chatStatusTool: CHAT_STATUS_OFFERED,
    // Clean chats; the profile's MCP servers, its sandboxed run_command and the browser (when it is on), relayed through OtherBench's own server.
    scratchRoot: claudeScratchRoot,
    relayTools: (policy) => toolProvider.relayTools(policy),
    // A job's Claude Code runs git here with its hooks taken from this empty folder (core hardened-git.ts).
    jobNoHooksDir: () => jobGit.ensureNoHooksDir(),
    // A background helper's call between replies is gated with the chat's settings as they are now.
    chatSettings: (chatId, profileId) => {
      const chat = store.chats.get(chatId);
      const profile = store.profiles.get(profileId);
      return chat && profile ? { autoMode: chat.autoMode, planMode: chat.planMode === true, policy: profile.toolPolicy } : null;
    },
  });
  const codex = new CodexHost({
    dbPath: options.dbPath === ':memory:' ? null : options.dbPath,
    dataDir,
    secretsDir: dirname(options.secretsPath),
    installer: codexInstaller,
    tokens: codexTokens,
    chatExists: (chatId) => store.chats.get(chatId) !== null,
    approvals: toolProvider,
    audit: store.audit,
    chatSettings: (chatId) => store.chats.get(chatId),
    sessions: store.engineSessions,
    // The same one the turn runner settles, so what a Codex command changed is told of when its reply is over.
    setupWatch: setupReplies,
    version: options.appVersion ?? appVersion(),
  });
  const engine = new RoutingChatEngine(
    { api: aisdkEngine, claude_code: claudeEngine, codex: codex.engine },
    // A title or memory call names no account: it runs on main, or one with room while main is limited.
    () => claudeAccounts?.defaultRef() ?? MAIN_ACCOUNT,
    (folder) => setupWatch.heldIn(folder)
  );
  const claudeLogin = new ClaudeLoginRunner();
  // A chat is never overflowed or switched onto an account whose last sign-in reading said it is signed out.
  const accounts = new ClaudeAccountService({ store, engine, events, signedIn: (slug) => claudeLogin.cachedSignedIn(slug) });
  claudeAccounts = accounts;
  // "Connect on enable" (task 25/26 brief): reconcile live MCP connections
  // against whatever `mcp_server` rows already exist as soon as the
  // container is up, not lazily on the first turn that needs one --
  // fire-and-forget so a slow/unreachable server doesn't delay server
  // startup; its status simply stays 'connecting'/'error' until it resolves.
  void mcpManager.sync().catch((err: unknown) => {
    console.error('[otherbench-server] initial MCP server sync failed:', err);
  });

  // Set once the container exists (it starts turns through it); a note picked before then is nobody's.
  let notes: NotesService | null = null;
  // Guided chats' runner, set once the container exists; until then a guided chat's turn is refused (TurnRunner fails closed).
  let guidedRunner: GuidedRunner | null = null;
  const turnRunner = new TurnRunner(store, engine, {
    toolProvider,
    settleSetup: (messageId) => setupReplies.settle(messageId),
    // A note the user sent mid-reply that Claude just read is folded into the reply.
    takeNote: (messageId, noteId) => notes?.take(messageId, noteId) ?? null,
    // Its images are unsent until it's delivered, but the reply it goes into loads them.
    heldAttachment: (attachmentId, chatId) => notes?.heldAttachmentIds(chatId).includes(attachmentId) ?? false,
    // The sandbox mounts a folder at its real path (on-disk case), so the prompt names that one.
    canonicalPath: realFolderPath,
    // A sub-agent can run as another profile (spec 2026-10-12-api-subagents-design).
    resolveProfile: (id: string) => resolveProfile({ store, secrets }, id),
    // A job chat runs every turn under the job rules, in its job folder only (local table, never synced).
    jobFolderFor: (chatId) => store.jobChats.folderFor(chatId),
    jobAppContextFor: (chatId) => store.jobChats.appContextFor(chatId),
    // A guided chat runs every turn under the guided rules, with only its add-on's tools (local table, never synced).
    guidedFor: (chatId) => {
      if (guidedRunner) return guidedRunner.turnFor(chatId);
      if (store.guidedChats.get(chatId) !== null) throw new Error('Guided chats are not ready yet.');
      return null;
    },
    // Closes the gap `engine.ts`'s own docstring calls out (task 14):
    // `AiSdkChatEngine` has no filesystem/store access of its own, so
    // without this every real (vision-on) image/file part would fail with
    // "attachment loading not wired up" the moment a non-mock provider
    // actually tried to send one. Re-reads the `Attachment` row fresh on
    // every call rather than caching anything -- attachments are immutable
    // content-addressed blobs once written, so there's nothing to go stale.
    loadAttachment: async (id: string): Promise<Buffer> => {
      const attachment = store.attachments.get(id);
      if (!attachment) throw new Error(`loadAttachment: unknown attachment "${id}".`);
      try {
        return await blobStore.get(attachment.sha256);
      } catch (err) {
        // NEVER let the raw fs error through: `BlobStore.get`'s rejection
        // (a real Node `Error`, e.g. "ENOENT: no such file or directory,
        // open 'C:\...\attachments\92\922a...'") names an absolute SERVER
        // filesystem path. TurnRunner persists whatever this throws as
        // `message.error.message` (classifyProviderError copies it
        // verbatim), which `GET /chats/:id/messages` then returns straight
        // to the client -- exactly the leak `storagePath` was stripped from
        // API responses to prevent in the first place (task 32 decision
        // #3), reopened through a different door. This names the
        // attachment by id/filename instead -- never a path.
        console.error(`[otherbench-server] failed to load attachment "${id}"'s blob:`, err);
        throw new Error(`Attachment "${attachment.filename}" (${id}) is missing or unreadable.`);
      }
    },
    // An image a tool returns (a screenshot) goes to the blob store, with a
    // row on the reply, before the result is broadcast or stored.
    saveToolImage: toolImageSaver(store, blobStore),
    // A chat's Claude Code turns run on its account, moving off a limited main.
    claudeAccountFor: (chatId) => accounts.resolveForTurn(chatId),
    // What an app's incognito chat never opens, whichever AI or Claude account wrote it.
    notesPlaces: ({ workspaceRoot }) => notesPlaces(workspaceRoot, accounts.configFolders()),
    // An engine that doesn't read the folder's AGENTS.md or CLAUDE.md itself gets them in its prompt, with the skills it may load.
    projectFiles: async ({ profile, workspaceRoot }) => {
      const { skills, problem } = profile.model?.supportsTools === false ? { skills: [], problem: null } : await turnSkills(workspaceRoot, profile.skillsOff ?? []);
      const isClosed = ownFolderCheck(ownFolders, [workspaceRoot]);
      return loadProjectFiles({ workspaceRoot, isClosed: (path) => isClosed(path) !== null, configDir: claudeConfigDir(process.env), userRules: profile.toolPolicy.agentUserSettings === true, leaveOutAgentsMd: false, readsFiles: profile.toolPolicy.fs !== 'off', contextWindow: profile.model?.contextWindow ?? null, skills, skillsProblem: problem });
    },
  });
  const streamRegistry = new StreamRegistry(turnRunner, store);
  events.attach(turnRunner, store);
  markUnreadOnFinish(events, store);
  const memoryQueue = new MemoryQueue();
  const memoryDeps = { store, engine, resolveProfile: (id: string) => resolveProfile({ store, secrets }, id), queue: memoryQueue };
  const memory = new MemoryServices(new ProjectMemoryService(memoryDeps), new GlobalMemoryService(memoryDeps));
  memory.attach(turnRunner);
  const appNotes = new AppNotesService({ store, engine, resolveProfile: memoryDeps.resolveProfile, nextcloud: () => nextcloudOrThrow(container) });
  // Imported project docs and claude.ai's memory files sit beside this database, like its attachments.
  const importRoot = options.dbPath === ':memory:' ? join(tmpdir(), `otherbench-import-${process.pid}-${randomBytes(4).toString('hex')}`) : `${options.dbPath}.imported`;
  // Cowork sessions are read where Claude Desktop keeps them on this machine. OTHERBENCH_COWORK_ROOT points
  // elsewhere (the e2e run's fixture) or, empty, nowhere; a :memory: database (tests) has none.
  const coworkOverride = process.env['OTHERBENCH_COWORK_ROOT'];
  const coworkRoot = options.dbPath === ':memory:' ? null : coworkOverride !== undefined ? coworkOverride || null : defaultCoworkRoot();
  const claudeImport = new ClaudeImportService({ ...memoryDeps, events, blobStore, importRoot: join(importRoot, 'claude'), coworkRoot });

  // This machine's certificate lives beside the secrets file; an in-memory
  // database gets one that lasts only as long as the process.
  // Filled in once the container exists: the peer listener's view of this machine's API.
  let forwarded: ReturnType<typeof forwardedApi> | null = null;
  const identity = new IdentityStore(() => store.nodes.self().id, options.dbPath === ':memory:' ? null : dirname(options.secretsPath));
  const peers = new PeerService({
    store,
    secrets,
    events,
    identity,
    createApp: (service) =>
      createPeerApp(service, { forwardedApi: () => forwarded, pulled: (nodeId, since) => store.sync?.notePulled(nodeId, since), ...(options.streamTimings ? { keepaliveMs: options.streamTimings.keepaliveMs } : {}) }) as never,
    port: options.peerPort ?? DEFAULT_PEER_PORT,
    hosts: options.peerHosts && options.peerHosts.length > 0 ? options.peerHosts : ['0.0.0.0'],
    schemaVersion: SCHEMA_VERSION,
    appVersion: options.appVersion ?? appVersion(),
    ...(options.streamTimings ? { monitor: { idleTimeoutMs: options.streamTimings.idleTimeoutMs } } : {}),
  });
  // A local change to a synced row may have deleted a schedule with it (its chat, project or profile).
  const syncer = new Syncer({ store, secrets, blobStore, peers, events, onLocalChanges: () => peers.announceSchedulesIfChanged() });
  peers.attachSyncer(syncer);
  // Which of this machine's own chats have a reply running, and which have
  // background tasks running, for paired machines' "also active" hint (#790)
  // and their sidebar; told again whenever either changes.
  const ownChats = (ids: Iterable<string>): string[] => {
    const self = store.nodes.self().id;
    return [...new Set(ids)].filter((id) => store.chats.get(id)?.runsOn === self);
  };
  peers.setAcceptsChatSends(() => store.settings.get().peerChatSends);
  peers.attachActivity(
    () => ownChats(events.runningTurns().map((t) => t.chatId)),
    () => ownChats(events.backgroundChats().map((c) => c.chatId)),
    // A send held for a machine that is off waits on the user too (Run here, Wait or Cancel on its card).
    () => ownChats([...events.pendingApprovals().map((p) => p.chatId), ...(chatSends?.heldChatIds() ?? []), ...setupWatch.waitingChatIds()]),
    () => {
      // Since its first card still waiting: when the chat came to need the user (the Needs you order).
      const pending = events.pendingApprovals();
      const own = new Set(ownChats(pending.map((p) => p.chatId)));
      const since: Record<string, number> = {};
      for (const p of pending) if (own.has(p.chatId) && p.at !== undefined) since[p.chatId] = Math.min(since[p.chatId] ?? p.at, p.at);
      for (const [chatId, at] of [...Object.entries(chatSends?.heldSince() ?? {}), ...setupWatch.waitingSince()]) if (ownChats([chatId]).length > 0) since[chatId] = Math.min(since[chatId] ?? at, at);
      return since;
    },
    // Every session controlling this computer, whichever machine its chat runs on now (a chat moved away keeps its
    // session here until Stop), so a paired machine showing the chat can show the banner and send Stop here.
    () => events.computerSessions()
  );
  events.subscribe((e) => {
    if (
      e.type === 'turn-started' || e.type === 'turn-finished' || e.type === 'background-tasks' || e.type === 'approval-requested' ||
      e.type === 'approval-resolved' || e.type === 'computer-session' || e.type === 'chat-sends-changed' || e.type === 'setup-changes-changed'
    ) peers.announceActivity();
    // A paired machine's Inspector showing a chat that runs here re-reads that section (`chatToolStateRoutes`).
    if (e.type === 'mcp-changed') peers.announce('tool-state', { section: 'mcp', chatId: null });
    if (e.type === 'grants-changed') peers.announce('tool-state', { section: 'grants', chatId: e.chatId });
    if (e.type === 'audit-changed') peers.announce('tool-state', { section: 'audit', chatId: e.chatId });
  });

  // The Code tab's terminals: the PTY loads and the shells are looked for on first use, once, without blocking.
  let shells: Promise<ShellOption[]> | null = null;
  const terminals = new TerminalManager({
    loadSpawn: loadNodePty,
    shells: () => (shells ??= detectShells(realShellProbe())),
    emit: (e) => events.emit(e),
    killTree,
  });
  killTerminalsOfGoneApps(events, terminals, (id) => store.apps.get(id) !== null);

  // The daily abandoned-attachment sweep, started once the notes service exists.
  let abandonedSweep: AbandonedSweeper | null = null;
  // The change log and tombstones, tidied a little after the start and daily (sync-log-sweep.ts).
  const syncLogSweep = startSyncLogSweep({ store });
  // The database closes once, and whoever holds its lock is told as soon as it has (or has failed to).
  let storeClosed = false;
  const closeStore = (): void => {
    if (storeClosed) return;
    storeClosed = true;
    try {
      store.close();
    } finally {
      onStoreClosed();
    }
  };
  // What close() set going without waiting, for settled().
  let sandboxClosed: Promise<void> = Promise.resolve();
  let terminalsClosed: Promise<void> = Promise.resolve();
  const container: Container = {
    store,
    events,
    turnGate,
    ...(options.streamTimings ? { streamTimings: options.streamTimings } : {}),
    secrets,
    peers,
    remoteRuns: new RemoteRuns(),
    peerInfluence,
    engine,
    setupWatch,
    skills: { library: skillLibrary, imports: skillImport, trust, dataDir },
    commands: createCommandLibrary({ dataDir, trust }),
    commandShelf,
    claudeAccounts: accounts,
    claudeLogin,
    registry,
    turnRunner,
    streamRegistry,
    toolProvider,
    sandbox,
    mcpManager,
    browser,
    ...(computer ? { computer } : {}),
    ...(options.hostConfirm ? { hostConfirm: options.hostConfirm } : {}),
    claudeScratchRoot,
    blobStore,
    memory,
    appNotes,
    claudeImport,
    codexInstaller,
    codexSignIn,
    codexTokens,
    codex,
    terminals,
    claudeCounts: () => claudeEngine.counts(),
    codexCounts: () => codex.engine.counts(),
    close: () => {
      // Every step runs, whatever an earlier one threw: one that throws must not leave a later one's timer running
      // against the database that closes all the same (a scheduler that wouldn't stop left the chat-to-chat retry
      // timer firing on a closed database). The first error is thrown again once every step has run.
      const failures: unknown[] = [];
      const step = (fn: () => void): void => {
        try {
          fn();
        } catch (err) {
          failures.push(err);
        }
      };
      step(() => syncer.stop());
      // Every terminal's shell and what it started. Not awaited (close is synchronous); settled() waits for it.
      step(() => {
        terminalsClosed = terminals.closeAll().catch((err: unknown) => console.error('[otherbench-server] error closing terminals:', err));
      });
      // Not awaited (close is synchronous): stops accepting peers' calls.
      step(() => void peers.close().catch((err: unknown) => console.error('[otherbench-server] error stopping the peer listener:', err)));
      // First: aborts in-flight summariser and import calls and stops new ones before the store goes away.
      step(() => claudeImport.dispose());
      // Before the store closes: a finished install writes its folder there.
      step(() => container.codexInstaller?.stop());
      step(() => container.codexSignIn?.dispose());
      step(() => memory.dispose());
      step(() => appNotes.dispose());
      // Before the engine and store go: stops the schedule timer and its reply listeners.
      step(() => container.schedules?.dispose());
      step(() => container.chatSends?.dispose());
      // Before the store goes: stops the Overview's check timer.
      step(() => container.overview?.dispose());
      // And the abandoned-attachment sweep's.
      step(() => abandonedSweep?.stop());
      step(() => syncLogSweep.stop());
      // Computer use ends with the server: the driver is told, and nothing starts afterwards.
      step(() => computer?.dispose());
      // Every chat's browser, the Chromium process and its proxy. Not awaited (close is synchronous).
      step(() => void browser.closeAll().catch((err: unknown) => console.error('[otherbench-server] error closing the model browser:', err)));
      step(() => container.claudeCopies?.stop());
      // Any Claude sign-in, status read or logout still running.
      step(() => claudeLogin.dispose());
      // Claude Code and Codex processes kept alive between replies. settled() waits for Codex's.
      step(() => engine.dispose());
      step(() => codex.close());
      // The sandbox's agents and mounts. Not awaited, like the tool provider below (settled() waits for it). Before the store closes: it may still write its state.
      step(() => {
        sandboxClosed = sandbox.close().catch((err: unknown) => console.error('[otherbench-server] error closing the sandbox:', err));
      });
      step(() => closeStore());
      // Best-effort, not awaited: `close()` is a synchronous port method
      // used throughout the test suite without an await, and disconnecting
      // MCP clients is cleanup, not something anything downstream of
      // `close()` depends on having finished.
      step(
        () =>
          void toolProvider.shutdown().catch((err: unknown) => {
            console.error('[otherbench-server] error shutting down tool provider:', err);
          })
      );
      // A `:memory:` database's write root is an ephemeral per-process temp
      // directory (resolveAttachmentsRoots) that nothing else will ever
      // reuse or clean up -- without this it accumulates forever under
      // %TEMP%/$TMPDIR across restarts and test runs (task 32 fix round 2,
      // Minor #2: confirmed 28 stray `otherbench-attachments-*` directories
      // already sitting there from exactly this). Removed here, best-effort
      // and not awaited, same reasoning as `toolProvider.shutdown()` above.
      // A real file database's write root is never touched -- it's the
      // user's own attachment storage, not this process's temp scratch.
      if (roots.isTemporary) {
        void rm(roots.writeRoot, { recursive: true, force: true }).catch((err: unknown) => {
          console.error(`[otherbench-server] failed to remove temporary attachments directory "${roots.writeRoot}":`, err);
        });
        // Likewise the temporary import folder, if an import ever made it.
        void rm(importRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      if (failures.length > 0) throw failures[0];
    },
    settled: () => Promise.all([sandboxClosed, terminalsClosed, container.claudeCopies?.settled(), container.codexTokens?.settled(), container.codexInstaller?.settled(), codex.settled()]).then(() => undefined),
  };
  // A Codex sign-in whose connection was deleted by a paired machine, or as OtherBench was stopped, goes too.
  const forgetGoneSignIns = (): void => void container.codexSignIn?.forgetGone().catch((err: unknown) => console.error("[otherbench-server] couldn't remove a Codex sign-in left behind:", err));
  events.subscribe((e) => {
    if (e.type === 'sync-applied') forgetGoneSignIns();
    if (e.type === 'sync-applied' || e.type === 'chat-deleted') void codex.tidy();
  });
  forgetGoneSignIns();
  void codex.tidy();
  // Exactly once per container -- see subscribeAutoTitle's doc comment for
  // why calling it more than once would be a bug (duplicate title-gen races).
  subscribeAutoTitle(container);
  // A Claude reply cut off by its account's usage limit: the account is held, and the chat may carry on on another.
  attachAccountSwitcher(container);
  // Re-queue project chats that went quiet while the server was down (spec §2, §6).
  try {
    memory.sweep();
  } catch (err) {
    // Never let the memory sweep stop the server starting.
    console.warn('[otherbench-server] project memory startup sweep failed:', err);
  }
  // App notes that didn't reach Collectives (Nextcloud was down, say): now, then every 10 minutes.
  appNotes.start();
  // Notes sent while a reply runs: told whenever a reply ends, after the stream registry and app events have heard it.
  const notesService = new NotesService({
    store,
    turnRunner,
    engine,
    streamRegistry,
    startTurn: (input, claim) => startTurn(container, input, claim),
    resolveProfile: (id) => resolveProfile({ store, secrets }, id),
    events,
    memory,
    gate: turnGate,
  });
  notes = notesService;
  container.notes = notesService;
  turnRunner.on((e) => {
    if (e.type === 'status' && e.status !== 'streaming') notesService.replyEnded(e.messageId, e.status);
  });
  // Unsent attachments abandoned for longer than the grace period, every day while the server runs. One on a note still waiting to go out stays.
  abandonedSweep = startAbandonedAttachmentSweep({
    store,
    blobStore,
    isHeld: (a) => notesService.heldAttachmentIds(a.chatId).includes(a.id),
  });
  // Chats that message each other: started after the notes service, so a chat's own waiting
  // messages go out before another chat's, and before the scheduler.
  chatSends = new ChatSendService({
    store,
    turnRunner,
    startTurn: (input, claim) => startTurn(container, input, claim),
    resolveProfile: (id) => resolveProfile({ store, secrets }, id),
    resolveWorkspace: (ws, on) => workspaceResolver(container)(ws, on),
    gate: turnGate,
    hasWaitingNotes: (chatId) => notesService.hasWaiting(chatId),
    createAppChat: (app, title, id) => createAppChat(container, app, title, id),
    emit: (e) => events.emit(e),
    // Chats on paired machines (spec 2026-11-13-chat-sends-across-machines-design), over the peer listener.
    remote: peerChatSendRemote(store, peers),
    markPeerTurn: (chatId, nodeId) => peerInfluence.touch(chatId, nodeId),
  });
  container.chatSends = chatSends;
  try {
    chatSends.start();
  } catch (err) {
    // Never let chat-to-chat recovery stop the server starting.
    console.warn('[otherbench-server] chat-to-chat sends failed to start:', err);
  }
  // Job chats: made and run only through here, each recorded as a job chat before its first turn.
  container.jobs = createJobRunner({
    store,
    startTurn: (input) => startTurn(container, input),
    turnRunner,
    resolveProfile: (id) => resolveProfile({ store, secrets }, id),
    defaultProfileId: () => appDefaultProfileId(store),
    sandbox,
    closeChats: (gone) => engine.closeChats?.(gone),
  });
  container.jobGitFor = jobGitFor;
  // Guided chats (docs/features/guided-chats.md): made only through here, each recorded as guided before its first turn.
  const guided = createGuidedRunner({
    store,
    startTurn: (input) => startTurn(container, input),
    resolveProfile: (id) => resolveProfile({ store, secrets }, id),
    onTurn: (cb) => turnRunner.on(cb),
    cancelRunning: (chatId, notice) => {
      for (const messageId of turnRunner.runningIn(chatId)) turnRunner.cancel(messageId, notice);
    },
    closeChats: (gone) => engine.closeChats?.(gone),
    chatChanged: (chatId) => {
      const chat = store.chats.get(chatId);
      if (chat) events.emit({ type: 'chat-updated', chat });
    },
  });
  guidedRunner = guided;
  container.guided = guided;
  // Scheduled tasks: built after the memory services, started after their sweep, and
  // after the app event bus is attached to the turn runner (events.runningTurns() is
  // what tells the turn gate a reply is running).
  container.schedules = new ScheduleService({
    store,
    turnRunner,
    startTurn: (input, claim) => startTurn(container, input, claim),
    resolveProfile: (id) => resolveProfile({ store, secrets }, id),
    resolveWorkspace: (ws) => workspaceResolver(container)(ws),
    gate: turnGate,
    hasWaitingNotes: (chatId) => notesService.hasWaiting(chatId),
    backgroundBlocks: (chatId, profile) => backgroundBlocksSwitch(container, chatId, [profile]),
    emit: (e) => events.emit(e),
  });
  // What paired machines are told of this machine's schedules, told again whenever a row they show could have
  // changed: a schedule made, edited, deleted or run, or its chat, project or profile deleted here (a synced change,
  // seen by the syncer's change check) or by a paired machine (a sync applied). With them, whether this machine lets
  // paired machines manage its schedules (told again on a settings change) and the zone it makes schedules in.
  peers.attachSchedules(() => ownSchedules(store, container.schedules), {
    manage: () => store.settings.get().peerScheduleControl,
    timezone: serverTimeZone,
  });
  events.subscribe((e) => {
    if (
      e.type === 'schedules-changed' || e.type === 'schedule-run-started' || e.type === 'schedule-run-finished' || e.type === 'chat-deleted' ||
      e.type === 'sync-applied' || e.type === 'settings-changed'
    ) {
      peers.announceSchedulesIfChanged();
    }
  });
  try {
    container.schedules.start();
  } catch (err) {
    // Never let the scheduler stop the server starting.
    console.warn('[otherbench-server] scheduled tasks failed to start:', err);
  }
  // Listening for paired machines only if there are any. A failed bind
  // (another OtherBench on this port, say) leaves this machine working alone
  // rather than stopping it starting.
  try {
    await peers.refreshListener();
  } catch (err) {
    console.error('[otherbench-server] could not start the peer listener; paired machines cannot reach this one:', err);
  }
  forwarded = forwardedApi(container);
  // A reply a paired machine was writing for this one ends here even with no window showing its chat.
  if (container.remoteRuns) settleRemoteRunsOnPeerEvents(container, container.remoteRuns);
  peers.startMonitoring();
  syncer.start();
  // The Overview: checks GitHub and Deck now and every 15 minutes, once paired machines are being watched (their
  // waiting chats and gh logins feed it). Each check's gh login goes to paired machines for their mismatch warning.
  const overview = new OverviewService({
    store,
    github: () => githubOf(container),
    nextcloud: async () => {
      try {
        return await nextcloudOrThrow(container);
      } catch (err) {
        if (err instanceof CodeRouteError && err.code === 'nextcloud-not-configured') return null;
        throw err;
      }
    },
    waitingChatIds: () => [...events.pendingApprovals().map((p) => p.chatId), ...setupWatch.waitingChatIds()],
    backgroundChatIds: () => events.backgroundChats().map((c) => c.chatId),
    machines: () => {
      const paired = container.peers;
      if (!paired) return [];
      return paired.list().map((p) => ({
        nodeId: p.nodeId,
        name: p.name,
        reachable: paired.status(p.nodeId).status === 'reachable',
        waitingChatIds: paired.waitingChats(p.nodeId),
        backgroundChatIds: paired.backgroundChats(p.nodeId),
        githubLogin: paired.githubLogin(p.nodeId),
      }));
    },
    emit: (e) => events.emit(e),
    onLoginChanged: () => container.peers?.announceActivity(),
  });
  container.overview = overview;
  container.handover = new HandoverService(container);
  container.peers?.setGithubLogin(() => overview.githubLogin());
  try {
    overview.start();
  } catch (err) {
    // Never let the overview stop the server starting.
    console.warn('[otherbench-server] the overview failed to start:', err);
  }
  // Work Claude Code does between replies: its helpers, their cards, and turns it starts by itself.
  engine.onBackground?.((event) => handleBackground(container, event));
  // A chat that goes takes its Claude Code processes and background helpers with it.
  closeEngineChatsThatAreGone(events, engine, (chatId) => store.chats.get(chatId) !== null);
  // Auto switched on a chat applies to its running Claude Code at once, as in VS Code.
  followChatSettings(events, engine);

  // Claude Code's copies of the skills library, now and after each change to it. Nothing waits for them.
  const mainClaudeDir = options.claudeConfigDir;
  if (mainClaudeDir !== undefined && options.dbPath !== ':memory:') {
    const copies = createClaudeCopies({
      library: {
        async list(root) {
          // A skill an import had moved out of the way when it was cut off is there still, only not in its place: like one
          // that can't be read, so its copy stays.
          const cutOff = await skillImport.settle();
          const found = await skillLibrary.list(root);
          return { ...found, problems: [...found.problems, ...cutOff.map(({ name, problem }) => ({ folder: join(dataDir, 'library', 'skills', name), problem }))] };
        },
      },
      dataDir,
      configDirs: () => [mainClaudeDir, ...accounts.list().map((account) => account.configDir)],
      trusted: () => trust.folders(),
      watch: setupWatch,
      replyIn: (folder) => replyIn(container, folder),
      claudeReply: () => claudeReplyRunning(container),
      log: (message) => console.warn(`[otherbench-server] ${message}`),
    });
    container.claudeCopies = copies;
    // After the event's other listeners, by when the reply is no longer among those running.
    retryCopies = () => void setTimeout(() => copies.replyEnded(), 0);
    events.subscribe((e) => {
      if (e.type === 'turn-finished' || e.type === 'background-tasks' || e.type === 'setup-changes-changed') retryCopies();
    });
    void copies.sync();
  }

  // Add-ons installed by hand in <data dir>/addons (docs/features/addons.md), last, so each can use everything above.
  // One that fails is listed with why; it never stops the server starting.
  const jobs = container.jobs;
  container.addons = await loadAddons({
    addonsDir: join(dataDir, 'addons'),
    reservedBranchPrefixes: [OWN_JOB_BRANCH_PREFIX],
    makeHost: (manifest, _folder, onRoutes) =>
      makeAddonHost(
        {
          store,
          secrets,
          jobs,
          guided,
          jobGitFor,
          emit: (e) => events.emit(e),
          atThisMachine: (c) => container.atThisMachine?.(c) ?? false,
          dataRoot: join(dataDir, 'addon-data'),
          sandbox,
          appFolder: (app) => {
            const folder = workspaceResolver(container)(app.workspace);
            return folder.status === 'ok' ? folder.root : null;
          },
        },
        manifest,
        onRoutes
      ),
  });
  for (const a of container.addons) {
    if (a.status !== 'failed') continue;
    console.warn(`[otherbench-server] add-on ${a.id} didn't load: ${a.error ?? ''}`);
    // A failed add-on's host was cut off; its guided handlers, which are its own functions, go too.
    guided.forget(a.id);
  }
  // Add-ons stop first, and everything else (the database among it) closes once they have: a dispose may still save
  // its state through the host. With none to stop, it all closes at once, as before.
  const closeBeforeAddons = container.close;
  const settledBeforeAddons = container.settled;
  let addonsStopped: Promise<void> = Promise.resolve();
  // A step of the close that throws must not leave the database open with its lock held: it closes whatever happened.
  const closeAll = (): void => {
    try {
      closeBeforeAddons();
    } finally {
      closeStore();
    }
  };
  container.close = () => {
    const stopping = container.addons?.filter((a) => a.status === 'loaded' && a.module?.dispose) ?? [];
    if (stopping.length === 0) {
      closeAll();
      return;
    }
    // Nobody is left to catch a throw from here, and settled() never rejects: it is logged.
    addonsStopped = disposeAddons(stopping)
      .then(closeAll)
      .catch((err: unknown) => console.error('[otherbench-server] error closing after the add-ons stopped:', err));
  };
  container.settled = () => addonsStopped.then(() => settledBeforeAddons?.());

  return container;
}
