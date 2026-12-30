/** Claude Code's binding of the session rules (core `domain/engine-session.ts`). */
import * as rules from '@otherbench/core/domain/engine-session.js';
import type { EngineSessionStore } from '@otherbench/core/ports/store.js';

export { samePath, SessionClaims, type RecordedReply, type ReturnContext, type SessionPlan } from '@otherbench/core/domain/engine-session.js';

export type SessionInput = Omit<rules.SessionInput, 'engine'>;

export const returnTo = (input: SessionInput) => rules.returnTo({ ...input, engine: 'claude_code' });

export const pickSession = (input: SessionInput & { claims: rules.SessionClaims }) => rules.pickSession({ ...input, engine: 'claude_code' });

export class SessionRecord extends rules.SessionRecord {
  constructor(sessions: EngineSessionStore | undefined) {
    super('claude_code', sessions);
  }
}
