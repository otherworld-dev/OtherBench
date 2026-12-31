import { mkdirSync, realpathSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { startAppServer, type AppServer, type StartAppServer } from '@otherbench/engine-codex/app-server.js';
import type { CodexEngineDeps } from '@otherbench/engine-codex/deps.js';
import { CodexChatEngine } from '@otherbench/engine-codex/engine.js';
import { hookProgramPath } from './hook-program-path.js';
import { CODEX, CodexInstallProblem, type CodexInstaller } from './install.js';
import { codexProxyEnv } from './proxy-env.js';
import type { CodexTokens } from './tokens.js';

const WHERE = 'in Settings, Connections';
/** The scratch folder of what no chat asked for: titles, notes and lists of models. */
const UTILITY = 'utility';

export interface CodexHostDeps extends Pick<CodexEngineDeps, 'approvals' | 'audit' | 'chatSettings' | 'sessions' | 'setupWatch' | 'version'> {
  /** The database's own path, or null for one in memory (tests). Codex's folders are named after it, as two databases can share a folder. */
  dbPath: string | null;
  /** OtherBench's data folder, which is there. */
  dataDir: string;
  /** Where the secrets file is; most often the data folder. */
  secretsDir: string;
  installer: CodexInstaller;
  tokens: CodexTokens;
  chatExists(chatId: string): boolean;
  /** Tests: another environment, and another way to start Codex. */
  processEnv?: Readonly<Record<string, string | undefined>>;
  startServer?: typeof startAppServer;
}

/** A Codex, from before it starts until it is gone. */
interface Running {
  home: string;
  cwd: string;
  /** Started on the connection's API key, not a ChatGPT sign-in. */
  onKey: boolean;
  server: AppServer | null;
  calledOff: AbortController;
  gone: Promise<void>;
}

/** codex.exe, or why there is none, in words for the user. */
export function installedCodex(installer: Pick<CodexInstaller, 'status' | 'busy'>): string {
  if (installer.busy() === 'removing') throw new Error('Codex is being removed from this computer.');
  const install = installer.status();
  switch (install.state) {
    case 'ready':
      return install.exe;
    case 'installing':
      return refuse('Codex is still being installed. Try again when that has finished.');
    case 'wrong_version':
      return refuse(`This OtherBench needs Codex ${CODEX.version}, but ${install.found} is installed. Install the new one ${WHERE}.`);
    case 'failed':
      return refuse(`Codex isn't installed on this computer: the last try failed. Try again ${WHERE}. (${install.reason})`);
    case 'unsupported':
      return refuse(`Codex can't run here. ${install.reason}`);
    case 'missing':
      return refuse(`Codex isn't installed on this computer. Install it ${WHERE}.`);
  }
}

function refuse(why: string): never {
  throw new Error(why);
}

/** As given when it isn't there (yet). */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/** The Codex engine with what it needs of this server: its program, its folders, and every process it has started. */
export class CodexHost {
  readonly engine: CodexChatEngine;
  /** Codex's own folders: `homes`, one for each connection, and `scratch`, one for each chat. */
  private readonly root: string;
  private readonly running = new Set<Running>();
  private tidying: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly deps: CodexHostDeps) {
    const { dbPath, tokens } = deps;
    // Real paths: Codex's rules name a folder by where it really is.
    const dataDir = realpathSync.native(deps.dataDir);
    this.root = join(dataDir, dbPath === null ? `codex-${process.pid}-${Math.random().toString(36).slice(2, 10)}` : `${basename(dbPath)}.codex`);
    this.engine = new CodexChatEngine({
      exe: async () => installedCodex(deps.installer),
      home: (connectionId) => this.folder('homes', connectionId),
      account: (connectionId) => tokens.account(connectionId),
      tokens,
      usesKey: (connectionId) => tokens.usesKey(connectionId),
      // Looked for when Codex is used, so that a missing one stops Codex and not OtherBench.
      get hookProgram() {
        return hookProgramPath();
      },
      approvals: deps.approvals,
      audit: deps.audit,
      ...(deps.chatSettings ? { chatSettings: deps.chatSettings } : {}),
      ...(deps.sessions ? { sessions: deps.sessions } : {}),
      ...(deps.setupWatch ? { setupWatch: deps.setupWatch } : {}),
      secretFolders: [...new Set([dataDir, realPath(deps.secretsDir)])],
      scratchFolder: (chatId) => {
        const folder = this.folder('scratch', chatId);
        mkdirSync(folder, { recursive: true });
        return folder;
      },
      version: deps.version,
      env: () => codexProxyEnv(deps.processEnv ?? process.env),
      startServer: (input) => this.start(input),
    });
  }

  /** Ends every Codex of a connection, whatever it is doing: it was signed out, or is gone. Resolves once they are gone. */
  endConnection(connectionId: string): Promise<void> {
    const home = this.folder('homes', connectionId);
    return this.end((one) => one.home === home);
  }

  /** The same for those on the connection's API key, which was changed or taken away: Codex could go on with the old one for a few minutes. */
  endOnKey(connectionId: string): Promise<void> {
    const home = this.folder('homes', connectionId);
    return this.end((one) => one.home === home && one.onKey);
  }

  /** Ends every Codex that waits for a message, so that its program can be removed. Throws when one is answering. */
  async endForRemoval(): Promise<void> {
    const { processes, idle } = this.engine.counts();
    if (processes > idle) throw new CodexInstallProblem('A chat is using Codex right now. Stop it, or wait for it to finish, then remove Codex.');
    await this.end(() => true);
  }

  /**
   * Removes the folders of connections and chats that are gone, however they went, and ends what still runs in them.
   * Never rejects: what can't be removed is tried again next time.
   */
  tidy(): Promise<void> {
    return (this.tidying = this.tidying.then(() => this.tidyNow()).catch((err: unknown) => console.error("[otherbench-server] could not tidy Codex's folders:", err)));
  }

  private async tidyNow(): Promise<void> {
    const { tokens, chatExists } = this.deps;
    for (const [kind, isKept] of [['homes', (id: string) => tokens.isCodex(id)], ['scratch', (id: string) => id === UTILITY || chatExists(id)]] as const) {
      for (const id of await readdir(join(this.root, kind)).catch(() => [])) {
        // The database is closed by then.
        if (this.closed) return;
        if (isKept(id)) continue;
        const folder = join(this.root, kind, id);
        await this.end((one) => one.home === folder || one.cwd === folder);
        await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((err: unknown) => console.error(`[otherbench-server] could not remove ${folder}:`, err));
      }
    }
  }

  /** Ends what the engine's `dispose` may have missed, starts nothing more, and asks nothing more of the database. */
  close(): void {
    this.closed = true;
    void this.end(() => true);
  }

  /** Resolves once every Codex is gone. */
  async settled(): Promise<void> {
    await Promise.all([...this.running].map((one) => one.gone));
    await this.tidying;
    if (this.deps.dbPath === null) await rm(this.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }

  private async start(input: StartAppServer): Promise<AppServer> {
    if (this.closed) throw new Error('OtherBench is closing.');
    const calledOff = new AbortController();
    const starting = (this.deps.startServer ?? startAppServer)({ ...input, signal: input.signal ? AbortSignal.any([input.signal, calledOff.signal]) : calledOff.signal });
    const one: Running = { home: input.home, cwd: input.cwd, onKey: this.deps.tokens.usesKey(basename(input.home)), server: null, calledOff, gone: Promise.resolve() };
    one.gone = starting
      .then(
        (server) => {
          one.server = server;
          if (calledOff.signal.aborted) void server.close();
          return server.exited.then(() => undefined);
        },
        () => undefined
      )
      .finally(() => this.running.delete(one));
    this.running.add(one);
    return starting;
  }

  private async end(which: (one: Running) => boolean): Promise<void> {
    const ending = [...this.running].filter(which);
    for (const one of ending) {
      one.calledOff.abort(new Error('Codex was closed.'));
      void one.server?.close();
    }
    await Promise.all(ending.map((one) => one.gone));
  }

  /** Ids come from this server, but a paired machine's rows can hold any text, and this one becomes a folder's name. */
  private folder(kind: 'homes' | 'scratch', id: string): string {
    if (!/^[\w-]{1,100}$/.test(id)) throw new Error("Codex can't be used here: this chat or connection has a name that can't be a folder's.");
    return join(this.root, kind, id);
  }
}
