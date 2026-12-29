/** What the Skills page (Settings) and a chat's waiting skills are told: `/api/library` (server/src/routes/library.ts). */
import type { CommandDraft } from '../domain/commands.js';
import type { Skill } from '../domain/skills.js';

/**
 * What Claude Code has of a library skill. 'copied': OtherBench's copy. 'own-copy': a folder of that name OtherBench
 * didn't make. 'from-plugin': an installed plugin's. 'edited': OtherBench's copy, changed since. 'off': nothing.
 */
export type SkillCopyState = 'copied' | 'own-copy' | 'from-plugin' | 'edited' | 'off';

/** Something in a source folder that isn't imported. */
export interface SkillLeftOut {
  path: string;
  why: 'secret' | 'git' | 'node_modules' | 'marker';
}

/** A skill in a folder the user picked, as it would be imported: `hash` and everything else are of what is not left out. */
export interface ImportableSkill extends Skill {
  files: number;
  bytes: number;
  paths: string[];
  /** Its instructions, cut at `MAX_SKILL_TEXT`. */
  text: string;
  textCut: boolean;
  /** Its licence file's text, or its plugin's; null when there is none. */
  licenceText: string | null;
  /** Its licence ties it to Anthropic's services, so it can't be imported. */
  tied: boolean;
  leftOut: SkillLeftOut[];
  /** The library has something at this name. */
  exists: boolean;
  /**
   * What the library has there, for `replace` in the import: replacing is agreed to for exactly that. Null when nothing.
   */
  existing: { version: string; is: 'same' | 'as-imported' | 'edited' | 'not-imported' } | null;
}

export interface SkillImportPreview {
  /** The folder with links followed: the one looked at, and to import from. */
  folder: string;
  skills: ImportableSkill[];
  problems: string[];
}

/** One skill to import: `hash` as the preview gave it, `replace` the `existing.version` the user agreed to replace. */
export interface SkillPick {
  name: string;
  hash: string;
  replace?: string;
}

export interface SkillImportResult {
  imported: string[];
  /** What the library had before, and where it is now. */
  replaced: { name: string; to: string }[];
  failed: { name: string; problem: string }[];
}

/** A newer version of the plugin a skill was imported from: `from` is the skill's folder in it. */
export interface NewerSkill {
  name: string;
  from: string;
  version: string;
}

/** A skill on this machine, as the Skills page lists it. */
export interface LibrarySkill {
  name: string;
  description: string;
  /** In a few words, or null: none was found. */
  licence: string | null;
  hash: string;
  folder: string;
  /** Where it was imported from, or null. `edited`: changed in the library since. */
  imported: { from: string; edited: boolean } | null;
  /** In each Claude config folder. Empty when this OtherBench keeps no copies. */
  claude: { folder: string; state: SkillCopyState; why: string | null }[];
  /** `Skill.leftOutForClaude`. */
  leftOutForClaude?: string[];
  newer: NewerSkill | null;
}

export interface SkillLibraryView {
  skills: LibrarySkill[];
  /** Whether this window may change the library: only the desktop app's own may. */
  canChange: boolean;
  problems: { folder: string; problem: string }[];
  /** Where a skill or a copy that is replaced or removed goes. */
  replacedFolder: string;
}

/** One skill's text and files, to look at. */
export interface SkillView {
  name: string;
  description: string;
  licence: string | null;
  licenceText: string | null;
  text: string;
  textCut: boolean;
  paths: string[];
  /** `Skill.leftOutForClaude`. */
  leftOutForClaude?: string[];
}

/** A project's own skills that wait to be allowed. `hash` is of everything in `folder`, and what allowing them sends back. */
export interface WaitingSkills {
  folder: string;
  hash: string;
  skills: SkillView[];
}

/** A project's own commands that wait to be allowed, whole; apart from its skills. `hash` as for them. */
export interface WaitingCommands {
  folder: string;
  hash: string;
  commands: { name: string; description: string; argumentHint: string; text: string }[];
  /** What else is in the folder, and not used as a command. */
  others: string[];
  /** What can't be used, by its name in the folder, and why. There may be nothing else. */
  broken: { name: string; problem: string }[];
}

/** A command on this machine, whole, as the Commands page shows and changes it. */
export interface LibraryCommand extends CommandDraft {
  /** Of its file: sent back with a change, which is refused when the file is another by then. */
  version: string;
  /** Claude Code has a command of this name too, and this one is used instead. */
  claudeToo: boolean;
}

export interface CommandLibraryView {
  commands: LibraryCommand[];
  /** Whether this window may change them: only the desktop app's own may. */
  canChange: boolean;
  /** `name`: the command that file would be; null for something else, such as the whole folder. */
  problems: { path: string; name: string | null; problem: string }[];
  folder: string;
  /** Where a command that is deleted or replaced goes. */
  replacedFolder: string;
  /** Command names Claude Code has too. */
  claudeNames: string[];
}

/** A project whose own skills or commands were allowed. `elsewhere`: on another computer, so it wasn't looked at. */
export interface AllowedProject {
  /** The library folder in it, which taking it back names. */
  folder: string;
  project: string;
  kind: 'skills' | 'commands';
  state: 'there' | 'gone' | 'elsewhere';
}

/** The most of a skill's or a licence's text that is shown. */
export const MAX_SKILL_TEXT = 60_000;
