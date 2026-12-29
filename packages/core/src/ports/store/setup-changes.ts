/** One file that sets up an AI, as it was before a reply's commands and after. */
export interface SetupFile {
  /** Relative to the change's folder, with `/`. */
  path: string;
  /** Its bytes before; null when there was no file, or none were kept (`beforeHash` tells which). May hold a token: local, never logged, never sent to a model. */
  before: Uint8Array | null;
  /** A fingerprint of what was there before; null when nothing was. */
  beforeHash: string | null;
  /** The same for what is there after; null when it is gone, or while the reply still runs. */
  afterHash: string | null;
}

/**
 * `open`: the reply is still running (or the server died during it), and `files` is every setup file as it was.
 * `waiting`: `files` is what changed, and the user hasn't answered. `kept` and `undone`: answered, no files left.
 */
export type SetupChangeState = 'open' | 'waiting' | 'kept' | 'undone';

/**
 * How much of a folder was looked at: all of it; all but what a setup link leading out of it leads to (`links`); only
 * its top and the setup folders there; or less than that.
 */
export type SetupChecked = 'all' | 'links' | 'top' | 'part';

/** What a reply's commands changed in one folder's setup files (docs/features/setup-changes.md). */
export interface SetupChange {
  id: string;
  chatId: string;
  messageId: string;
  /** Links resolved. */
  folder: string;
  state: SetupChangeState;
  /** Below `all` when there were too many files, or one couldn't be read. */
  checked: SetupChecked;
  createdAt: number;
  files: SetupFile[];
  /** A waiting change: the setup files that are as they were (`afterHash` is `beforeHash`), kept to notice and undo a later change to one. Never on the card. */
  rest: SetupFile[];
}

/**
 * Setup changes (migration 070): local to this machine, never synced. They
 * outlive their chat and message: a change nobody answered must still hold
 * Claude Code back after the chat is deleted.
 */
export interface SetupChangeStore {
  /** Stores an `open` change with every setup file as it is now. */
  create(change: Omit<SetupChange, 'state' | 'rest'>): void;
  get(id: string): SetupChange | null;
  /** The changes in these states without their files, in the order they were created, whatever the clock said. */
  list(states: readonly SetupChangeState[]): Omit<SetupChange, 'files' | 'rest'>[];
  /** What `path` counts as having been, in an open change's `files`; in a waiting one it is in `rest` from then on, and no longer in `files`. A null `beforeHash` means no file. */
  setBefore(id: string, file: Omit<SetupFile, 'afterHash'>): void;
  /** An open or waiting change is `waiting` with only `files` and `rest`; everything else kept for it goes. */
  finish(id: string, result: { files: SetupFile[]; rest: SetupFile[]; checked: SetupChecked }): void;
  /** A waiting change is answered, and its files' bytes go. */
  answer(id: string, state: 'kept' | 'undone'): void;
  remove(id: string): void;
  /** Drops the rows already answered. */
  clearAnswered(): void;
}

/** One changed file as the card shows it. */
export interface SetupFileView {
  path: string;
  kind: 'created' | 'changed' | 'deleted';
  /** The text on each side; both null when it can't be shown (`note` says why). A created file has no before, a deleted one no after. */
  before: string | null;
  after: string | null;
  /** Why it can't be shown, or can't be undone. */
  note: string | null;
  undoable: boolean;
}

export interface SetupChangeView {
  id: string;
  chatId: string;
  messageId: string;
  folder: string;
  checkedAll: boolean;
  createdAt: number;
  /** Stands for exactly what is shown: an answer names it, and is refused once the files differ from it. */
  version: string;
  /** The reply that made it is still running, so it can't be answered yet. */
  running: boolean;
  files: SetupFileView[];
}
