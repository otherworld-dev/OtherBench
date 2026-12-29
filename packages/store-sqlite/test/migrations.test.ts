import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { runMigrations, MIGRATIONS, NewerDatabaseError, SCHEMA_VERSION, type Migration } from '../src/migrations/index.js';
import { MCP_OAUTH_ALREADY_THERE } from '../src/migrations/025-mcp-oauth.js';
import { USAGE_SUBAGENT_ALREADY_THERE } from '../src/migrations/026-usage-subagent.js';
import type { DatabaseSync } from 'node:sqlite';
import { encodeHlc } from '@otherbench/core/domain/hlc.js';
import { SqliteStore } from '../src/store.js';

function freshDb(): DatabaseSync {
  return openDatabase(':memory:');
}

function userVersion(db: DatabaseSync): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all() as {
    name: string;
  }[]).map((r) => r.name);
}

describe('runMigrations', () => {
  it('numbers migrations uniquely in ascending order with no gaps, ending with the Cowork-parity ones after chat-unread', () => {
    const versions = MIGRATIONS.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect([...versions].sort((a, b) => a - b)).toEqual(versions);
    for (const m of MIGRATIONS) expect(m.name.startsWith(String(m.version).padStart(3, '0') + '-')).toBe(true);
    expect(versions).toEqual(versions.map((_, i) => i + 1));
    expect(MIGRATIONS.slice(-43).map((m) => m.name)).toEqual(['029-apps', '030-app-nextcloud', '031-media-workflows', '032-app-folders', '033-overview', '034-claude-accounts', '035-schedule-auto', '036-message-finished-at', '037-remote-sessions', '038-schedule-time-limit', '039-push-subscriptions', '040-app-open', '041-app-notes', '042-profile-browser-sites', '043-fresh-chat-handover', '044-chat-sends', '045-schedule-peer-changes', '046-location-path-set-here', '047-schedule-attachments', '048-model-first-seen', '049-chat-send-remote', '050-reserved', '051-job-chats', '052-job-app-context', '053-clock-mark', '054-message-fts-on-text-change', '055-message-streaming-index', '056-reoffer-usage', '057-sync-peer-cursor', '058-usage-context-tokens', '059-guided-chats', '060-chat-lock', '061-artifact-version-source-attachment', '062-guided-unattended', '063-release-commands', '064-location-chat-prefix', '065-release-command-optional', '066-release-command-emulator', '067-app-remotes', '068-chat-notes', '069-engine-sessions', '070-setup-changes', '071-profile-skills-off']);
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version <= 20));
      expect(userVersion(db)).toBe(20);
      runMigrations(db);
      expect(userVersion(db)).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(71);
      const cols = (db.prepare('PRAGMA table_info(chat)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).toEqual(expect.arrayContaining(['claude_account', 'account_auto_switch', 'context_tokens', 'handover_ask_at', 'handover_suggest']));
    } finally {
      db.close();
    }
  });

  describe('databases migrated under an older numbering (docs/HANDOVER.md, "Integration")', () => {
    const columns = (db: DatabaseSync, table: string): string[] =>
      (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((r) => r.name);
    /** A database as a branch left it: migrated to `version` here, plus mcp_server.oauth, at `userVersionThen`. */
    function oldDb(version: number, userVersionThen: number): DatabaseSync {
      const db = freshDb();
      runMigrations(db, MIGRATIONS.filter((m) => m.version <= version));
      db.exec('ALTER TABLE mcp_server ADD COLUMN oauth TEXT');
      db.exec(`PRAGMA user_version = ${userVersionThen}`);
      return db;
    }

    it('refuses a remote-access database at 22 with the pointer, not a bare duplicate-column error, after committing 023 and 024', () => {
      const db = oldDb(20, 22);
      try {
        expect(() => runMigrations(db)).toThrow(MCP_OAUTH_ALREADY_THERE);
        expect(MCP_OAUTH_ALREADY_THERE).toMatch(/"Integration \(feat\/cowork-parity-all\)" in docs\/HANDOVER\.md/);
        // Each migration commits on its own: it is left at 24, plan_mode still missing.
        expect(userVersion(db)).toBe(24);
        expect(columns(db, 'chat')).not.toContain('plan_mode');
        // The hand fix for that state keeps the sign-in data.
        db.exec('ALTER TABLE chat ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0; PRAGMA user_version = 25;');
        runMigrations(db);
        // 026 (the sub-agent usage column) and later ones still follow the hand fix.
        expect(userVersion(db)).toBe(SCHEMA_VERSION);
        expect(columns(db, 'usage')).toContain('subagent_call_id');
        expect(columns(db, 'artifact_version')).toContain('live');
        expect(tableNames(db)).toContain('schedule');
      } finally {
        db.close();
      }
    });

    it('a remote-access database never opened here is fixed by dropping oauth and going back to 20', () => {
      const db = oldDb(20, 22);
      try {
        db.exec('ALTER TABLE mcp_server DROP COLUMN oauth; PRAGMA user_version = 20;');
        runMigrations(db);
        expect(userVersion(db)).toBe(SCHEMA_VERSION);
        expect(columns(db, 'chat')).toContain('plan_mode');
        expect(columns(db, 'mcp_server')).toContain('oauth');
      } finally {
        db.close();
      }
    });

    it('refuses a pre-live integration database at 24, and its hand fix adds the live column', () => {
      const db = oldDb(23, 24);
      try {
        expect(() => runMigrations(db)).toThrow(MCP_OAUTH_ALREADY_THERE);
        expect(userVersion(db)).toBe(24);
        db.exec('ALTER TABLE artifact_version ADD COLUMN live TEXT; PRAGMA user_version = 25;');
        runMigrations(db);
        expect(userVersion(db)).toBe(SCHEMA_VERSION);
        expect(columns(db, 'artifact_version')).toContain('live');
        expect(columns(db, 'chat')).toContain('plan_mode');
      } finally {
        db.close();
      }
    });

    /** A database as feat/office-files-build left it once sub-agents landed: dev's 20, plus usage.subagent_call_id, at 22. */
    function subagentsDb(): DatabaseSync {
      const db = freshDb();
      runMigrations(db, MIGRATIONS.filter((m) => m.version <= 20));
      db.exec('ALTER TABLE usage ADD COLUMN subagent_call_id TEXT');
      db.exec('PRAGMA user_version = 22');
      return db;
    }

    it('refuses a sub-agents database at 22 with the pointer, not a bare duplicate-column error, after committing 023 to 025', () => {
      const db = subagentsDb();
      try {
        expect(() => runMigrations(db)).toThrow(USAGE_SUBAGENT_ALREADY_THERE);
        expect(USAGE_SUBAGENT_ALREADY_THERE).toMatch(/"Integration \(feat\/cowork-parity-all\)" in docs\/HANDOVER\.md/);
        // Each migration commits on its own: it is left at 25, plan_mode still missing.
        expect(userVersion(db)).toBe(25);
        expect(columns(db, 'chat')).not.toContain('plan_mode');
        // Opening it again changes nothing and refuses the same way.
        expect(() => runMigrations(db)).toThrow(USAGE_SUBAGENT_ALREADY_THERE);
        expect(userVersion(db)).toBe(25);
        // The hand fix for that state keeps the sub-agent usage rows' marks.
        db.exec('ALTER TABLE chat ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0; PRAGMA user_version = 26;');
        runMigrations(db);
        expect(userVersion(db)).toBe(SCHEMA_VERSION);
        expect(columns(db, 'chat')).toContain('plan_mode');
        expect(columns(db, 'usage')).toContain('subagent_call_id');
        expect(columns(db, 'artifact_version')).toContain('live');
        expect(columns(db, 'mcp_server')).toContain('oauth');
        expect(tableNames(db)).toContain('schedule');
      } finally {
        db.close();
      }
    });

    it('a sub-agents database never opened here is fixed by dropping the column and going back to 20', () => {
      const db = subagentsDb();
      try {
        db.exec('ALTER TABLE usage DROP COLUMN subagent_call_id; PRAGMA user_version = 20;');
        runMigrations(db);
        expect(userVersion(db)).toBe(SCHEMA_VERSION);
        expect(columns(db, 'chat')).toContain('plan_mode');
        expect(columns(db, 'usage')).toContain('subagent_call_id');
      } finally {
        db.close();
      }
    });
  });

  it('mcp-oauth adds mcp_server.oauth, empty for every existing server', () => {
    const mcpOauth = MIGRATIONS.find((m) => m.name.endsWith('mcp-oauth'));
    expect(mcpOauth).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < mcpOauth!.version));
      db.exec(`INSERT INTO mcp_server (id, name, transport) VALUES ('s1', 'Old', 'http')`);
      runMigrations(db);
      expect(db.prepare(`SELECT oauth FROM mcp_server WHERE id = 's1'`).get()).toEqual({ oauth: null });
    } finally {
      db.close();
    }
  });

  it('061 adds the attachment an artifact version was copied from, null for the versions already there', () => {
    const db = openDatabase(':memory:');
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 60));
    runMigrations(db);
    expect((db.prepare("SELECT name FROM pragma_table_info('artifact_version')").all() as { name: string }[]).map((c) => c.name)).toContain('source_attachment_id');
  });

  it('062 leaves the guided chats already there attended', () => {
    const db = openDatabase(':memory:');
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 61));
    db.exec("INSERT INTO guided_chat (chat_id, addon_id, addon_name, instructions, data_json, tools_json, created_at) VALUES ('c', 'a', 'A', '', '[]', '[]', 1)");
    runMigrations(db);
    expect(db.prepare('SELECT unattended FROM guided_chat').get()).toEqual({ unattended: 0 });
  });

  it('016 adds the artifact tables, tracked for sync', () => {
    const db = openDatabase(':memory:');
    runMigrations(db);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['artifact', 'artifact_version']));
    const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sync_artifact%'").all() as { name: string }[]).map((t) => t.name);
    expect(triggers.sort()).toEqual(['sync_artifact_ad', 'sync_artifact_ai', 'sync_artifact_au', 'sync_artifact_version_ad', 'sync_artifact_version_ai', 'sync_artifact_version_au']);
  });

  it("017 gives each artifact version its own kind and language, filled from its artifact, without logging a sync change", () => {
    const db = openDatabase(':memory:');
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 16));
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare("INSERT INTO artifact (id, chat_id, slug, kind, language, created_at) VALUES ('a1', 'c1', 'lib', 'code', 'py', 1)").run();
    db.prepare("INSERT INTO artifact_version (id, artifact_id, number, title, content, made_by, message_id, parent_version_id, created_at) VALUES ('v1', 'a1', 1, 'Lib', 'x', 'model', NULL, NULL, 2)").run();
    const logged = (): number => (db.prepare("SELECT COUNT(*) AS n FROM change_log WHERE tbl = 'artifact_version'").get() as { n: number }).n;
    const before = logged();
    runMigrations(db);
    expect(db.prepare("SELECT kind, language FROM artifact_version WHERE id = 'v1'").get()).toEqual({ kind: 'code', language: 'py' });
    expect(logged()).toBe(before);
  });

  it('usage-subagent adds a nullable usage.subagent_call_id', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('usage-subagent'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db);
      const columns = db.prepare('PRAGMA table_info(usage)').all() as { name: string; notnull: number }[];
      expect(columns.find((c) => c.name === 'subagent_call_id')).toMatchObject({ notnull: 0 });
      expect(userVersion(db)).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));
    } finally {
      db.close();
    }
  });

  it('location-path-set-here takes no existing path as set here, whatever its stamp says, until it is set again', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 46));
      const self = (db.prepare('SELECT id FROM node_self').get() as { id: string }).id;
      db.exec(`INSERT INTO location (id, name) VALUES ('mine', 'Mine'), ('adopted', 'Adopted'), ('theirs', 'Theirs')`);
      db.exec(`INSERT INTO location_path (location_id, node_id, path, hlc) VALUES
        ('mine', '${self}', '/mine', '0000000000001-0000-${self}'),
        ('adopted', '${self}', '/', '0000000000002-0000-node-laptop'),
        ('theirs', 'node-laptop', '/theirs', '0000000000003-0000-node-laptop')`);
      runMigrations(db);
      expect(db.prepare('SELECT location_id, set_here FROM location_path ORDER BY location_id').all()).toEqual([
        { location_id: 'adopted', set_here: 0 },
        { location_id: 'mine', set_here: 0 },
        { location_id: 'theirs', set_here: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it('apps adds the app table and chat.app_id: existing chats are in no app, and neither link is a foreign key', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 29));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'P', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 1, 1)`);
      runMigrations(db);
      expect(db.prepare('SELECT app_id FROM chat WHERE id = ?').get('legacy')).toEqual({ app_id: null });
      // A chat may name an app that is not here, and an app a project that is not here (sync order).
      db.exec(`UPDATE chat SET app_id = 'later' WHERE id = 'legacy'`);
      db.exec(`INSERT INTO app (id, name, linked_project_id, created_at, updated_at) VALUES ('a1', 'A', 'no-such-project', 1, 1)`);
      expect(db.prepare(`SELECT tbl, op FROM change_log WHERE tbl = 'app'`).all()).toEqual([{ tbl: 'app', op: 'upsert' }]);
    } finally {
      db.close();
    }
  });

  it('app-nextcloud adds four nullable columns to app; existing apps have none set', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 30));
      db.exec(`INSERT INTO app (id, name, created_at, updated_at) VALUES ('a1', 'A', 1, 1)`);
      runMigrations(db);
      expect(db.prepare('SELECT deck_board_id, wiki_collective, wiki_page_path, bookmark_tag FROM app WHERE id = ?').get('a1')).toEqual({
        deck_board_id: null,
        wiki_collective: null,
        wiki_page_path: null,
        bookmark_tag: null,
      });
    } finally {
      db.close();
    }
  });

  it('usage-context-tokens adds a nullable usage.context_tokens', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 58));
      runMigrations(db);
      const columns = db.prepare('PRAGMA table_info(usage)').all() as { name: string; notnull: number; dflt_value: string | null }[];
      expect(columns.find((c) => c.name === 'context_tokens')).toMatchObject({ notnull: 0, dflt_value: null });
    } finally {
      db.close();
    }
  });

  it('usage-purpose adds usage.tokens_cache_write (0 for existing rows) and a nullable usage.purpose', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 28));
      runMigrations(db);
      const columns = db.prepare('PRAGMA table_info(usage)').all() as { name: string; notnull: number; dflt_value: string | null }[];
      expect(columns.find((c) => c.name === 'tokens_cache_write')).toMatchObject({ notnull: 1, dflt_value: '0' });
      expect(columns.find((c) => c.name === 'purpose')).toMatchObject({ notnull: 0 });
    } finally {
      db.close();
    }
  });

  it('brings a fresh database to the latest migration version', () => {
    const db = freshDb();
    try {
      expect(userVersion(db)).toBe(0);
      runMigrations(db);
      expect(userVersion(db)).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));
    } finally {
      db.close();
    }
  });

  it('002 gives every grant row a source column, defaulting pre-existing rows to the harmless value', () => {
    // Grants are matched on source as well as tool name (see
    // domain/permissions.ts); a row that predates the column must not come
    // back as a shell grant. 'fs' is the deliberate default: it can never
    // authorise a shell or mcp tool, so an old shell grant simply stops
    // matching and the next call asks again.
    const db = freshDb();
    try {
      runMigrations(db, [MIGRATIONS[0]!]);
      db.exec(`INSERT INTO "grant" (id, chat_id, profile_id, tool_name, scope, "constraint", expires_at)
               VALUES ('legacy', NULL, NULL, 'run_command', 'always', NULL, NULL)`);
      runMigrations(db);
      const row = db.prepare(`SELECT source FROM "grant" WHERE id = 'legacy'`).get() as { source: string };
      expect(row.source).toBe('fs');
    } finally {
      db.close();
    }
  });

  it('003 renames mcp_server.env to env_refs and resets pre-existing plaintext values to the empty default', () => {
    // env used to hold plaintext env var values; there is no SecretStore
    // entry for a pre-existing row's old plaintext to become a ref to, so
    // (same precedent as 002) it is reset to the safe empty default rather
    // than "migrated forward" as a fake ref.
    const db = freshDb();
    try {
      runMigrations(db, [MIGRATIONS[0]!]);
      db.exec(`INSERT INTO mcp_server (id, name, transport, env, header_refs)
               VALUES ('legacy', 'Legacy Srv', 'stdio', '{"API_KEY":"plaintext-value"}', '{}')`);
      runMigrations(db);
      const row = db.prepare(`SELECT env_refs FROM mcp_server WHERE id = 'legacy'`).get() as { env_refs: string };
      expect(row.env_refs).toBe('{}');
    } finally {
      db.close();
    }
  });

  it('003 warns, by server name and variable name, about every plaintext env value it drops', () => {
    const db = freshDb();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      runMigrations(db, [MIGRATIONS[0]!]);
      db.exec(`INSERT INTO mcp_server (id, name, transport, env, header_refs)
               VALUES ('legacy', 'Legacy Srv', 'stdio', '{"GITHUB_TOKEN":"ghp_secret","KEEP":"also-secret"}', '{}')`);
      db.exec(`INSERT INTO mcp_server (id, name, transport, env, header_refs)
               VALUES ('empty', 'Empty Srv', 'stdio', '{}', '{}')`);
      runMigrations(db);

      const warnings = warnSpy.mock.calls.map((call) => String(call[0]));
      const legacyWarning = warnings.find((w) => w.includes('Legacy Srv'));
      expect(legacyWarning).toBeDefined();
      expect(legacyWarning).toContain('legacy');
      expect(legacyWarning).toContain('GITHUB_TOKEN');
      expect(legacyWarning).toContain('KEEP');
      // A server with nothing to drop gets no warning.
      expect(warnings.some((w) => w.includes('Empty Srv'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
      db.close();
    }
  });

  it('chat-auto-mode adds chat.auto_mode, with every existing chat off', () => {
    const autoMode = MIGRATIONS.find((m) => m.name.endsWith('chat-auto-mode'));
    expect(autoMode).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < autoMode!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'CC', 'claude_code')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Sonnet', 'c1', 'sonnet')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 1, 1)`);
      runMigrations(db);
      const row = db.prepare(`SELECT auto_mode FROM chat WHERE id = 'legacy'`).get() as { auto_mode: number };
      expect(row.auto_mode).toBe(0);
      expect(userVersion(db)).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));
    } finally {
      db.close();
    }
  });

  it("chat-effort adds chat.effort, every existing chat following Claude Code's own settings", () => {
    const effort = MIGRATIONS.find((m) => m.name.endsWith('chat-effort'));
    expect(effort).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < effort!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'CC', 'claude_code')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Opus', 'c1', 'opus')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 1, 1)`);
      runMigrations(db);
      expect(db.prepare(`SELECT effort FROM chat WHERE id = 'legacy'`).get()).toEqual({ effort: null });
    } finally {
      db.close();
    }
  });

  it('chat-plan-mode adds chat.plan_mode, with every existing chat off', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('chat-plan-mode'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Mock', 'c1', 'mock')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 1, 1)`);
      runMigrations(db);
      expect(db.prepare(`SELECT plan_mode FROM chat WHERE id = 'legacy'`).get()).toEqual({ plan_mode: 0 });
    } finally {
      db.close();
    }
  });

  it('extra-folders gives every existing chat and project an empty folder list', () => {
    const folders = MIGRATIONS.find((m) => m.name.endsWith('extra-folders'));
    expect(folders).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < folders!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'CC', 'claude_code')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Opus', 'c1', 'opus')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 1, 1)`);
      db.exec(`INSERT INTO project (id, name, created_at, updated_at) VALUES ('proj', 'Old project', 1, 1)`);
      runMigrations(db);
      expect(db.prepare(`SELECT folders FROM chat WHERE id = 'legacy'`).get()).toEqual({ folders: '[]' });
      expect(db.prepare(`SELECT folders FROM project WHERE id = 'proj'`).get()).toEqual({ folders: '[]' });
    } finally {
      db.close();
    }
  });

  it('project-details gives every existing project an empty description and instructions', () => {
    const details = MIGRATIONS.find((m) => m.name.endsWith('project-details'));
    expect(details).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < details!.version));
      db.exec(`INSERT INTO project (id, name, created_at, updated_at) VALUES ('proj', 'Old project', 1, 1)`);
      runMigrations(db);
      expect(db.prepare(`SELECT description, instructions FROM project WHERE id = 'proj'`).get()).toEqual({ description: '', instructions: '' });
    } finally {
      db.close();
    }
  });

  it('chat-sort-order gives every existing chat its last activity as its place, keeping the old activity order', () => {
    const sortOrder = MIGRATIONS.find((m) => m.name.endsWith('chat-sort-order'));
    expect(sortOrder).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < sortOrder!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'P', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('older', 'A', 'p1', 1, 500), ('newer', 'B', 'p1', 2, 900)`);
      runMigrations(db);
      const rows = db.prepare(`SELECT id, sort_order FROM chat ORDER BY sort_order DESC`).all() as { id: string; sort_order: number }[];
      expect(rows).toEqual([
        { id: 'newer', sort_order: 900 },
        { id: 'older', sort_order: 500 },
      ]);
    } finally {
      db.close();
    }
  });

  it('projects adds the project table and chat.project_id: existing chats are in no project, and both foreign keys set NULL on delete', () => {
    const projects = MIGRATIONS.find((m) => m.name.endsWith('-projects'));
    expect(projects).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < projects!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p2', 'Spare', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 1, 1)`);

      runMigrations(db);

      const projectIdOf = () => (db.prepare(`SELECT project_id FROM chat WHERE id = 'legacy'`).get() as { project_id: string | null }).project_id;
      expect(projectIdOf()).toBeNull();
      expect(userVersion(db)).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));

      db.exec(`INSERT INTO project (id, name, default_profile_id, created_at, updated_at) VALUES ('proj', 'Alpha', 'p2', 1, 1)`);
      db.exec(`UPDATE chat SET project_id = 'proj' WHERE id = 'legacy'`);
      expect(projectIdOf()).toBe('proj');

      db.exec(`DELETE FROM profile WHERE id = 'p2'`);
      const project = db.prepare(`SELECT default_profile_id FROM project WHERE id = 'proj'`).get() as { default_profile_id: string | null };
      expect(project.default_profile_id).toBeNull();

      db.exec(`DELETE FROM project WHERE id = 'proj'`);
      expect(projectIdOf()).toBeNull();
      expect(db.prepare(`SELECT id FROM chat`).all()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('global-memory adds its tables, starts each chat at its newest message (no backfill) and leaves every profile on', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-global-memory'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('busy', 'Busy', 'p1', 1, 1)`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('empty', 'Empty', 'p1', 1, 1)`);
      const insert = (id: string, parent: string | null, role: string, at: number): void =>
        db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('${id}', 'busy', ${parent ? `'${parent}'` : 'NULL'}, '${role}', '[]', 'complete', ${at})`);
      insert('m1', null, 'user', 10);
      insert('m2', 'm1', 'assistant', 11);

      runMigrations(db);

      expect(tableNames(db)).toEqual(expect.arrayContaining(['global_memory', 'global_memory_version']));
      const cursor = (id: string): string | null =>
        (db.prepare(`SELECT global_memory_cursor FROM chat WHERE id = ?`).get(id) as { global_memory_cursor: string | null }).global_memory_cursor;
      expect(cursor('busy')).toBe('m2');
      expect(cursor('empty')).toBeNull();
      expect(db.prepare(`SELECT use_global_memory FROM profile WHERE id = 'p1'`).get()).toEqual({ use_global_memory: 1 });
      expect(() => db.exec(`INSERT INTO global_memory (key, body, updated_at, updated_by) VALUES ('other', 'x', 1, 'user')`)).toThrow();
    } finally {
      db.close();
    }
  });

  it('project-memory seeds each existing chat cursor to its newest message (no backfill on upgrade)', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-project-memory'));
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO project (id, name, created_at, updated_at) VALUES ('proj', 'Alpha', 1, 1)`);
      db.exec(`INSERT INTO chat (id, title, profile_id, project_id, created_at, updated_at) VALUES ('busy', 'Busy', 'p1', 'proj', 1, 1)`);
      db.exec(`INSERT INTO chat (id, title, profile_id, project_id, created_at, updated_at) VALUES ('empty', 'Empty', 'p1', 'proj', 1, 1)`);
      const insert = (id: string, parent: string | null, role: string, at: number): void =>
        db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('${id}', 'busy', ${parent ? `'${parent}'` : 'NULL'}, '${role}', '[]', 'complete', ${at})`);
      insert('m1', null, 'user', 10);
      insert('m2', 'm1', 'assistant', 11);
      insert('m3', 'm2', 'user', 20);
      insert('m4', 'm3', 'assistant', 20); // same timestamp as m3: the later id wins

      runMigrations(db);

      const cursor = (id: string): string | null => (db.prepare(`SELECT memory_cursor FROM chat WHERE id = ?`).get(id) as { memory_cursor: string | null }).memory_cursor;
      expect(cursor('busy')).toBe('m4');
      expect(cursor('empty')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('project-memory adds the note and version tables, the chat memory columns and app settings; notes cascade with their project', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-project-memory'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO project (id, name, created_at, updated_at) VALUES ('proj', 'Alpha', 1, 1)`);
      db.exec(`INSERT INTO chat (id, title, profile_id, project_id, created_at, updated_at) VALUES ('legacy', 'Old chat', 'p1', 'proj', 1, 1)`);

      runMigrations(db);

      expect(userVersion(db)).toBe(Math.max(...MIGRATIONS.map((m) => m.version)));
      const chat = db.prepare(`SELECT memory_cursor, memory_excluded FROM chat WHERE id = 'legacy'`).get() as { memory_cursor: string | null; memory_excluded: number };
      expect(chat.memory_cursor).toBeNull();
      expect(chat.memory_excluded).toBe(0);

      db.exec(`INSERT INTO project_memory (project_id, body, updated_at, updated_by) VALUES ('proj', 'note', 1, 'user')`);
      db.exec(`INSERT INTO project_memory_version (id, project_id, body, created_at, created_by) VALUES ('v1', 'proj', 'note', 1, 'user')`);
      expect(() => db.exec(`UPDATE project_memory SET updated_by = 'robot'`)).toThrow();
      db.exec(`INSERT INTO app_setting (key, value) VALUES ('memoryProfileId', '"p1"')`);

      db.exec(`DELETE FROM project WHERE id = 'proj'`);
      const count = (table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      expect(count('project_memory')).toBe(0);
      expect(count('project_memory_version')).toBe(0);
      expect(count('app_setting')).toBe(1);
    } finally {
      db.close();
    }
  });

  it('nodes-and-locations creates this machine once and binds every existing folder, chat and message to it', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-nodes-and-locations'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO project (id, name, workspace_root, created_at, updated_at) VALUES ('proj-ws', 'A', '/git', 1, 1), ('proj-none', 'B', NULL, 1, 1)`);
      db.exec(`INSERT INTO chat (id, title, profile_id, workspace_root, created_at, updated_at) VALUES ('ws', 'A', 'p1', '/git/otherbench', 1, 1), ('none', 'B', 'p1', NULL, 1, 1)`);
      db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('m1', 'ws', NULL, 'user', '[]', 'complete', 1)`);

      runMigrations(db);

      const nodes = db.prepare(`SELECT id, name FROM node_self`).all() as { id: string; name: string }[];
      expect(nodes).toHaveLength(1);
      const self = nodes[0]!.id;
      expect(nodes[0]!.name.length).toBeGreaterThan(0);
      const chats = db.prepare(`SELECT id, workspace_root, workspace_node, workspace_location_id, runs_on FROM chat ORDER BY id`).all();
      expect(chats).toEqual([
        { id: 'none', workspace_root: null, workspace_node: null, workspace_location_id: null, runs_on: self },
        { id: 'ws', workspace_root: '/git/otherbench', workspace_node: self, workspace_location_id: null, runs_on: self },
      ]);
      expect(db.prepare(`SELECT id, workspace_node FROM project ORDER BY id`).all()).toEqual([
        { id: 'proj-none', workspace_node: null },
        { id: 'proj-ws', workspace_node: self },
      ]);
      expect(db.prepare(`SELECT origin_node FROM message`).all()).toEqual([{ origin_node: self }]);

      runMigrations(db);
      expect(db.prepare(`SELECT id FROM node_self`).all()).toEqual([{ id: self }]);

      // A location's paths go with it; a chat using it keeps existing, without a folder.
      db.exec(`INSERT INTO location (id, name) VALUES ('nc', 'Nextcloud')`);
      db.exec(`INSERT INTO location_path (location_id, node_id, path) VALUES ('nc', '${self}', '/nextcloud')`);
      expect(() => db.exec(`INSERT INTO location_path (location_id, node_id, path) VALUES ('nc', '${self}', '/x')`)).toThrow();
      db.exec(`UPDATE chat SET workspace_location_id = 'nc', workspace_subpath = 'phd' WHERE id = 'none'`);
      db.exec(`DELETE FROM location WHERE id = 'nc'`);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM location_path`).get()).toEqual({ n: 0 });
      expect(db.prepare(`SELECT workspace_location_id FROM chat WHERE id = 'none'`).get()).toEqual({ workspace_location_id: null });
    } finally {
      db.close();
    }
  });

  it('peers adds the peer table, and binds every earlier audit decision to this machine', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-peers'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('c', 'A', 'p1', 1, 1)`);
      db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('m', 'c', NULL, 'user', '[]', 'complete', 1)`);
      db.exec(`INSERT INTO audit (id, chat_id, message_id, tool_name, args_redacted, result_summary, duration_ms, granted_by, created_at) VALUES ('a', 'c', 'm', 't', '{}', 'ok', 1, 'user', 1)`);

      runMigrations(db);

      const self = (db.prepare(`SELECT id FROM node_self`).get() as { id: string }).id;
      expect(db.prepare(`SELECT decided_on_node FROM audit`).all()).toEqual([{ decided_on_node: self }]);
      db.exec(`INSERT INTO peer (node_id, name, fingerprint, issued_token_hash, held_token_ref, paired_at) VALUES ('pc', 'PC', 'fp', 'h', 'r', 1)`);
      expect(() => db.exec(`INSERT INTO peer (node_id, name, fingerprint, issued_token_hash, held_token_ref, paired_at) VALUES ('other', 'X', 'fp', 'h', 'r', 1)`)).toThrow();
      expect(db.prepare(`SELECT addresses, last_sync_seq FROM peer`).get()).toEqual({ addresses: '[]', last_sync_seq: 0 });
    } finally {
      db.close();
    }
  });

  describe('003 plaintext residue', () => {
    let dir: string;
    afterEach(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup races
      }
    });

    /**
     * Real file-backed DB (not `:memory:`) seeded with a plaintext secret,
     * checkpointed to disk to simulate a pre-existing production database
     * (not just something still sitting in the WAL from this same
     * process) -- reproduces exactly what the bug report verified: `grep`
     * the raw .db (and .db-wal) file for the secret after migrating.
     */
    function seedLegacyDbWithPlaintextSecret(): { dbPath: string; walPath: string; db: DatabaseSync } {
      dir = mkdtempSync(join(tmpdir(), 'otherbench-migration-003-'));
      const dbPath = join(dir, 'otherbench.db');
      const db = openDatabase(dbPath);
      runMigrations(db, [MIGRATIONS[0]!]);
      db.exec(`INSERT INTO mcp_server (id, name, transport, env, header_refs)
               VALUES ('legacy', 'Legacy Srv', 'stdio', '{"GITHUB_TOKEN":"ghp_SuperSecretPlaintextToken1234567890"}', '{}')`);
      db.exec('PRAGMA wal_checkpoint(FULL)');
      return { dbPath, walPath: `${dbPath}-wal`, db };
    }

    function fileContainsSecret(path: string): boolean {
      if (!existsSync(path)) return false;
      return readFileSync(path).includes('ghp_SuperSecretPlaintextToken1234567890');
    }

    it('no longer leaves the dropped plaintext readable in the database file (or its WAL) immediately after migrating', () => {
      const { dbPath, walPath, db } = seedLegacyDbWithPlaintextSecret();
      try {
        expect(fileContainsSecret(dbPath) || fileContainsSecret(walPath)).toBe(true); // sanity: the secret really is on disk before migrating

        runMigrations(db);

        expect(fileContainsSecret(dbPath)).toBe(false);
        expect(fileContainsSecret(walPath)).toBe(false);
      } finally {
        db.close();
      }
    });
  });

  it('creates every table the data model specifies', () => {
    const db = freshDb();
    try {
      runMigrations(db);
      const names = tableNames(db);
      for (const expected of [
        'connection',
        'model',
        'profile',
        'chat',
        'message',
        'attachment',
        'usage',
        'mcp_server',
        'grant',
        'audit',
        'project',
        'project_memory',
        'project_memory_version',
        'app_setting',
        'message_fts',
        'node_self',
        'location',
        'location_path',
        'peer',
      ]) {
        expect(names).toContain(expected);
      }
    } finally {
      db.close();
    }
  });

  it('re-running is a no-op: the version stays put and nothing throws', () => {
    const db = freshDb();
    try {
      runMigrations(db);
      const versionBefore = userVersion(db);
      const namesBefore = tableNames(db).sort();
      expect(() => runMigrations(db)).not.toThrow();
      expect(userVersion(db)).toBe(versionBefore);
      expect(tableNames(db).sort()).toEqual(namesBefore);
    } finally {
      db.close();
    }
  });

  it('a failing migration rolls back entirely and leaves user_version unchanged', () => {
    const db = freshDb();
    try {
      const brokenMigrations: Migration[] = [
        {
          version: 1,
          name: '001-broken',
          sql: `
            CREATE TABLE partial_table (id TEXT PRIMARY KEY);
            THIS IS NOT VALID SQL;
          `,
        },
      ];

      expect(() => runMigrations(db, brokenMigrations)).toThrow();
      expect(userVersion(db)).toBe(0);
      expect(tableNames(db)).not.toContain('partial_table');
    } finally {
      db.close();
    }
  });

  it('a throwing postCommit does not abort startup: the migration stays committed, the error is logged by name, and postCommit is not retried on the next run', () => {
    // Regression coverage: postCommit used to run outside any try/catch, so
    // a failure there (disk pressure, or a second process holding the
    // database for migration 003's wal_checkpoint/VACUUM) propagated out of
    // runMigrations and failed createContainer/server startup entirely --
    // even though the migration's own transaction had already committed.
    const db = freshDb();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let postCommitCalls = 0;
    try {
      const withFlakyPostCommit: Migration[] = [
        MIGRATIONS[0]!,
        {
          version: 100,
          name: '100-flaky-post-commit',
          sql: 'CREATE TABLE flaky_marker (id TEXT PRIMARY KEY);',
          postCommit: () => {
            postCommitCalls += 1;
            throw new Error('simulated: disk pressure during VACUUM');
          },
        },
      ];

      expect(() => runMigrations(db, withFlakyPostCommit)).not.toThrow();
      // The migration itself is fully applied -- version advanced, table created --
      // even though its postCommit step blew up.
      expect(userVersion(db)).toBe(100);
      expect(tableNames(db)).toContain('flaky_marker');
      expect(postCommitCalls).toBe(1);

      // Logged clearly enough to identify which migration and that its
      // postCommit was skipped, not swallowed silently.
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = String(errorSpy.mock.calls[0]?.[0]);
      expect(logged).toContain('100');
      expect(logged).toContain('100-flaky-post-commit');
      expect(logged).toContain('postCommit');

      // Re-running does NOT retry postCommit: the migration's version is
      // already <= user_version, so the loop skips it entirely.
      runMigrations(db, withFlakyPostCommit);
      expect(postCommitCalls).toBe(1);
    } finally {
      errorSpy.mockRestore();
      db.close();
    }
  });

  it('applies only migrations newer than the current user_version', () => {
    const db = freshDb();
    try {
      runMigrations(db, [MIGRATIONS[0]!]);
      expect(userVersion(db)).toBe(1);

      let secondApplied = false;
      const extended: Migration[] = [
        MIGRATIONS[0]!,
        {
          version: 99,
          name: '099-marker',
          sql: 'CREATE TABLE marker_table (id TEXT PRIMARY KEY);',
        },
      ];
      secondApplied = true;
      runMigrations(db, extended);

      expect(secondApplied).toBe(true);
      expect(userVersion(db)).toBe(99);
      expect(tableNames(db)).toContain('marker_table');
    } finally {
      db.close();
    }
  });

  describe('a database made by a newer build', () => {
    it('is refused, saying so, and nothing is changed', () => {
      const db = freshDb();
      try {
        runMigrations(db);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
        let thrown: unknown;
        try {
          runMigrations(db);
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(NewerDatabaseError);
        expect((thrown as Error).message).toContain('newer OtherBench');
        expect((thrown as Error).message).toContain(`schema ${SCHEMA_VERSION + 1}`);
        expect(userVersion(db)).toBe(SCHEMA_VERSION + 1);
      } finally {
        db.close();
      }
    });

    it("opens a database at exactly this build's version", () => {
      const db = freshDb();
      try {
        runMigrations(db);
        expect(() => runMigrations(db)).not.toThrow();
      } finally {
        db.close();
      }
    });

    it('names the newest copy beside it that this build can open', () => {
      const dir = mkdtempSync(join(tmpdir(), 'otherbench-newer-'));
      const path = join(dir, 'otherbench.db');
      const db = openDatabase(path);
      try {
        runMigrations(db);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2}`);
        for (const v of [SCHEMA_VERSION - 3, SCHEMA_VERSION, SCHEMA_VERSION + 1]) writeFileSync(`${path}.before-schema-${v}`, '');
        expect(() => runMigrations(db)).toThrow(`${path}.before-schema-${SCHEMA_VERSION}`);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('says there is no copy when none can be opened', () => {
      const dir = mkdtempSync(join(tmpdir(), 'otherbench-newer-'));
      const path = join(dir, 'otherbench.db');
      const db = openDatabase(path);
      try {
        runMigrations(db);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2}`);
        writeFileSync(`${path}.before-schema-${SCHEMA_VERSION + 1}`, '');
        let message = '';
        try {
          runMigrations(db);
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).toContain('newer OtherBench');
        expect(message).not.toContain('before-schema');
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('message_fts', () => {
    const found = (db: DatabaseSync, word: string): number => (db.prepare('SELECT rowid FROM message_fts WHERE message_fts MATCH ?').all(word) as unknown[]).length;
    /** The index as stored: any write to it (even taking a row out and putting the same text back) changes this. */
    const indexState = (db: DatabaseSync): string => JSON.stringify(db.prepare('SELECT id, hex(block) AS block FROM message_fts_data ORDER BY id').all());

    it('is rewritten for a message only when its searchable text changes, not on every update (054)', () => {
      const db = freshDb();
      try {
        runMigrations(db);
        seedMinimalChain(db);
        db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, search_text, created_at) VALUES ('msg-1', 'chat-1', NULL, 'assistant', '[]', 'streaming', 'alpha', 1000)`);
        const before = indexState(db);

        // What a turn does to a reply that isn't its text: status, stamp, engine state, a pin.
        db.exec(`UPDATE message SET status = 'complete', finished_at = 5, hlc = 'x' WHERE id = 'msg-1'`);
        db.exec(`UPDATE message SET engine_meta = '{}', kept_at = 7 WHERE id = 'msg-1'`);
        // A write that names the text but leaves it as it was (a checkpoint that added a tool call).
        db.exec(`UPDATE message SET parts = '[{"type":"tool-call"}]', search_text = 'alpha' WHERE id = 'msg-1'`);
        expect(indexState(db)).toBe(before);
        expect(found(db, 'alpha')).toBe(1);

        db.exec(`UPDATE message SET search_text = 'beta' WHERE id = 'msg-1'`);
        expect(indexState(db)).not.toBe(before);
        expect(found(db, 'alpha')).toBe(0);
        expect(found(db, 'beta')).toBe(1);
      } finally {
        db.close();
      }
    });

    it('a database that had the old trigger keeps its index, and searches as before, after 054', () => {
      const db = freshDb();
      try {
        runMigrations(db, MIGRATIONS.filter((m) => m.version <= 53));
        seedMinimalChain(db);
        db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, search_text, created_at) VALUES ('msg-1', 'chat-1', NULL, 'user', '[]', 'complete', 'alpha', 1000)`);
        const old = indexState(db);
        db.exec(`UPDATE message SET status = 'error' WHERE id = 'msg-1'`);
        // The old trigger rewrote the index for that.
        expect(indexState(db)).not.toBe(old);

        runMigrations(db);
        const before = indexState(db);
        db.exec(`UPDATE message SET status = 'complete' WHERE id = 'msg-1'`);
        expect(indexState(db)).toBe(before);
        expect(found(db, 'alpha')).toBe(1);
        db.exec(`UPDATE message SET search_text = 'gamma' WHERE id = 'msg-1'`);
        expect(found(db, 'alpha')).toBe(0);
        expect(found(db, 'gamma')).toBe(1);
      } finally {
        db.close();
      }
    });

    it('is queryable and matches inserted search_text via MATCH', () => {
      const db = freshDb();
      try {
        runMigrations(db);
        seedMinimalChain(db);
        db.exec(`
          INSERT INTO message (id, chat_id, parent_id, role, parts, status, search_text, created_at)
          VALUES ('msg-1', 'chat-1', NULL, 'user', '[{"type":"text","text":"the quick brown fox"}]', 'complete', 'the quick brown fox', 1000)
        `);

        const rows = db
          .prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'fox'")
          .all() as { rowid: number }[];
        expect(rows.length).toBe(1);
      } finally {
        db.close();
      }
    });

    it('stays in sync on update and delete', () => {
      const db = freshDb();
      try {
        runMigrations(db);
        seedMinimalChain(db);
        db.exec(`
          INSERT INTO message (id, chat_id, parent_id, role, parts, status, search_text, created_at)
          VALUES ('msg-1', 'chat-1', NULL, 'user', '[{"type":"text","text":"alpha"}]', 'complete', 'alpha', 1000)
        `);
        expect(
          (db.prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'alpha'").all() as unknown[])
            .length
        ).toBe(1);

        db.exec(`UPDATE message SET search_text = 'beta zephyrwombat' WHERE id = 'msg-1'`);
        expect(
          (db.prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'alpha'").all() as unknown[])
            .length
        ).toBe(0);
        expect(
          (
            db
              .prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'zephyrwombat'")
              .all() as unknown[]
          ).length
        ).toBe(1);

        db.exec(`DELETE FROM message WHERE id = 'msg-1'`);
        expect(
          (
            db
              .prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'zephyrwombat'")
              .all() as unknown[]
          ).length
        ).toBe(0);
      } finally {
        db.close();
      }
    });
  });

  it('message-finished-at adds a nullable message.finished_at, unknown (null) for every existing message, without logging a sync change', () => {
    const migration = MIGRATIONS.find((m) => m.name === '036-message-finished-at');
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      seedMinimalChain(db);
      db.exec(`INSERT INTO message (id, chat_id, parent_id, role, parts, status, created_at) VALUES ('m1', 'chat-1', NULL, 'assistant', '[]', 'complete', 5)`);
      const logged = (db.prepare('SELECT COUNT(*) AS n FROM change_log').get() as { n: number }).n;

      runMigrations(db);

      expect(db.prepare(`SELECT finished_at FROM message WHERE id = 'm1'`).get()).toEqual({ finished_at: null });
      expect((db.prepare('SELECT COUNT(*) AS n FROM change_log').get() as { n: number }).n).toBe(logged);
    } finally {
      db.close();
    }
  });

  it('migration 040 leaves existing apps open', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 40));
      db.exec(`INSERT INTO app (id, name, sort_order, created_at, updated_at) VALUES ('a1', 'One', 0, 1, 1)`);

      runMigrations(db);

      expect(new SqliteStore(db).apps.get('a1')!.open).toBe(true);
    } finally {
      db.close();
    }
  });

  it('schedules adds the local schedule tables: no sync triggers, one target, and cascades from chat, project and profile', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-schedules'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('chat1', 'Chat', 'p1', 1, 1)`);
      db.exec(`INSERT INTO project (id, name, sort_order, created_at, updated_at) VALUES ('proj1', 'Alpha', 0, 1, 1)`);

      runMigrations(db);

      expect(tableNames(db)).toEqual(expect.arrayContaining(['schedule', 'schedule_run']));
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sync_schedule%'").all();
      expect(triggers).toEqual([]);
      const insert = (id: string, chat: string | null, project: string | null): void =>
        db.exec(
          `INSERT INTO schedule (id, name, prompt, profile_id, chat_id, project_id, rule, timezone, enabled, next_run_at, created_at, updated_at)
           VALUES ('${id}', 'S', 'p', 'p1', ${chat ? `'${chat}'` : 'NULL'}, ${project ? `'${project}'` : 'NULL'}, '{"cadence":"daily","time":"09:00"}', 'UTC', 1, 5, 1, 1)`
        );
      expect(() => insert('both', 'chat1', 'proj1')).toThrow();
      expect(() => insert('neither', null, null)).toThrow();
      insert('on-chat', 'chat1', null);
      insert('on-project', null, 'proj1');
      db.exec(`INSERT INTO schedule_run (id, schedule_id, trigger, started_at, status, chat_id) VALUES ('r1', 'on-project', 'scheduled', 1, 'running', 'chat1')`);
      expect(() => db.exec(`INSERT INTO schedule_run (id, schedule_id, trigger, started_at, status) VALUES ('r2', 'on-chat', 'hourly', 1, 'running')`)).toThrow();

      db.exec(`DELETE FROM chat WHERE id = 'chat1'`);
      expect(db.prepare(`SELECT id FROM schedule ORDER BY id`).all()).toEqual([{ id: 'on-project' }]);
      expect(db.prepare(`SELECT chat_id FROM schedule_run WHERE id = 'r1'`).get()).toEqual({ chat_id: null });
      db.exec(`DELETE FROM project WHERE id = 'proj1'`);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM schedule`).get()).toEqual({ n: 0 });
      expect(db.prepare(`SELECT COUNT(*) AS n FROM schedule_run`).get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('schedule-time-limit gives every existing schedule the 30-minute limit runs had, and keeps NULL for no limit', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-schedule-time-limit'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      db.exec(`INSERT INTO chat (id, title, profile_id, created_at, updated_at) VALUES ('chat1', 'Chat', 'p1', 1, 1)`);
      db.exec(
        `INSERT INTO schedule (id, name, prompt, profile_id, chat_id, rule, timezone, enabled, next_run_at, created_at, updated_at)
         VALUES ('old', 'S', 'p', 'p1', 'chat1', '{"cadence":"daily","time":"09:00"}', 'UTC', 1, 5, 1, 1)`
      );

      runMigrations(db);

      expect(db.prepare(`SELECT time_limit_minutes FROM schedule WHERE id = 'old'`).get()).toEqual({ time_limit_minutes: 30 });
      db.exec(`UPDATE schedule SET time_limit_minutes = NULL WHERE id = 'old'`);
      expect(db.prepare(`SELECT time_limit_minutes FROM schedule WHERE id = 'old'`).get()).toEqual({ time_limit_minutes: null });
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sync_schedule%'").all();
      expect(triggers).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('profile-browser-sites gives every existing profile an empty site list, which syncs with the profile', () => {
    const migration = MIGRATIONS.find((m) => m.name.endsWith('-profile-browser-sites'));
    expect(migration).toBeDefined();
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < migration!.version));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);

      runMigrations(db);

      expect(db.prepare(`SELECT browser_allowed_sites FROM profile WHERE id = 'p1'`).get()).toEqual({ browser_allowed_sites: '[]' });
      const store = new SqliteStore(db);
      expect(store.profiles.get('p1')!.browserAllowedSites).toEqual([]);
      // A change to the list is a change to the profile row, so the existing triggers log it for sync.
      const logged = (): number => (db.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE tbl = 'profile' AND row_id = 'p1'`).get() as { n: number }).n;
      const before = logged();
      store.profiles.update('p1', { browserAllowedSites: ['example.com', '*.example.org'] });
      expect(logged()).toBe(before + 1);
      expect(store.profiles.get('p1')!.browserAllowedSites).toEqual(['example.com', '*.example.org']);
      // A row holding something other than a list of strings reads as no list rather than breaking the profile.
      db.exec(`UPDATE profile SET browser_allowed_sites = 'not json' WHERE id = 'p1'`);
      expect(store.profiles.get('p1')!.browserAllowedSites).toEqual([]);
      db.exec(`UPDATE profile SET browser_allowed_sites = '["example.com", 7, null]' WHERE id = 'p1'`);
      expect(store.profiles.get('p1')!.browserAllowedSites).toEqual(['example.com']);
    } finally {
      db.close();
    }
  });
});

