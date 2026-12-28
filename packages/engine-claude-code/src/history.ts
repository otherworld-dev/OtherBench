import type { EngineId } from '@otherbench/core/domain/engine-traits.js';
import { historyBlock, type HistoryBlockInput } from '@otherbench/core/domain/history-block.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';

export { HISTORY_CHAR_LIMIT } from '@otherbench/core/domain/history-block.js';

/**
 * OtherBench's history for a branch, as context for a fresh Claude Code session
 * (spec §2 rule 2): every message before the new user message, which is the
 * last of `history` once system prompts are left out. See `historyBlock`.
 */
export function renderHistory(history: CanonMessage[], engineOf: (m: CanonMessage) => EngineId | null = () => null, summary?: HistoryBlockInput['summary']): string {
  return historyBlock({ messages: history.filter((m) => m.role !== 'system').slice(0, -1), reader: 'claude_code', engineOf, ...(summary ? { summary } : {}) });
}
