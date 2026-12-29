import type { EngineGroup } from '../../domain/engine-traits.js';

// --- app settings ----------------------------------------------------------------

/** App-wide settings (one set per database). Defaults: `DEFAULT_APP_SETTINGS`. */
export interface AppSettings {
  /** The profile both memory summarisers run on; null = the project's default profile (project notes), then the app default. */
  memoryProfileId: string | null;
  /** False turns GitHub off on this machine: no Issues, no inbox, and the server never runs `gh` (Settings, Features). */
  githubEnabled: boolean;
  /** False turns Nextcloud off on this machine: no Deck, Wiki or Links, and the server never calls Nextcloud. */
  nextcloudEnabled: boolean;
  /**
   * "Let paired machines start and approve computer use" (Settings, Machines), off by default. On: a paired machine
   * may ask to start a computer-use session here (this machine's own start dialog asks, naming that machine), send
   * messages and answer cards while one is in control. Off: it can still see a session here and Stop it, nothing
   * more. Only switched on with an OK in this machine's desktop app's native dialog (`HostConfirm`); off from anywhere that
   * reaches Settings. It never switches computer use itself on. Machine-local and never synced, like every setting.
   */
  peerComputerControl: boolean;
  /**
   * "Let paired machines manage this machine's schedules" (Settings, Machines), off by default. On: a paired machine
   * may run, pause, resume, edit, delete and create this machine's schedules over the peer listener, through the same
   * checks as `/api/schedules`, and read their prompts to edit them; each change is recorded with that machine
   * (`ScheduleRepo.recordPeerChange`). Off: it only sees what a Schedules row shows and each schedule's run history.
   * Machine-local and never synced, like every setting, and the peer listener has no settings route, so only this
   * machine can turn it on.
   */
  peerScheduleControl: boolean;
  /**
   * "Let chats on paired machines send work to chats here" (Settings, Machines), off by default (spec
   * 2026-11-13-chat-sends-across-machines-design). On: a chat on a paired machine may hand `message_chats` work to a
   * chat or app here, which starts on it by itself. Read on every handover. Machine-local and never synced, and the
   * peer listener has no settings route, so only this machine can turn it on.
   */
  peerChatSends: boolean;
  /**
   * Remote access from the desktop app (Settings, Remote access; docs/features/remote-access-desktop.md), off by
   * default. On: the desktop app's server also listens on this machine's network address over https, behind the
   * sign-in password, for the Android app and other devices. Only switched on with an OK in this machine's desktop
   * app's native dialog (`HostConfirm`); off from anywhere. Machine-local and never synced, like every setting.
   */
  remoteAccess: boolean;
  /** The port remote access listens on. */
  remoteAccessPort: number;
  /** The address of this machine remote access listens on; null picks the machine's private network address. */
  remoteAccessAddress: string | null;
  /** Offer a fresh chat when a Claude Code chat's calls read more than `handoverThresholdTokens` (spec 2026-11-06-fresh-chat-handover-design). */
  handoverEnabled: boolean;
  /** The context size per call, in tokens, from which the fresh chat card shows. */
  handoverThresholdTokens: number;
  /**
   * The chat agenda (spec 2026-12-07-chat-agenda-design), off by default: on, chats are offered `set_chat_agenda` and
   * the Code panel's Agenda tab and the Inspector's Agenda section show what it wrote. Read on every turn.
   */
  chatAgenda: boolean;
  /**
   * Chat notes (spec 2026-12-09-chat-notes-design), off by default: on, the Inspector shows a My notes section where the
   * user keeps their own note on each chat. UI only; the note is never sent to a model either way.
   */
  chatNotes: boolean;
  /**
   * Git safety rules (docs/features/git-rules.md), off by default: on, no AI's shell command may commit straight to
   * main, force-push, or push private branches to GitHub (`domain/git-rules.ts`). Read on every command, on the
   * machine that runs it. Machine-local and never synced, like every setting.
   */
  gitRules: boolean;
  /**
   * The parts of the Code panel's Nextcloud tab (spec 2026-12-08-nextcloud-tab-design), each on by default and only
   * shown while `nextcloudEnabled` is on too. UI only: the model's Nextcloud tools and the Overview don't read them.
   * With Deck off, "d123" in a message is plain text and an Overview card opens in Nextcloud in the browser.
   */
  nextcloudDeck: boolean;
  nextcloudWiki: boolean;
  nextcloudLinks: boolean;
  /**
   * Copy each app's notes to its Collectives wiki page (`AppNotesService`), on by default. Off: no copy and no retry,
   * and the Notes tab says so. Only matters while `nextcloudEnabled` is on and the app has a wiki page.
   */
  appNotesToCollectives: boolean;
  /**
   * What a Deck card's "Start a chat on this" sends at once, e.g. `/start {card}` (`{card}` becomes `d123`; without it
   * the ref goes on the end). Empty, the default, leaves the card in the new chat's box unsent (`fillStartCommand`).
   */
  deckStartCommand: string;
  /** The same for a GitHub issue's, with `{issue}` becoming `#45`. */
  issueStartCommand: string;
  /**
   * The profile "Carry on with..." offers for each AI (Settings, Profiles), by profile id; a group left out uses its
   * first profile (`carryOnTargets`). Machine-local and never synced, like every setting, so an id here may be of a
   * profile deleted on a paired machine: whoever reads it falls back.
   */
  engineDefaults: Partial<Record<EngineGroup, string>>;
}

export interface SettingsRepo {
  get(): AppSettings;
  /** Applies the keys `patch` defines and returns the full settings. */
  update(patch: Partial<AppSettings>): AppSettings;
  /**
   * A machine-local value kept beside the settings (the same `app_setting`
   * table, never synced and never in `get()`), e.g. the sandbox's state
   * (key `sandbox`). Null when unset or unreadable.
   */
  getValue(key: string): unknown;
  /** Stores `value` as JSON under `key`; null removes it. Throws for an AppSettings key, which `update()` owns. */
  setValue(key: string, value: unknown): void;
}
