import type { DatabaseSync } from 'node:sqlite';
import { MIGRATION_001_INITIAL } from './001-initial.js';
import { MIGRATION_002_GRANT_SOURCE } from './002-grant-source.js';
import { MIGRATION_003_MCP_ENV_REFS } from './003-mcp-env-refs.js';
import { MIGRATION_004_ATTACHMENT_SHA256_INDEX } from './004-attachment-sha256-index.js';
import { MIGRATION_005_MESSAGE_ENGINE_META } from './005-message-engine-meta.js';
import { MIGRATION_006_CHAT_AUTO_MODE } from './006-chat-auto-mode.js';
import { MIGRATION_007_PROJECTS } from './007-projects.js';
import { MIGRATION_008_PROJECT_MEMORY } from './008-project-memory.js';
import { MIGRATION_009_MESSAGE_KEPT_AT } from './009-message-kept-at.js';
import { MIGRATION_010_CHAT_SORT_ORDER } from './010-chat-sort-order.js';
import { MIGRATION_011_NODES_AND_LOCATIONS } from './011-nodes-and-locations.js';
import { MIGRATION_012_PEERS } from './012-peers.js';
import { MIGRATION_013_CHANGE_TRACKING } from './013-change-tracking.js';
import { MIGRATION_014_CHAT_EFFORT } from './014-chat-effort.js';
import { MIGRATION_015_EXTRA_FOLDERS } from './015-extra-folders.js';
import { MIGRATION_016_ARTIFACTS } from './016-artifacts.js';
import { MIGRATION_017_ARTIFACT_VERSION_KIND } from './017-artifact-version-kind.js';
import { MIGRATION_018_PROJECT_DETAILS } from './018-project-details.js';
import { MIGRATION_019_GLOBAL_MEMORY } from './019-global-memory.js';
import { MIGRATION_020_CHAT_PROJECT_PINNED } from './020-chat-project-pinned.js';
import { MIGRATION_021_CHAT_UNREAD } from './021-chat-unread.js';
import { MIGRATION_022_CHAT_PLAN_MODE } from './022-chat-plan-mode.js';
import { MIGRATION_023_SCHEDULES } from './023-schedules.js';
import { MIGRATION_024_ARTIFACT_VERSION_LIVE } from './024-artifact-version-live.js';
import { MIGRATION_025_MCP_OAUTH } from './025-mcp-oauth.js';
import { MIGRATION_026_USAGE_SUBAGENT } from './026-usage-subagent.js';
import { MIGRATION_027_PROJECT_PARENT } from './027-project-parent.js';
import { MIGRATION_028_USAGE_PURPOSE } from './028-usage-purpose.js';
import { MIGRATION_029_APPS } from './029-apps.js';
import { MIGRATION_030_APP_NEXTCLOUD } from './030-app-nextcloud.js';
import { MIGRATION_031_MEDIA_WORKFLOWS } from './031-media-workflows.js';
import { MIGRATION_032_APP_FOLDERS } from './032-app-folders.js';
import { MIGRATION_033_OVERVIEW } from './033-overview.js';
import { MIGRATION_034_CLAUDE_ACCOUNTS } from './034-claude-accounts.js';
import { MIGRATION_035_SCHEDULE_AUTO } from './035-schedule-auto.js';
import { MIGRATION_036_MESSAGE_FINISHED_AT } from './036-message-finished-at.js';
import { MIGRATION_037_REMOTE_SESSIONS } from './037-remote-sessions.js';
import { MIGRATION_038_SCHEDULE_TIME_LIMIT } from './038-schedule-time-limit.js';
import { MIGRATION_039_PUSH_SUBSCRIPTIONS } from './039-push-subscriptions.js';
import { MIGRATION_040_APP_OPEN } from './040-app-open.js';
import { MIGRATION_041_APP_NOTES } from './041-app-notes.js';
import { MIGRATION_042_PROFILE_BROWSER_SITES } from './042-profile-browser-sites.js';
import { MIGRATION_043_FRESH_CHAT_HANDOVER } from './043-fresh-chat-handover.js';
import { MIGRATION_044_CHAT_SENDS } from './044-chat-sends.js';
import { MIGRATION_045_SCHEDULE_PEER_CHANGES } from './045-schedule-peer-changes.js';
import { MIGRATION_046_LOCATION_PATH_SET_HERE } from './046-location-path-set-here.js';
import { MIGRATION_047_SCHEDULE_ATTACHMENTS } from './047-schedule-attachments.js';
import { MIGRATION_048_MODEL_FIRST_SEEN } from './048-model-first-seen.js';
import { MIGRATION_049_CHAT_SEND_REMOTE } from './049-chat-send-remote.js';
import { MIGRATION_050_RESERVED } from './050-reserved.js';
import { MIGRATION_051_JOB_CHATS } from './051-job-chats.js';
import { MIGRATION_052_JOB_APP_CONTEXT } from './052-job-app-context.js';
import { MIGRATION_053_CLOCK_MARK } from './053-clock-mark.js';
import { MIGRATION_054_MESSAGE_FTS_ON_TEXT_CHANGE } from './054-message-fts-on-text-change.js';
import { MIGRATION_055_MESSAGE_STREAMING_INDEX } from './055-message-streaming-index.js';
import { MIGRATION_056_REOFFER_USAGE } from './056-reoffer-usage.js';
import { MIGRATION_057_SYNC_PEER_CURSOR } from './057-sync-peer-cursor.js';
import { MIGRATION_058_USAGE_CONTEXT_TOKENS } from './058-usage-context-tokens.js';
import { MIGRATION_059_GUIDED_CHATS } from './059-guided-chats.js';
import { MIGRATION_060_CHAT_LOCK } from './060-chat-lock.js';
import { MIGRATION_061_ARTIFACT_VERSION_SOURCE_ATTACHMENT } from './061-artifact-version-source-attachment.js';
import { MIGRATION_062_GUIDED_UNATTENDED } from './062-guided-unattended.js';
import { MIGRATION_063_RELEASE_COMMANDS } from './063-release-commands.js';
import { MIGRATION_064_LOCATION_CHAT_PREFIX } from './064-location-chat-prefix.js';
import { MIGRATION_065_RELEASE_COMMAND_OPTIONAL } from './065-release-command-optional.js';
import { MIGRATION_066_RELEASE_COMMAND_EMULATOR } from './066-release-command-emulator.js';
import { MIGRATION_067_APP_REMOTES } from './067-app-remotes.js';
import { MIGRATION_068_CHAT_NOTES } from './068-chat-notes.js';
import { MIGRATION_069_ENGINE_SESSIONS } from './069-engine-sessions.js';
import { MIGRATION_070_SETUP_CHANGES } from './070-setup-changes.js';
import { MIGRATION_071_PROFILE_SKILLS_OFF } from './071-profile-skills-off.js';
import { newestBackup } from '../backup.js';
import type { Migration } from './types.js';

