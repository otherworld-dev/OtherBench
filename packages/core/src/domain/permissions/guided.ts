/**
 * The broker's rule for a call in a guided chat (`ToolContext.guided`,
 * docs/features/guided-chats.md), applied before every other branch: the
 * policy ceiling, plan mode, the job rules, every source's own shortcuts,
 * the grants and any card. The user is there, but a guided chat runs on
 * content the add-on doesn't vouch for, so nothing here asks either:
 *
 *   - a call to one of this chat's own add-on tools (source `'addon'`, named in
 *     the chat's row) is allowed (`grantedBy: 'guided'`) and audited, with no
 *     card (decided 2026-11-28: they reach only the add-on's own code,
 *     and a card for every step ticked would defeat the point);
 *   - every other call is refused, whatever its source: OtherBench's own tools,
 *     Claude Code's (internal ones too), MCP, and an add-on tool that isn't
 *     this chat's.
 *
 * And outside a guided chat, an `'addon'` tool is refused outright: nothing but
 * a guided turn hands one out, so one turning up anywhere else is a fault.
 */
import { GUIDED_TOOL_REFUSAL } from '../guided.js';
import type { ToolContext, ToolSpec } from '../../ports/tool-provider.js';
import type { Decision } from './decision.js';

/** An add-on tool reached outside its guided chat. */
export const ADDON_TOOL_OUTSIDE_GUIDED = 'Add-on tools work only in the guided chat they were given to.';

/** The guided rule's decision, or null when it has nothing to say (an ordinary call outside a guided chat). */
export function guidedDecision(tool: ToolSpec, ctx: ToolContext): Decision | null {
  if (ctx.guided === undefined) return tool.source === 'addon' ? { kind: 'deny', reason: ADDON_TOOL_OUTSIDE_GUIDED, guided: true } : null;
  if (tool.source === 'addon' && ctx.guided.tools.includes(tool.name)) return { kind: 'allow', grantedBy: 'guided' };
  return { kind: 'deny', reason: GUIDED_TOOL_REFUSAL, guided: true };
}
