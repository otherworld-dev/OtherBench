import { compareHlc, maxHlc } from './hlc.js';

/**
 * What syncs between paired machines and how conflicts resolve (v2 spec §4,
 * plan Task 50). Pure: the SQLite sync repo applies these rules to rows.
 */

/** Synced tables, parents before children: the order a batch is applied in. */
export const SYNC_TABLES = [
  'location',
  'location_path',
  'connection',
  'model',
  'profile',
  'project',
  'app_folder',
  'app',
  'app_notes',
  'issue_tick',
  'project_memory',
  'global_memory',
  'chat',
  'message',
  'attachment',
  'usage',
  'artifact',
  'artifact_version',
  'media_workflow',
] as const;
export type SyncTable = (typeof SYNC_TABLES)[number];

/**
 * The SecretStore reference a connection's API key is kept under, always
 * derived from its id: a synced row can't name another secret to be read
 * or overwritten through it.
 */
export function connectionSecretRef(connectionId: string): string {
  return `conn:${connectionId}`;
}

/** A blob's name on disk is its SHA-256: anything else is refused before it reaches a path. */
export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/**
 * How long a paired machine's cursor must have stood before the change log is tidied up to it. A machine that
 * loses its newest commits (a power cut, with the database flushed at checkpoints) comes back asking from
 * further back, and what it asks for must still be there. Far longer than commits can stay unflushed.
 */
export const PULL_SETTLE_MS = 7 * 24 * 60 * 60_000;

/**
 * How old a delete must be, as well as pulled by every paired machine, before its tombstone goes. The age is
 * for machines that aren't paired now but hold the row: one unpaired and paired again, or put back from a copy.
 * Their old row is turned down for as long as the tombstone is kept.
 */
export const TOMBSTONE_KEEP_MS = 90 * 24 * 60 * 60_000;

export function isSyncTable(t: string): t is SyncTable {
  return (SYNC_TABLES as readonly string[]).includes(t);
}

/** A row as it travels: its columns (`hlc` and `field_hlc` carried separately). */
export type SyncRow = Record<string, unknown>;

export type ChangeRow =
  | {
      tbl: SyncTable;
      id: string;
      op: 'upsert';
      hlc: string;
      row: SyncRow;
      /** chat only: the stamp of each field's last change. */
      fieldHlc?: Record<string, string>;
      /** connection only: its API key, sent inside the TLS session unless the connection keeps it home. */
      secret?: string;
    }
  | { tbl: SyncTable; id: string; op: 'delete'; hlc: string };

export interface ChangeBatch {
  rows: ChangeRow[];
  /** The cursor to ask from next time. */
  nextSeq: number;
  more: boolean;
}

/**
 * Whether an incoming upsert of a whole row should be written. Delete wins:
 * a row deleted here stays deleted, whatever arrives later -- except one that
 * can legitimately be created again under the same key (`recreatable`, a
 * location path), where the newer of the delete and the upsert wins.
 * Otherwise the newer stamp wins; an equal one is the same change come back.
 */
export function mergeRow(
  localHlc: string | null,
  incomingHlc: string,
  tombstoneHlc: string | null,
  recreatable = false
): 'write' | 'skip' {
  if (tombstoneHlc !== null) {
    if (!recreatable || compareHlc(incomingHlc, tombstoneHlc) <= 0) return 'skip';
  }
  if (localHlc === null) return 'write';
  return compareHlc(incomingHlc, localHlc) > 0 ? 'write' : 'skip';
}

/**
 * An issue tick's `through` (ISO time of the activity ticked through) only
 * moves forward: of two, the later, compared as dates since the same moment can
 * be written more than one way. A tie, or a time that doesn't parse, keeps `a`.
 * The repo's write and sync's merge both use it, so neither a later write nor a
 * peer's row can bring back activity already ticked off.
 */
export function laterThrough(a: string, b: string): string {
  const at = Date.parse(a);
  const bt = Date.parse(b);
  if (Number.isNaN(bt)) return a;
  if (Number.isNaN(at)) return b;
  return bt > at ? b : a;
}