export type { Migration } from './types.js';

export const MIGRATIONS: Migration[] = [
  { version: 1, name: '001-initial', sql: MIGRATION_001_INITIAL },
  { version: 2, name: '002-grant-source', sql: MIGRATION_002_GRANT_SOURCE },
  MIGRATION_003_MCP_ENV_REFS,
  { version: 4, name: '004-attachment-sha256-index', sql: MIGRATION_004_ATTACHMENT_SHA256_INDEX },
  { version: 5, name: '005-message-engine-meta', sql: MIGRATION_005_MESSAGE_ENGINE_META },
  { version: 6, name: '006-chat-auto-mode', sql: MIGRATION_006_CHAT_AUTO_MODE },
  { version: 7, name: '007-projects', sql: MIGRATION_007_PROJECTS },
  { version: 8, name: '008-project-memory', sql: MIGRATION_008_PROJECT_MEMORY },
  { version: 9, name: '009-message-kept-at', sql: MIGRATION_009_MESSAGE_KEPT_AT },
  { version: 10, name: '010-chat-sort-order', sql: MIGRATION_010_CHAT_SORT_ORDER },
  MIGRATION_011_NODES_AND_LOCATIONS,
  MIGRATION_012_PEERS,
  MIGRATION_013_CHANGE_TRACKING,
  { version: 14, name: '014-chat-effort', sql: MIGRATION_014_CHAT_EFFORT },
  { version: 15, name: '015-extra-folders', sql: MIGRATION_015_EXTRA_FOLDERS },
  MIGRATION_016_ARTIFACTS,
  MIGRATION_017_ARTIFACT_VERSION_KIND,
  { version: 18, name: '018-project-details', sql: MIGRATION_018_PROJECT_DETAILS },
  MIGRATION_019_GLOBAL_MEMORY,
  { version: 20, name: '020-chat-project-pinned', sql: MIGRATION_020_CHAT_PROJECT_PINNED },
  { version: 21, name: '021-chat-unread', sql: MIGRATION_021_CHAT_UNREAD },
  { version: 22, name: '022-chat-plan-mode', sql: MIGRATION_022_CHAT_PLAN_MODE },
  MIGRATION_023_SCHEDULES,
  { version: 24, name: '024-artifact-version-live', sql: MIGRATION_024_ARTIFACT_VERSION_LIVE },
  MIGRATION_025_MCP_OAUTH,
  MIGRATION_026_USAGE_SUBAGENT,
  MIGRATION_027_PROJECT_PARENT,
  MIGRATION_028_USAGE_PURPOSE,
  MIGRATION_029_APPS,
  MIGRATION_030_APP_NEXTCLOUD,
  MIGRATION_031_MEDIA_WORKFLOWS,
  MIGRATION_032_APP_FOLDERS,
  MIGRATION_033_OVERVIEW,
  MIGRATION_034_CLAUDE_ACCOUNTS,
  MIGRATION_035_SCHEDULE_AUTO,
  MIGRATION_036_MESSAGE_FINISHED_AT,
  MIGRATION_037_REMOTE_SESSIONS,
  MIGRATION_038_SCHEDULE_TIME_LIMIT,
  MIGRATION_039_PUSH_SUBSCRIPTIONS,
  MIGRATION_040_APP_OPEN,
  MIGRATION_041_APP_NOTES,
  MIGRATION_042_PROFILE_BROWSER_SITES,
  MIGRATION_043_FRESH_CHAT_HANDOVER,
  MIGRATION_044_CHAT_SENDS,
  MIGRATION_045_SCHEDULE_PEER_CHANGES,
  MIGRATION_046_LOCATION_PATH_SET_HERE,
  MIGRATION_047_SCHEDULE_ATTACHMENTS,
  MIGRATION_048_MODEL_FIRST_SEEN,
  MIGRATION_049_CHAT_SEND_REMOTE,
  MIGRATION_050_RESERVED,
  MIGRATION_051_JOB_CHATS,
  MIGRATION_052_JOB_APP_CONTEXT,
  MIGRATION_053_CLOCK_MARK,
  MIGRATION_054_MESSAGE_FTS_ON_TEXT_CHANGE,
  MIGRATION_055_MESSAGE_STREAMING_INDEX,
  MIGRATION_056_REOFFER_USAGE,
  MIGRATION_057_SYNC_PEER_CURSOR,
  MIGRATION_058_USAGE_CONTEXT_TOKENS,
  MIGRATION_059_GUIDED_CHATS,
  MIGRATION_060_CHAT_LOCK,
  { version: 61, name: '061-artifact-version-source-attachment', sql: MIGRATION_061_ARTIFACT_VERSION_SOURCE_ATTACHMENT },
  MIGRATION_062_GUIDED_UNATTENDED,
  MIGRATION_063_RELEASE_COMMANDS,
  MIGRATION_064_LOCATION_CHAT_PREFIX,
  MIGRATION_065_RELEASE_COMMAND_OPTIONAL,
  MIGRATION_066_RELEASE_COMMAND_EMULATOR,
  MIGRATION_067_APP_REMOTES,
  MIGRATION_068_CHAT_NOTES,
  MIGRATION_069_ENGINE_SESSIONS,
  MIGRATION_070_SETUP_CHANGES,
  MIGRATION_071_PROFILE_SKILLS_OFF,
];

