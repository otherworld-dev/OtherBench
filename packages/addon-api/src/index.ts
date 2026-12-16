/**
 * The add-on API (docs/features/addons.md): what OtherBench gives an add-on, and what an add-on gives back.
 *
 * An add-on is a folder in `<data dir>/addons/<id>/`, copied there by hand on the machine it runs on. It holds
 * `addon.json` (an {@link AddonManifest}) and its built files. At start-up the server imports `main` and calls its
 * `activate` with an {@link AddonHost}, the only thing an add-on is handed. Nothing in OtherBench installs, removes or
 * switches on an add-on.
 *
 * This package holds types and one constant only, so an add-on can build against it without OtherBench's own code.
 */
import type { Context } from 'hono';

/** The host API this OtherBench offers. An add-on whose manifest names another isn't loaded. */
export const ADDON_API_VERSION = 1;

/** `addon.json`. */
export interface AddonManifest {
  /** Lower case letters, digits and dashes, 2 to 32 long, starting with a letter; the same as its folder's name. */
  id: string;
  name: string;
  version: string;
  /** Must be {@link ADDON_API_VERSION}. */
  apiVersion: number;
  /** The ES module to import, relative to the add-on's folder and inside it. */
  main: string;
  /** A folder of static files (with `index.html`) shown under Settings → Add-ons, relative and inside the folder. */
  settingsPage?: string;
  /** The first part of every job branch its jobs make (`<prefix>/<job id>`). Defaults to the id. */
  branchPrefix?: string;
}

export type MessageStatus = 'streaming' | 'complete' | 'error' | 'cancelled';

/** What the agent said is done and left, through its set_chat_status tool. */
export interface AgentStatus {
  done: boolean;
  left: { text: string; who?: 'you' | 'me' | 'parked' }[];
}

/** A job's reply. */
export interface JobReply {
  status: MessageStatus;
  error: string | null;
  text: string;
  chatStatus: AgentStatus | null;
}

/**
 * Job chats (docs/features/jobs.md). Every chat made here runs every turn under OtherBench's job rules, in its folder
 * only, whatever the add-on does; commands run here have their network fixed by OtherBench.
 */
export interface AddonJobRunner {
  /**
   * With `appId` (an id from `apps()`), the chat is in that app, so the Code tab lists it there; it still runs in
   * `folder`. With `appContext` as well, its turns get the app's notes and its linked project's instructions and
   * memory. Set it only for a brief the user wrote or approved: whatever a job knows can end up in its branch or reply.
   */
  createChat(input: { title: string; folder: string; profileId: string; appId?: string | null; appContext?: boolean }): { chatId: string };
  profile(profileId: string | null): Promise<{ id: string; name: string; archived: boolean } | null>;
  startTurn(input: { chatId: string; text: string; profileId: string }): Promise<{ userMessageId: string; messageId: string }>;
  onReplyEnded(cb: (messageId: string, status: MessageStatus) => void): () => void;
  reply(messageId: string): JobReply | null;
  chatExists(chatId: string): boolean;
  cancel(messageId: string, notice?: string): void;
  closeChat(chatId: string): void;
  refusedCalls(chatId: string, since: number): number;
  runCommand(input: { chatId: string; folder: string; command: string; network: 'install' | 'none'; signal?: AbortSignal }): Promise<{ ok: boolean; summary: string }>;
  uncommitted(chatId: string, folder: string): Promise<{ files: number; summary: string } | null>;
  releaseSandbox(chatId: string): Promise<void>;
}

export interface CommitSummary {
  sha: string;
  subject: string;
}

export interface DiffStat {
  files: number;
  insertions: number;
  deletions: number;
  text: string;
}