describe('migration 044: chat sends', () => {
  it('adds the local chat_send table with its lookup indexes and no sync triggers', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS);
      expect(tableNames(db)).toContain('chat_send');
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'chat_send'").all() as { name: string }[]).map((r) => r.name);
      for (const col of ['from_message_id', 'to_reply_id', 'chain_id', 'resumed_as']) expect(indexes.some((n) => n.includes(col))).toBe(true);
      const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'chat_send'").all();
      expect(triggers).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('migration 045: schedule peer changes', () => {
  it('adds the local schedule_peer_change table, with no sync triggers and no foreign key to the schedule it records', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS);
      expect(tableNames(db)).toContain('schedule_peer_change');
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'schedule_peer_change'").all()).toEqual([]);
      expect(db.prepare('PRAGMA foreign_key_list(schedule_peer_change)').all()).toEqual([]);
      // A delete is recorded after the schedule has gone.
      db.prepare("INSERT INTO schedule_peer_change (id, schedule_id, schedule_name, action, from_node, run_id, at) VALUES ('x', 'gone', 'Report', 'deleted', 'node-laptop', NULL, 1)").run();
      expect(() => db.prepare("INSERT INTO schedule_peer_change (id, schedule_id, schedule_name, action, from_node, run_id, at) VALUES ('y', 's', 'R', 'exploded', 'n', NULL, 1)").run()).toThrow();
    } finally {
      db.close();
    }
  });
});