/**
 * A chat's fields, each with the columns it covers. Two machines editing
 * different fields of one chat (one renames it, the other pins it) both win.
 * `created_at` never changes; `updated_at` takes the later of the two.
 */
export const CHAT_FIELDS: Record<string, string[]> = {
  title: ['title'],
  profileId: ['profile_id'],
  headMessageId: ['head_message_id'],
  workspace: ['workspace_location_id', 'workspace_subpath', 'workspace_root', 'workspace_node'],
  runsOn: ['runs_on'],
  pinned: ['pinned'],
  projectPinned: ['project_pinned'],
  unread: ['unread'],
  dealtWithAt: ['dealt_with_at'],
  notes: ['notes'],
  archivedAt: ['archived_at'],
  autoMode: ['auto_mode'],
  planMode: ['plan_mode'],
  effort: ['effort'],
  claudeAccount: ['claude_account'],
  accountAutoSwitch: ['account_auto_switch'],
  contextTokens: ['context_tokens'],
  handoverAskAt: ['handover_ask_at'],
  handoverSuggest: ['handover_suggest'],
  folders: ['folders'],
  projectId: ['project_id'],
  appId: ['app_id'],
  memoryCursor: ['memory_cursor'],
  globalMemoryCursor: ['global_memory_cursor'],
  memoryExcluded: ['memory_excluded'],
  sortOrder: ['sort_order'],
};

export interface ChatSide {
  row: SyncRow;
  hlc: string;
  fieldHlc: Record<string, string>;
}

/** A field's stamp: its own, or the row's for a field never stamped on its own (a row from before field stamps). */
function fieldStamp(side: ChatSide, field: string): string {
  return side.fieldHlc[field] ?? side.hlc;
}

/**
 * Merges an incoming chat into the local one field by field, the newer
 * stamp winning each. `accept(field, row)` can refuse a field whose value
 * can't be applied yet (a head message that hasn't arrived): it keeps the
 * local value AND the local stamp, so the same change is taken when it comes
 * again. The merged row's stamp is the newest field stamp kept.
 */
export function mergeChatFields(
  local: ChatSide | null,
  incoming: ChatSide,
  accept: (field: string, row: SyncRow) => boolean = () => true
): ChatSide & { changed: boolean } {
  if (!local) {
    const row = { ...incoming.row };
    const fieldHlc: Record<string, string> = {};
    for (const field of Object.keys(CHAT_FIELDS)) {
      if (accept(field, incoming.row)) {
        fieldHlc[field] = fieldStamp(incoming, field);
      } else {
        // Older than any real stamp, so the value is taken when it can be.
        fieldHlc[field] = '';
        for (const col of CHAT_FIELDS[field]!) row[col] = null;
      }
    }
    const hlc = Object.values(fieldHlc).reduce((a, b) => maxHlc(a, b), '');
    return { row, fieldHlc, hlc: hlc || incoming.hlc, changed: true };
  }
  const row = { ...local.row };
  const fieldHlc = { ...local.fieldHlc };
  let changed = false;
  for (const [field, cols] of Object.entries(CHAT_FIELDS)) {
    const theirs = fieldStamp(incoming, field);
    if (compareHlc(theirs, fieldStamp(local, field)) <= 0) continue;
    if (!accept(field, incoming.row)) continue;
    for (const col of cols) row[col] = incoming.row[col] ?? null;
    fieldHlc[field] = theirs;
    changed = true;
  }
  const updatedLocal = Number(local.row['updated_at'] ?? 0);
  const updatedIncoming = Number(incoming.row['updated_at'] ?? 0);
  if (updatedIncoming > updatedLocal) {
    row['updated_at'] = updatedIncoming;
    changed = true;
  }
  const hlc = Object.values(fieldHlc).reduce((a, b) => maxHlc(a, b), local.hlc);
  return { row, fieldHlc, hlc, changed };
}
