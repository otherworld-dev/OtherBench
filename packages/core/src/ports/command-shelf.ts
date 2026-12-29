import type { CommandDraft } from '../domain/commands.js';

/** A command in this machine's library. `version` is a hash of its file. */
export interface ShelvedCommand {
  draft: CommandDraft;
  version: string;
  /** Its header has lines OtherBench doesn't use, which `saveProposed` doesn't keep. */
  otherLines: boolean;
}

/** This machine's own commands, as `propose_command` may use them. There is no way to a project's. */
export interface CommandShelf {
  /** The command of this name, null when there is none, or why the file that has the name can't be replaced. */
  look(name: string): Promise<ShelvedCommand | { problem: string } | null>;
  /** Saves a checked draft where `look` found nothing (`seen` null) or that version, and keeps what it replaces in `library/replaced`. Throws, in words, when that isn't so any more. */
  saveProposed(draft: CommandDraft, seen: string | null): Promise<void>;
  /** Whether Claude Code has a command of this name too, which the library's is used instead of. */
  claudeHas(name: string): Promise<boolean>;
}
