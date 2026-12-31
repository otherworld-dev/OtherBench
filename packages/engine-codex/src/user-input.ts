import { createHash } from 'node:crypto';
import { historyBlock } from '@otherbench/core/domain/history-block.js';
import type { SessionPlan } from '@otherbench/core/domain/engine-session.js';
import { skippedFiles, textOf, type NewImage } from '@otherbench/core/domain/new-message.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import type { UserInput } from './protocol/v2/UserInput.js';
import { fullNames } from './tools-server.js';

export const asText = (text: string): UserInput => ({ type: 'text', text, text_elements: [] });

/** The new message for a thread: what the thread doesn't hold yet, the text, then its images. */
export function userInput(req: EngineRequest, plan: SessionPlan, images: readonly NewImage[]): UserInput[] {
  const lead =
    plan.mode === 'continue'
      ? (plan.catchUp ?? '')
      : historyBlock({ messages: req.messages.slice(0, -1), reader: 'codex', engineOf: req.engineOf ?? (() => null), ...(req.historySummary ? { summary: req.historySummary } : {}) });
  const last = req.messages.at(-1);
  const skipped = skippedFiles(last);
  const note = skipped.length > 0 ? `(Attached files not sent, because Codex in OtherBench only receives images: ${skipped.join(', ')}.)` : '';
  return [
    asText([lead, textOf(last), note].filter(Boolean).join('\n\n')),
    ...images.map((image): UserInput => ('note' in image ? asText(image.note) : { type: 'image', url: `data:${image.mime};base64,${image.base64}` })),
  ];
}

const ABOUT_OTHERBENCH =
  "You are working in OtherBench, a chat app. The user reads your replies there, and OtherBench checks each of your calls, asking the user about some. A call that is refused was refused by it or by them: don't try to get the same thing done another way. A call that is still running may be waiting for the user's answer: keep waiting for it, and don't end your reply, unless it is a program meant to keep running, such as a dev server. To ask the user something, end your reply with the question.";

/** What a reply can use: Codex's own shell and patches, and OtherBench's tools. */
export interface ReplyTools {
  shell: boolean;
  patches: boolean;
  tools: readonly ToolSpec[];
}

/** The tools by the names Codex calls them by. In one order, as a changed text is sent again. */
function toolsNote({ shell, patches, tools }: ReplyTools): string {
  const own = shell ? `You can run commands with your own shell tool${patches ? ', and patch files with apply_patch' : ''}.` : '';
  // A long name is cut, so its end no longer says which tool it is.
  const isCut = ([full, name]: [string, string]): boolean => !full.endsWith(`__${name.replace(/^mcp__/, '').replace(/\W/g, '_')}`);
  const named = fullNames(tools).sort(([a], [b]) => (a < b ? -1 : 1));
  // One of OtherBench's own, and one of an MCP server, which rules write as `mcp__server__tool`.
  const examples = [false, true].map((mcp) => named.find((one) => !isCut(one) && one[1].startsWith('mcp__') === mcp)).filter((one) => one !== undefined);
  const listed =
    named.length > 0
      ? [
          `OtherBench gives you these tools: ${named.map((one) => (isCut(one) ? `${one[0]} (${one[1]})` : one[0])).join(', ')}.`,
          ...(examples.length > 0 ? [`Elsewhere they go by shorter names: ${examples.map(([full, name]) => `${name} is ${full}`).join(', and ')}.`] : []),
          'This list is current, whatever an earlier message says, but it is not all you have: your own tools come on top. Before you say that you lack a tool, look for it in both.',
        ].join(' ')
      : '';
  return own || listed ? `# Your tools\n${[own, listed].filter(Boolean).join('\n')}` : '';
}

/** What OtherBench has to say to Codex about a chat: its tools, then its prompt, rules and notes. */
export function instructionsFor(systemPrompt: string | null | undefined, tools: ReplyTools): { text: string; hash: string } {
  const text = [ABOUT_OTHERBENCH, toolsNote(tools), systemPrompt ?? ''].filter(Boolean).join('\n\n');
  return { text, hash: createHash('sha256').update(text).digest('hex').slice(0, 32) };
}

/** The same for a thread that began with others: Codex takes a thread's instructions only when it starts. */
export const changedInstructions = (text: string): string =>
  `OtherBench's instructions for this chat, as they are now. They replace any it gave before; follow these from now on.\n\n${text}`;