/** Hardened git for job folders, its branches under the add-on's own prefix (docs/features/jobs.md). */
export interface AddonJobGit {
  readonly branchPrefix: string;
  jobBranchFor(jobId: string): string;
  baseFor(o: { appRepo: string; remote: string; baseBranch: string }): Promise<{ commit: string; fetch: { ok: boolean; note: string } }>;
  cloneForJob(o: { source: string; dest: string; startCommit: string; branch: string }): Promise<{ baseCommit: string }>;
  repoRules(folder: string, commit: string, max?: number): Promise<{ text: string; files: string[]; cut: boolean } | null>;
  headOf(folder: string, branch: string): Promise<string | null>;
  commits(folder: string, base: string, head: string): Promise<CommitSummary[]>;
  diffstat(folder: string, base: string, head: string): Promise<DiffStat>;
  fetchInto(o: { appRepo: string; folder: string; branch: string }): Promise<string>;
  /**
   * Pushes a finished job's branch, create-only. `branchJobId`: for a continued job, the first job of its chain, whose
   * folder and branch it works in; the add-on must know the chain from its own records. Left out, the branch is `jobId`'s own.
   * `earlier` (a continued job only): the commits earlier jobs of the chain were published at, from the add-on's own
   * records; a remote branch at one of them is moved on as a fast-forward, pinned to it. An OtherBench from before it
   * ignores it, and refuses as before.
   */
  publish(o: { appRepo: string; folder: string; jobId: string; branchJobId?: string; branch: string; headCommit: string; remote: string; earlier?: readonly string[] }): Promise<{ ok: true; already: boolean } | { ok: false; note: string }>;
  /**
   * Brings `branch` to `headCommit` on both the remote `from` (an app's development repository) and `to` (its public
   * copy): `headCommit` must be on one side's branch, and the other side is moved on to it as a fast-forward or not at
   * all (usually the public copy; the development repository when the merge was made on the public copy). Never a job
   * branch, a tag, another branch or a force; nothing is checked out. `diverged`: the side that lacks it has commits of
   * its own, and nothing changed. `note` is safe to send on; `detail` (git's output) is for this machine's log only.
   * `retryable`: a remote couldn't be reached or pushed to, and trying again later may work. Optional: an OtherBench
   * from before it has none, so an add-on checks for it.
   */
  syncBranch?(o: { appRepo: string; from: string; to: string; branch: string; headCommit: string }): Promise<{ outcome: 'pushed' | 'diverged' | 'failed'; already: boolean; note: string; detail: string; retryable?: boolean }>;
  /**
   * Brings a continued job's branch up to date before its chat carries on: merges exactly `commit`, which must be on
   * `sourceBranch` of the app's development remote `remote`, into `branch` in the job folder. OtherBench's fixed recipe:
   * checked and bundled on the app's repository, merged in the job chat's sandbox (`chatId`, a job chat for `folder`)
   * with no network; a merge, never a rebase, nothing pushed. Conflicts are left in the working tree and named in
   * `conflicts`. `merged` false: the branch had the commit already, and nothing changed. `ok` false: nothing was merged,
   * and `note` says why (fixed words, short commit ids). `branchJobId` as in `publish`. Optional: an OtherBench from
   * before it has none, so an add-on checks for it.
   */
  updateBranch?(o: { appRepo: string; remote: string; sourceBranch: string; commit: string; folder: string; jobId: string; branchJobId?: string; branch: string; chatId: string; signal?: AbortSignal }): Promise<
    { ok: true; base: string; merged: boolean; conflicts: string[]; note: string } | { ok: false; note: string }
  >;
}

/** One of an app's release commands, as saved at this machine (never its text: that is OtherBench's to show). */
export interface AddonReleaseCommand {
  id: string;
  name: string;
  purpose: 'check' | 'build' | 'sign' | 'publish';
  place: 'sandbox' | 'pc' | 'emulator';
  /** A check that may be left out when it can't run here (`run` says `unavailable`); one that runs and fails still fails. */
  optional: boolean;
  /** Approved at this machine, exactly as it is now. Only an approved one runs. */
  approved: boolean;
}

/**
 * Releasing an app (docs/features/release-commands.md). A release works in its own copy of the app, in the add-on's
 * own data folder; only `push` sends anything anywhere, and only fast-forward from the commits it is told the remote
 * has, with a tag only if the remote hasn't one of that name. The commands it runs are the app's release commands,
 * saved and approved at this machine in OtherBench's own settings: an add-on can't add, change or approve one.
 */
