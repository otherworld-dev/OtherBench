import { createHash } from 'node:crypto';
import type { ToolSpec } from '../ports/tool-provider.js';
import { desktopTextForResult, screenContentError } from './computer-apps.js';
import { LIVE_IMAGE_LIMITS, screenToolResult, VIDEO_FOR_USER_NOTE, type ToolImageBudget } from './tool-images.js';

/**
 * OtherBench's tools on an MCP server, for an AI that runs outside OtherBench (engine-claude-code/src/relay.ts,
 * engine-codex/src/tools-server.ts): what each is called there, and what a call answers with.
 */

/** The model APIs' limit on a tool name, which the full MCP name must fit. */
const MAX_TOOL_NAME = 64;
/** `mcp__otherbench_<16 hex>__`, the part of the full name before the relay name. */
const SERVER_PART = 'mcp__otherbench_0123456789abcdef__'.length;
const MAX_RELAY_NAME = MAX_TOOL_NAME - SERVER_PART;

/**
 * The relay name for a tool the provider calls `mcp__<server>__<tool>`: that
 * name without its `mcp__`, cut to fit with a short hash of the whole name
 * when it would be too long, so two long names that start alike stay apart.
 */
export function relayName(specName: string): string {
  const bare = specName.startsWith('mcp__') ? specName.slice('mcp__'.length) : specName;
  return bare.length <= MAX_RELAY_NAME ? bare : hashedRelayName(bare);
}

/** `name` cut to leave room for a short hash of `whole`. */
export function hashedRelayName(name: string, whole = name): string {
  const hash = createHash('sha256').update(whole).digest('hex').slice(0, 6);
  return `${name.slice(0, MAX_RELAY_NAME - 7)}_${hash}`;
}

/** An MCP `CallToolResult`; core doesn't have the MCP SDK. */
export interface RelayedAnswer {
  content: { type: string; [key: string]: unknown }[];
  isError?: true;
}

/**
 * An error as MCP content. `about` is the line a tool put first in its error
 * to say whose words the message holds (the computer tool: content from the
 * screen, not from the user); it stays first, as an item of its own.
 */
export function errorAnswer(text: string, about?: unknown): RelayedAnswer {
  const said = typeof about === 'string' && about.length > 0 ? [{ type: 'text', text: about }] : [];
  return { content: [...said, { type: 'text', text }], isError: true };
}

/** A tool's own error, as `relayedAnswer` knows one. */
export function isToolError(value: unknown): value is { error: true; message: string; about?: unknown } {
  return typeof value === 'object' && value !== null && (value as { error?: unknown }).error === true && typeof (value as { message?: unknown }).message === 'string';
}

/** An item that claims to be a video, inline or a reference, whatever else it carries. */
function isVideoItem(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'video';
}

/** What each running reply has been given in images so far, so a loop of calls cannot hand its AI more than one reply may show. */
const imageBudgets = new WeakMap<object, ToolImageBudget>();

function budgetFor(reply: object): ToolImageBudget {
  let budget = imageBudgets.get(reply);
  if (!budget) {
    budget = { images: 0, bytes: 0 };
    imageBudgets.set(reply, budget);
  }
  return budget;
}

/**
 * Runs a call of `spec` and answers with what came of it: the tool's MCP content once screened, its error (or a throw,
 * say the server went away) as an error result. `reply` is an object that lives exactly as long as the reply, to count
 * its images by; `log` names the engine in a warning.
 */
export async function relayedAnswer(spec: Pick<ToolSpec, 'name' | 'source'>, run: () => Promise<unknown>, reply: object, log: string): Promise<RelayedAnswer> {
  try {
    const out = await run();
    if (isToolError(out)) return errorAnswer(out.message, out.about);
    if (Array.isArray(out)) {
      // MCP content goes on only after the same screening an API model's tool
      // result gets: images by their bytes and within the reply's budget, audio
      // and resource blobs as a note. A video is never shown to a model: it gets
      // the note an API model gets.
      const shown = out.map((item: unknown) => (isVideoItem(item) ? { type: 'text', text: VIDEO_FOR_USER_NOTE } : item));
      const screened = screenToolResult(shown, budgetFor(reply), LIVE_IMAGE_LIMITS);
      if (screened.forged) console.warn(`[${log}] a "${spec.name}" result carried a reference to a stored image; removed.`);
      return { content: screened.result as RelayedAnswer['content'] };
    }
    return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The tool provider answers a computer call's every failure itself, so this is not reached for one. Were it,
    // the words could be the desktop app's: one clean line of them, under the line that says so (core's builder).
    if (spec.source === 'computer') {
      const failed = screenContentError('computer_failed', desktopTextForResult(message));
      return errorAnswer(failed.message, failed.about);
    }
    return errorAnswer(message);
  }
}