/** The schema version a fully migrated database has: compared between machines before syncing. */
export const SCHEMA_VERSION = Math.max(...MIGRATIONS.map((m) => m.version));

/**
 * Thrown by {@link runMigrations} for a database whose schema is newer than
 * this build's (an older OtherBench started on data a newer one has used).
 * Opening it anyway would run this build's queries against tables it doesn't
 * know, so startup stops here with a message for the person at the machine.
 */
export class NewerDatabaseError extends Error {
  constructor(
    readonly databaseVersion: number,
    readonly buildVersion: number,
    /** A copy from before an upgrade that this build can open, if there is one. */
    readonly backup: string | null
  ) {
    super(
      `This database was made by a newer OtherBench (schema ${databaseVersion}; this version only knows up to ${buildVersion}), so it was not opened. ` +
        'Update OtherBench to the version that last used it.' +
        (backup ? ` To stay on this version instead, a copy from before the upgrade is at "${backup}" (anything done since is not in it).` : '')
    );
    this.name = 'NewerDatabaseError';
  }
}

/**
 * Applies every migration in `migrations` (defaults to {@link MIGRATIONS})
 * whose version is greater than the database's current `PRAGMA user_version`,
 * in ascending version order. Each migration's `sql`/`run` (see
 * {@link Migration}) execute inside their own transaction: a failure rolls
 * back that migration's statements entirely and the error propagates,
 * leaving `user_version` at whatever it was before that migration started.
 * A migration's `postCommit`, if any, then runs immediately after --
 * outside that transaction, since SQLite refuses some statements
 * (`VACUUM`, `PRAGMA wal_checkpoint`) inside one. Re-running with nothing
 * pending is a no-op.
 *
 * A `postCommit` failure (disk pressure, or another process holding the
 * database for `VACUUM`/`wal_checkpoint`) is caught and logged rather than
 * left to propagate: the migration's own transaction already committed by
 * this point (`user_version` was already advanced), so throwing here would
 * fail `createContainer`/server startup for something that, unlike the
 * migration itself, is NOT required for correctness of the schema -- e.g.
 * migration 003's postCommit only scrubs plaintext residue left behind by
 * the migration, it doesn't change any row's live value. Re-running
 * `runMigrations` after a `postCommit` failure will NOT retry it: the
 * migration's version is already <= the database's `user_version`, so the
 * loop skips it entirely on the next run. That's why this is logged loudly
 * (naming the migration and what was skipped) instead of swallowed --
 * silently sailing through would otherwise leave a user with no way to
 * know the scrub never happened.
 *
 * A database already past the newest migration in `migrations` was made by a
 * newer build: that throws {@link NewerDatabaseError} and changes nothing.
 * (A version in between, like the 50 three betas left, is an older database.)
 */
