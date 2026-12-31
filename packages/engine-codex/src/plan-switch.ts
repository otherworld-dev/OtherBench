import { PLAN_TOOL } from '@otherbench/core/domain/thread-tools.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';

/**
 * Plan mode for Codex. Its sandbox belongs to the process, so a reply plans in one that can write nothing. Once the plan
 * is approved that turn ends, and the same reply goes on in the same thread, in a process with the profile's own limits.
 */

/** The limits a reply plans in: the profile's, with nothing writable. */
export const whilePlanning = (policy: ToolPolicy): ToolPolicy => (policy.fs === 'readwrite' ? { ...policy, fs: 'read' } : policy);

/** What anything Codex still tries in the planning process is told once the plan is approved. */
export const PLAN_HELD = 'The user approved your plan, but nothing can be changed in this turn. End your turn now, without another call: OtherBench then asks you to go on, and lets you change things.';

/** What `propose_plan` answers Codex with once the plan is approved, in place of being told to go ahead there and then. */
export const planAnswer = (tool: string, answer: unknown): unknown => (tool === PLAN_TOOL ? PLAN_HELD : answer);

/** What the second turn starts with. */
export const CARRY_OUT = "(OtherBench: the user approved your plan. You may now change things, within this chat's usual limits and approvals. Carry the plan out.)";

/** The plan was approved, but the turn that carries it out never began. */
export class NotCarriedOut extends Error {
  constructor(cause: unknown) {
    super('The approved plan could not be started on.', { cause });
  }
}

export const notCarriedOut = (why: string): string => `Your plan was approved, but Codex couldn't start on it: ${why.replace(/[.\s]*$/, '.')} Send another message to carry on.`;