describe('migration 047: schedule attachments', () => {
  it('adds the local schedule_attachment table, gone with its schedule, indexed by schedule and by blob, with no sync triggers', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS);
      seedMinimalChain(db);
      expect(tableNames(db)).toContain('schedule_attachment');
      db.exec(`INSERT INTO schedule (id, name, prompt, profile_id, chat_id, rule, timezone, created_at, updated_at)
               VALUES ('s1', 'S', 'p', 'profile-1', 'chat-1', '{}', 'UTC', 1, 1)`);
      db.exec(`INSERT INTO schedule_attachment (id, schedule_id, filename, mime, size, sha256, storage_path, extracted_text, created_at)
               VALUES ('a1', 's1', 'notes.txt', 'text/plain', 5, '${'a'.repeat(64)}', '/x', 'hello', 1)`);
      expect(() => db.exec(`INSERT INTO schedule_attachment (id, schedule_id, filename, mime, size, sha256, storage_path, created_at)
               VALUES ('a2', 'nope', 'x', 'text/plain', 1, 'b', '/y', 1)`)).toThrow();
      const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'schedule_attachment'").all() as { name: string }[]).map((r) => r.name);
      for (const col of ['schedule', 'sha256']) expect(indexes.some((n) => n.includes(col))).toBe(true);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'schedule_attachment'").all()).toEqual([]);
      db.exec(`DELETE FROM schedule WHERE id = 's1'`);
      expect(db.prepare('SELECT COUNT(*) AS n FROM schedule_attachment').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });
});

