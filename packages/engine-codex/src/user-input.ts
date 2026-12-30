import { createHash } from 'node:crypto';
import { historyBlock } from '@otherbench/core/domain/history-block.js';
import type { SessionPlan } from '@otherbench/core/domain/engine-session.js';
import { skippedFiles, textOf, type NewImage } from '@otherbench/core/domain/new-message.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { UserInput } from './protocol/v2/UserInput.js';

/** The new message for a thread: what the thread doesn't hold yet, the text, then its images. */
export function userInput(req: EngineRequest, plan: SessionPlan, images: readonly NewImage[]): UserInput[] {
  const lead =
    plan.mode === 'continue'
      ? (plan.catchUp ?? '')
      : historyBlock({ messages: req.messages.slice(0, -1), reader: 'codex', engineOf: req.engineOf ?? (() => null), ...(req.historySummary ? { summary: req.historySummary } : {}) });
  const last = req.messages.at(-1);
  const skipped = skippedFiles(last);
  const note = skipped.length > 0 ? `(Attached files not sent, because Codex in OtherBench only receives images: ${skipped.join(', ')}.)` : '';
  const text = (value: string): UserInput => ({ type: 'text', text: value, text_elements: [] });
  return [
    text([lead, textOf(last), note].filter(Boolean).join('\n\n')),
    ...images.map((image): UserInput => ('note' in image ? text(image.note) : { type: 'image', url: `data:${image.mime};base64,${image.base64}` })),
  ];
}

const ABOUT_OTHERBENCH =
  "You are working in OtherBench, a chat app. The user reads your replies there, and OtherBench checks each of your calls, asking the user about some. A call that is refused was refused by it or by them: don't try to get the same thing done another way. To ask the user something, end your reply with the question.";

/** What OtherBench has to say to Codex about a chat: its prompt, rules and notes. */
export function instructionsFor(systemPrompt: string | null | undefined): { text: string; hash: string } {
  const text = [ABOUT_OTHERBENCH, systemPrompt ?? ''].filter(Boolean).join('\n\n');
  return { text, hash: createHash('sha256').update(text).digest('hex').slice(0, 32) };
}

/** The same for a thread that began with others: Codex takes a thread's instructions only when it starts. */
export const changedInstructions = (text: string): string =>
  `OtherBench's instructions for this chat, as they are now. They replace any it gave before; follow these from now on.\n\n${text}`;