export interface AddonReleaser {
  commands(appId: string): AddonReleaseCommand[];
  /**
   * Checks `remote` has `devBranch` at exactly `commit`, then makes the release's copy of the app on it (with
   * `mainBranch` as the remote has it). Changes nothing outside the copy but private refs of the app's repository.
   */
  prepare(o: { appId: string; releaseId: string; remote: string; devBranch: string; mainBranch: string; commit: string }): Promise<{ folder: string; mainCommit: string | null }>;
  /** Reads where one of the app's remotes has a branch (null: it hasn't one), changing nothing: is it there, and reachable. */
  remoteHead(o: { appId: string; remote: string; branch: string }): Promise<string | null>;
  /**
   * The copy's history on the working branch since the newest version tag on it (`v1.2.3` or `1.2.3`): that tag, and
   * each commit's subject and body, newest first, at most 500; and the paths of the files changed since that tag (empty
   * with no tag), at most 2000, with `moreFiles` true when there were more than that.
   */
  history(o: { releaseId: string }): Promise<{ lastTag: string | null; commits: { subject: string; body: string }[]; files: string[]; moreFiles: boolean }>;
  /**
   * Runs one release command in the copy, if it is approved as it is now. `unavailable` is true only when this machine
   * hasn't what it needs to start it (no sandbox, its folder, or the program it starts): what an optional check may be
   * passed over for. A command refused, timed out or failing is never unavailable.
   */
  run(o: { appId: string; releaseId: string; commandId: string; signal?: AbortSignal }): Promise<{ ok: boolean; summary: string; unavailable: boolean }>;
  /** Commits exactly these paths of the copy (files, or folders); anything else changed is refused. */
  commit(o: { releaseId: string; paths: string[]; message: string }): Promise<{ commit: string }>;
  /** Merges the working branch into the released one in the copy (never fast-forward) and tags the merge. */
  mergeAndTag(o: { releaseId: string; message: string; tag: string; tagMessage: string }): Promise<{ merge: string }>;
  /**
   * Pushes the copy's branches and tag to one of the app's remotes in one go: each branch only from `old` (null: the
   * remote has none), never forced; the tag only if the remote has none of that name. Read back afterwards.
   * `already`: the remote had all of it.
   */
  push(o: { appId: string; releaseId: string; remote: string; branches: { name: string; old: string | null }[]; tag?: string }): Promise<{ ok: true; already: boolean } | { ok: false; note: string }>;
  /** Removes the copy and its private refs. */
  discard(o: { appId: string; releaseId: string }): Promise<void>;
}

/** One file of a commit. */
export interface RepoFile {
  path: string;
  size: number;
}

/**
 * Reading an app's repository at one commit, from git's own objects (docs/features/addons.md, "Reading a repository"):
 * never the working tree, the index or a checkout, so work in progress there is neither read nor touched. Only the
 * folders of `apps()` can be read. Files that usually hold secrets (`.env`, keys, certificates, credentials) are never
 * listed, read or searched.
 */
export interface AddonRepoReader {
  /** The branch's commit, fetched from `remote` into its remote-tracking ref first (the one thing written). `fetch.ok` false: the local branch was used, and why. */
  open(o: { appRepo: string; remote: string; branch: string }): Promise<{ commit: string; fetch: { ok: boolean; note: string } }>;
  /** Every ordinary file in the commit, in path order. Links and submodules are left out. */
  files(appRepo: string, commit: string): Promise<RepoFile[]>;
  /** A text file's content as committed. Throws for one that isn't in `files`, is binary, or is over 1 MB. */
  read(appRepo: string, commit: string, path: string): Promise<string>;
  /** Lines holding `text` as it is (any case), at most `max` (200). */
  search(appRepo: string, commit: string, text: string, max?: number): Promise<{ path: string; line: number; text: string }[]>;
  /** The newest tags in the app's repository, newest first. */
  tags(appRepo: string, max?: number): Promise<{ name: string; date: string }[]>;
}

