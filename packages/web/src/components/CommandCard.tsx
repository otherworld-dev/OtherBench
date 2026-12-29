import { useState, type JSX } from 'react';
import { hasHiddenCharacter, readableText } from '@otherbench/core/domain/card-text.js';
import type { AskReply, CommandText, UserAsk } from '@otherbench/core/types/thread.js';
import { answerErrorText, DesktopOnlyNote } from '../lib/desktopOnly.js';
import { lineDiff, type EditDiffInfo } from '../lib/editDiff.js';
import { ApiError } from '../state/api.js';
import { EditDiff } from './EditDiff.js';
import { SkillText } from './SkillText.js';

export interface CommandCardProps {
  ask: Extract<UserAsk, { kind: 'command' }>;
  profileName: string;
  onAnswer: (askId: string, reply: AskReply) => Promise<void>;
}

const asText = (c: CommandText): string => `Description: ${readableText(c.description)}\n${c.argumentHint === '' ? '' : `Argument hint: ${readableText(c.argumentHint)}\n`}\n${readableText(c.instructions)}`;

/** What saving changes, whole: unlike a file edit's, it is what the user decides on, so nothing is cut. */
function changes(ask: CommandCardProps['ask'], replaces: CommandText): EditDiffInfo {
  const lines = lineDiff(asText(replaces), asText(ask));
  return { path: `/${ask.name}`, lines, added: lines.filter((l) => l.kind === 'add').length, removed: lines.filter((l) => l.kind === 'del').length, isNewFile: false };
}

/**
 * A command the model proposes (`propose_command`). All of it is shown, as text, with what is hidden in it spelled
 * out; only Save writes it, on the machine its chat runs on.
 */
export function CommandCard({ ask, profileName, onAnswer }: CommandCardProps): JSX.Element {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hidden = hasHiddenCharacter(ask.instructions.replace(/[\n\t]|(?<=\p{Extended_Pictographic})\uFE0F/gu, ''));

  async function send(reply: AskReply): Promise<void> {
    setPending(true);
    setError(null);
    try {
      await onAnswer(ask.id, reply);
    } catch (err) {
      console.error(`[otherbench-web] failed to answer the proposed command ${ask.id}:`, err);
      setPending(false);
      setError(err instanceof ApiError && err.status === 400 ? err.message : answerErrorText(err, 'Could not send that answer. Please try again.'));
    }
  }

  return (
    <div role="group" aria-label={`${profileName}'s proposed command`} data-testid={`ask-card-${ask.id}`} data-kind="command" className="my-1 space-y-2 rounded-sm border border-l-[3px] border-[var(--accent)] bg-[var(--bg-raised)] px-3 py-2 text-sm">
      <p className="font-medium">{profileName} proposes a command</p>
      <div>
        <p className="font-medium break-words">
          /{ask.name}
          {ask.argumentHint !== '' && <span className="ml-1 font-mono font-normal text-[var(--text-faint)]">{ask.argumentHint}</span>}
        </p>
        <p className="break-words text-[var(--text-muted)]">{ask.description}</p>
      </div>
      <SkillText skill={{ name: `/${ask.name}`, text: readableText(ask.instructions), textCut: false, paths: [], licenceText: null }} />
      {hidden && <p className="text-xs text-[var(--warn)]">It has hidden characters, shown here as &lt;U+&hellip;&gt;.</p>}
      {ask.replaces && (
        <div>
          <p className="text-xs text-[var(--warn)]">It replaces the /{ask.name} you have. This is what changes:</p>
          <EditDiff info={changes(ask, ask.replaces)} status="pending" defaultOpen wrap />
          {ask.replaces.dropsLines && <p className="text-xs text-[var(--warn)]">{"The old file's header has other lines too. The new one won't have them."}</p>}
        </div>
      )}
      {ask.claudeToo && <p className="text-xs text-[var(--warn)]">{`Claude Code has a /${ask.name} too. Yours will be used instead of Claude Code's.`}</p>}
      <p className="text-xs text-[var(--text-muted)]">
        This text is sent to your AI when you type /{ask.name}. It is saved on the computer this chat runs on, for every chat there{ask.replaces ? ', and the old one is kept' : ''}.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={pending} onClick={() => void send({ approve: true })} className="btn btn-primary px-2 py-1">
          Save
        </button>
        <button type="button" disabled={pending} onClick={() => void send({ declined: true })} className="btn px-2 py-1">
          Not now
        </button>
      </div>
      <DesktopOnlyNote />
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