export function runMigrations(db: DatabaseSync, migrations: Migration[] = MIGRATIONS): void {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const currentVersion = (db.prepare('PRAGMA user_version').get() as { user_version: number })
    .user_version;

  const newest = sorted[sorted.length - 1]?.version ?? 0;
  if (currentVersion > newest) {
    throw new NewerDatabaseError(currentVersion, newest, newestBackup(db.location() ?? ':memory:', newest));
  }

  for (const migration of sorted) {
    if (migration.version <= currentVersion) continue;

    db.exec('BEGIN');
    try {
      if (migration.sql) db.exec(migration.sql);
      migration.run?.(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (migration.postCommit) {
      try {
        migration.postCommit(db);
      } catch (err) {
        console.error(
          `[migrations] Migration ${migration.version} (${migration.name}) committed successfully, but its ` +
            `postCommit step failed and was skipped: ${err instanceof Error ? err.message : String(err)}. ` +
            'Startup is continuing -- the migration itself is applied -- but whatever postCommit does for this ' +
            'migration (see its own comments) did NOT run, and will NOT be retried automatically: the migration ' +
            'will not re-apply on a future startup. If this is migration 003, plaintext env values dropped by the ' +
            'rename may still be recoverable from the database/WAL files on disk until something else reclaims ' +
            'that space -- investigate the error above, then re-run its postCommit manually if needed.',
          err
        );
      }
    }
  }
}
