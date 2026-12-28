import { useState, type JSX } from 'react';
import { ApiError } from '../state/api.js';
import { ConfirmDialog } from './ConfirmDialog.js';

/** Whether a send was refused because Claude still works in the background in the chat and the profile is on another engine. */
export function isBackgroundRunning(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409 && err.kind === 'background-running';
}

interface SwitchQuestion {
  /** The profile (or, for a compare, profiles) the message goes to. */
  to: string;
  /** Sends again, telling the server to stop the work first. Rejects when that fails: the question stays open and says why. */
  send: () => Promise<void>;
}

/**
 * The question asked before a chat moves to another engine while Claude still
 * works in the background in it. `ask` opens it and `dialog` is what to draw.
 * Nothing has been sent when it opens, and Cancel sends nothing.
 */
export function useSwitchQuestion(): { ask: (question: SwitchQuestion) => void; dialog: JSX.Element | null } {
  const [question, setQuestion] = useState<SwitchQuestion | null>(null);
  return {
    ask: setQuestion,
    dialog: question && (
      <ConfirmDialog
        title="Claude is still working"
        message={`Claude has work running in the background in this chat. Stop it and send this to ${question.to}?`}
        confirmLabel="Stop it and send"
        onConfirm={async () => {
          await question.send();
          setQuestion(null);
        }}
        onCancel={() => setQuestion(null)}
      />
    ),
  };
}
