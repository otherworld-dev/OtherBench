import type { DatabaseSync } from 'node:sqlite';
import type { GuidedChat, GuidedData, GuidedToolShape } from '@otherbench/core/domain/guided.js';
import type { GuidedChatStore } from '@otherbench/core/ports/store.js';

interface Row {
  chat_id: string;
  addon_id: string;
  addon_name: string;
  instructions: string;
  data_json: string;
  tools_json: string;
  unattended: number;
  ended_reason: string | null;
  created_at: number;
}

/** JSON this repo wrote, read back as a list; anything else reads as an empty one (so a damaged row offers no tools). */
function list<T>(text: string): T[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? (value as T[]) : [];
  } catch {
    return [];
  }
}

function fromRow(r: Row): GuidedChat {
  return {
    chatId: r.chat_id,
    addonId: r.addon_id,
    addonName: r.addon_name,
    instructions: r.instructions,
    data: list<GuidedData>(r.data_json),
    tools: list<GuidedToolShape>(r.tools_json),
    unattended: r.unattended === 1,
    endedReason: r.ended_reason,
    createdAt: r.created_at,
  };
}

/** Guided chats (migration 059): local to this machine, never synced. */
export class SqliteGuidedChatStore implements GuidedChatStore {
  constructor(private readonly db: DatabaseSync) {}

  add(row: Omit<GuidedChat, 'endedReason' | 'createdAt' | 'unattended'> & { createdAt?: number; unattended?: boolean }): void {
    this.db
      .prepare('INSERT INTO guided_chat (chat_id, addon_id, addon_name, instructions, data_json, tools_json, unattended, ended_reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
      .run(row.chatId, row.addonId, row.addonName, row.instructions, JSON.stringify(row.data), JSON.stringify(row.tools), row.unattended === true ? 1 : 0, row.createdAt ?? Date.now());
  }

  get(chatId: string): GuidedChat | null {
    const r = this.db.prepare('SELECT * FROM guided_chat WHERE chat_id = ?').get(chatId) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  listForAddon(addonId: string): GuidedChat[] {
    return (this.db.prepare('SELECT * FROM guided_chat WHERE addon_id = ? ORDER BY created_at ASC, rowid ASC').all(addonId) as unknown as Row[]).map(fromRow);
  }

  end(chatId: string, reason: string): void {
    this.db.prepare('UPDATE guided_chat SET ended_reason = ? WHERE chat_id = ? AND ended_reason IS NULL').run(reason, chatId);
  }
}