describe('migration 048: model first seen', () => {
  it('adds a nullable first_seen_at to model, empty for models already there', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version <= 47));
      seedMinimalChain(db);
      runMigrations(db);
      expect(db.prepare("SELECT first_seen_at FROM model WHERE id = 'model-1'").get()).toEqual({ first_seen_at: null });
    } finally {
      db.close();
    }
  });
});

describe("migration 070: the user's own settings on profiles that aren't on Claude Code", () => {
  const OLD = encodeHlc(1000, 0, 'pc');
  const policy = (more: Record<string, unknown> = {}): string => JSON.stringify({ fs: 'read', shell: false, mcpServerIds: ['s'], approvalMode: 'always_ask', ...more });
  /** At 069, with a profile on each connection kind that has the switch on, all stamped long ago. */
  function before(): DatabaseSync {
    const db = freshDb();
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 69));
    const kinds = ['anthropic', 'openai', 'openai_compatible', 'google', 'ollama', 'lmstudio', 'mock', 'claude_code'];
    for (const kind of kinds) {
      db.prepare(`INSERT INTO connection (id, name, kind, hlc) VALUES (?, ?, ?, ?)`).run(kind, kind, kind, OLD);
      db.prepare(`INSERT INTO profile (id, name, connection_id, model_id, tool_policy, hlc) VALUES (?, ?, ?, 'm', ?, ?)`).run(kind, kind, kind, policy({ agentUserSettings: true }), OLD);
    }
    const more = db.prepare(`INSERT INTO profile (id, name, connection_id, model_id, tool_policy, archived_at, hlc) VALUES (?, ?, ?, 'm', ?, ?, ?)`);
    more.run('archived', 'archived', 'ollama', policy({ agentUserSettings: true }), 5, OLD);
    more.run('off', 'off', 'ollama', policy({ agentUserSettings: false }), null, OLD);
    more.run('unset', 'unset', 'ollama', policy(), null, OLD);
    more.run('broken', 'broken', 'ollama', '{ nope', null, OLD);
    return db;
  }
  const rows = (db: DatabaseSync) => new Map((db.prepare('SELECT id, tool_policy, hlc FROM profile').all() as { id: string; tool_policy: string; hlc: string }[]).map((r) => [r.id, r]));

  it('goes off on every one of them, archived ones too, and nothing else is touched', () => {
    const db = before();
    try {
      const was = rows(db);
      const seq = (db.prepare('SELECT MAX(seq) AS s FROM change_log').get() as { s: number }).s;
      runMigrations(db);
      const now = rows(db);
      const cleared = ['anthropic', 'openai', 'openai_compatible', 'google', 'ollama', 'lmstudio', 'mock', 'archived'];
      for (const id of cleared) {
        expect(now.get(id)!.tool_policy, id).toBe(policy({ agentUserSettings: false }));
        expect(now.get(id)!.hlc > OLD, id).toBe(true);
      }
      for (const id of ['claude_code', 'off', 'unset', 'broken']) expect(now.get(id), id).toEqual(was.get(id));
      // Stamped anew, so each is sent to paired machines once.
      const logged = (db.prepare(`SELECT tbl, row_id FROM change_log WHERE seq > ?`).all(seq) as { tbl: string; row_id: string }[]).map((r) => `${r.tbl}:${r.row_id}`);
      expect(logged.sort()).toEqual(cleared.map((id) => `profile:${id}`).sort());
    } finally {
      db.close();
    }
  });

  it("wins over a paired machine's older row, whichever way they sync", () => {
    const [db, peer] = [before(), before()];
    try {
      for (const d of [db, peer]) d.exec(`DELETE FROM profile WHERE id = 'broken'`);
      runMigrations(db);
      runMigrations(peer);
      db.exec(`UPDATE node_self SET id = 'pc'`);
      peer.exec(`UPDATE node_self SET id = 'laptop'`);
      // As it was before the update there.
      peer.prepare(`UPDATE profile SET tool_policy = ?, hlc = ? WHERE id = 'ollama'`).run(policy({ agentUserSettings: true }), OLD);
      const [here, there] = [new SqliteStore(db), new SqliteStore(peer)];
      here.sync.apply(there.sync.changesSince(0, 10_000).rows);
      expect(here.profiles.get('ollama')!.toolPolicy.agentUserSettings).toBe(false);
      there.sync.apply(here.sync.changesSince(0, 10_000).rows);
      expect(there.profiles.get('ollama')!.toolPolicy.agentUserSettings).toBe(false);
    } finally {
      db.close();
      peer.close();
    }
  });
});