/** One tool an add-on gives a guided chat. `parameters` is a JSON schema of type "object". */
export interface AddonGuidedToolSpec {
  /** Lower case words joined by single `_` (`mark_step`), 2 to 40 long, starting with a letter. At most 8 tools a chat. */
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** What a guided tool's handler is given beside the model's arguments. */
export interface AddonGuidedCall {
  chatId: string;
  signal: AbortSignal;
}

/** A guided tool's handler: what it returns (JSON) is the tool's result. Throwing gives the model the error's message. */
export type AddonGuidedHandler = (args: unknown, call: AddonGuidedCall) => Promise<unknown>;

/**
 * Guided chats (docs/features/guided-chats.md): ordinary chats (attended, unless made `unattended`) an add-on opens to take the user through
 * something, whose only tools are the add-on's own. OtherBench enforces the rest, whatever the add-on or the model
 * does: no file, shell, web, browser, MCP, computer, other-chat or sub-agent tool, no folder, no Auto or Plan mode, no
 * memory, About you, app notes or project memory, and nothing in a message can give the chat more. The add-on's
 * instructions and data are put in the chat's system prompt, the data fenced as information. The user sees which
 * add-on made the chat. A tool call needs no card: it is allowed and audited by OtherBench's guided rule.
 */
export interface AddonGuidedChats {
  /**
   * This add-on's handlers by tool name, for every guided chat it made. Call it in `activate`, every start: OtherBench
   * keeps none across a restart. A tool with no handler answers that the add-on isn't ready.
   */
  handle(handlers: Record<string, AddonGuidedHandler>): void;
  /**
   * Makes a guided chat on this machine. Throws, making nothing, when what it is given doesn't check out. With
   * `unattended`, the add-on works in it with nobody there: its turns are unattended and its prompt tells the model to
   * work to the end. The rules are the same.
   *
   * With `appId` (an id from `apps()`; any other throws) it is listed under that app in the Code tab. That is all the app
   * gives it: no folder, notes, instructions, memory or tools. An OtherBench from before this ignores it.
   */
  createChat(input: { title: string; profileId: string; instructions: string; data: { label: string; text: string }[]; tools: AddonGuidedToolSpec[]; unattended?: boolean; appId?: string | null }): { chatId: string };
  /**
   * Told each time a reply ends in one of this add-on's guided chats; returns an unsubscribe. Optional: an OtherBench
   * without it ignores `unattended` and makes an attended chat, so an add-on that needs one checks for this first.
   */
  onReplyEnded?(cb: (e: { chatId: string; messageId: string; status: MessageStatus }) => void): () => void;
  /**
   * A turn the add-on starts (attended, unless the chat was made `unattended`), its text marked as from the add-on and `data` fenced
   * by OtherBench as information, as in the system prompt. Refused for a chat that isn't this add-on's or has ended,
   * and while a reply is running in it (try again later).
   */
  startTurn(input: { chatId: string; text: string; data?: { label: string; text: string }[] }): Promise<{ messageId: string }>;
  /** Ends the chat: a running reply is stopped, no turn runs in it again, and the chat shows why. */
  end(chatId: string, reason: string): void;
  chatExists(chatId: string): boolean;
  /** This add-on's guided chats on this machine whose chat still exists, oldest first. */
  chats(): { chatId: string; title: string; ended: boolean; endedReason: string | null }[];
}

/** What an add-on is handed. */
export interface AddonHost {
  readonly id: string;
  /** The add-on's own folder for its data (a SQLite file, say). */
  readonly dataFolder: string;
  readonly log: (message: string, err?: unknown) => void;
  /** This machine's secret store, under keys only this add-on can reach. */
  readonly secrets: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  /** This machine's apps, each with its folder here (null when it has none). */
  apps(): { id: string; name: string; folder: string | null }[];
  /** Profiles that aren't archived. */
  profiles(): { id: string; name: string }[];
  defaultProfileId(): string | null;
  machineName(): string;
  readonly jobs: AddonJobRunner;
  readonly git: AddonJobGit;
  /** Reading an app's repository. Optional: an OtherBench from before it has none, so an add-on checks for it. */
  readonly repo?: AddonRepoReader;
  /** Releasing apps. Optional: an OtherBench from before it has none, so an add-on checks for it. */
  readonly release?: AddonReleaser;
  /** Guided chats. Optional: an OtherBench from before them has none, so an add-on checks for it. */
  readonly guided?: AddonGuidedChats;
  /**
   * Its routes, served at `/api/addons/<id>/` behind the same sign-in as the rest of the API, with that prefix taken
   * off the path. A Hono app does; any object with `fetch` will. Call once.
   */
  routes(app: AddonRoutes): void;
  /** True when the request came from this machine (the desktop app, or a server that takes no sign-ins). */
  atThisMachine(c: Context): boolean;
  /** Tells every open window something of this add-on's changed; its settings page re-reads. */
  notify(): void;
  readonly fetch: typeof fetch;
  readonly lookup: (host: string) => Promise<{ address: string; family: number }[]>;
}

/** An add-on's routes: anything that answers a Request, such as a Hono app of its own. */
export interface AddonRoutes {
  fetch(request: Request): Response | Promise<Response>;
}

/** What `main` exports. */
export interface AddonModule {
  activate(host: AddonHost): void | Promise<void>;
  dispose?(): void | Promise<void>;
}
