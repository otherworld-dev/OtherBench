import { useState, type JSX } from 'react';
import { ApiError } from '../state/api.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { sendFailure } from './sendFailure.js';

/** Whether a send was refused because Claude still works in the background in the chat and the profile is on another engine. */
export function isBackgroundRunning(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.kind === 'background-running';
}

interface SwitchQuestion {
  /** The profile (or, for a compare, profiles) the message goes to. */
  to: string;
  /**
   * Sends again, telling the server to stop the work first. The chat may have
   * moved on since the question opened (Claude's work ended and it replied by
   * itself), so this goes by the chat as it is when called, not as it was.
   * Rejects when it fails: the question stays open and says why (sendFailure).
   */
  send: () => Promise<void>;
}

/**
 * The question asked before a chat moves to another engine while Claude still
 * works in the background in it. `ask` opens it and `dialog` is what to draw.
 * Nothing has been sent when it opens, and Cancel sends nothing. It belongs to
 * the chat it was asked in: showing another chat drops it.
 */
export function useSwitchQuestion(chatId: string | null): { ask: (question: SwitchQuestion) => void; dialog: JSX.Element | null } {
  const [question, setQuestion] = useState<(SwitchQuestion & { chatId: string | null }) | null>(null);
  if (question !== null && question.chatId !== chatId) setQuestion(null);
  return {
    // With the chat of the render the send began in, so a refusal that comes after the chat has changed asks nothing.
    ask: (asked) => setQuestion({ ...asked, chatId }),
    dialog: question && question.chatId === chatId ? (
      <ConfirmDialog
        title="Claude is still working"
        message={`Claude has work running in the background in this chat. Stop it and send this to ${question.to}?`}
        confirmLabel="Stop it and send"
        onConfirm={async () => {
          try {
            await question.send();
          } catch (err) {
            console.error("[otherbench-web] failed to stop Claude's background work and send:", err);
            throw new Error(sendFailure(err), { cause: err });
          }
          setQuestion((now) => (now === question ? null : now));
        }}
        onCancel={() => setQuestion(null)}
      />
    ) : null,
  };
}