describe('migration 071: skills switched off on a profile', () => {
  it('gives every existing profile an empty list, which syncs with the profile, and reads a damaged one as empty', () => {
    const db = freshDb();
    try {
      runMigrations(db, MIGRATIONS.filter((m) => m.version < 71));
      db.exec(`INSERT INTO connection (id, name, kind) VALUES ('c1', 'Mock', 'mock')`);
      db.exec(`INSERT INTO profile (id, name, connection_id, model_id) VALUES ('p1', 'Default', 'c1', 'm')`);
      runMigrations(db);
      const store = new SqliteStore(db);
      expect(store.profiles.get('p1')!.skillsOff).toEqual([]);
      const logged = (): number => (db.prepare(`SELECT COUNT(*) AS n FROM change_log WHERE tbl = 'profile' AND row_id = 'p1'`).get() as { n: number }).n;
      const before = logged();
      store.profiles.update('p1', { skillsOff: ['commit'] });
      expect(logged()).toBe(before + 1);
      expect(store.profiles.get('p1')!.skillsOff).toEqual(['commit']);
      for (const [stored, read] of [['not json', []], ['{}', []], ['["commit", 7, null]', ['commit']]] as const) {
        db.prepare(`UPDATE profile SET skills_off = ? WHERE id = 'p1'`).run(stored);
        expect(store.profiles.get('p1')!.skillsOff).toEqual(read);
      }
    } finally {
      db.close();
    }
  });
});

/** Seeds a minimal connection -> model -> profile -> chat chain so a message row can be inserted. */
function seedMinimalChain(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO connection (id, name, kind, extra_headers, status)
    VALUES ('conn-1', 'Test Connection', 'mock', '{}', 'unknown');
    INSERT INTO model (id, connection_id, model_id, display_name, source, currency)
    VALUES ('model-1', 'conn-1', 'test-model', 'Test Model', 'manual', 'USD');
    INSERT INTO profile (id, name, connection_id, model_id, params, tool_policy, is_default)
    VALUES ('profile-1', 'Test Profile', 'conn-1', 'model-1', '{}', '{}', 0);
    INSERT INTO chat (id, title, profile_id, pinned, created_at, updated_at)
    VALUES ('chat-1', 'Test Chat', 'profile-1', 0, 1000, 1000);
  `);
}
