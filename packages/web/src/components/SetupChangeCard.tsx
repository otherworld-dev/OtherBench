import { useEffect, useMemo, useState, type JSX } from 'react';
import type { SetupChangeView, SetupFileView } from '@otherbench/core/ports/store.js';
import { textDiff } from '../lib/editDiff.js';
import { api } from '../state/api.js';
import { useOtherBenchStore } from '../state/store.js';
import { EditDiff } from './EditDiff.js';

const KIND_WORDS: Record<SetupFileView['kind'], string> = { created: 'New file', changed: 'Changed', deleted: 'Deleted' };

/** The setup changes waiting that this chat's replies made, or that hold Claude Code back in its folder; re-read on every change. */
export function useSetupChanges(chatId: string | null): SetupChangeView[] {
  const version = useOtherBenchStore((s) => s.setupChangesVersion);
  const [read, setRead] = useState<{ chatId: string; changes: SetupChangeView[] } | null>(null);
  useEffect(() => {
    if (chatId === null) return;
    let live = true;
    api.setupChanges
      .forChat(chatId)
      .then(({ changes }) => {
        if (live) setRead({ chatId, changes });
      })
      .catch((err: unknown) => console.error('[otherbench-web] failed to read the setup changes:', err));
    return () => {
      live = false;
    };
  }, [chatId, version]);
  return read !== null && read.chatId === chatId ? read.changes : NONE;
}

const NONE: SetupChangeView[] = [];

/**
 * Files that set up the user's AIs, changed by a reply's command (docs/features/setup-changes.md). Under that reply, or
 * at the end of a thread that doesn't show it. Claude Code doesn't start in the folder until this is answered. One made
 * by a reply still running in another chat is only shown.
 */
export function SetupChangeCard({ change, chatId, elsewhere = false }: { change: SetupChangeView; chatId: string; elsewhere?: boolean }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const answer = (keep: boolean): void => {
    setBusy(true);
    setError(null);
    api.setupChanges
      .answer(chatId, change.id, keep, change.version)
      .catch((err: unknown) => {
        console.error('[otherbench-web] answering a setup change failed:', err);
        setError(err instanceof Error ? err.message : String(err));
        // Refused, so what is shown may be old: read it again.
        useOtherBenchStore.setState((s) => ({ setupChangesVersion: s.setupChangesVersion + 1 }));
      })
      .finally(() => setBusy(false));
  };

  return (
    <div data-testid="setup-change-card" className="my-2 rounded border border-[var(--warn)] px-3 py-2 text-xs">
      <p className="font-semibold text-[var(--text)]">{elsewhere ? 'A reply changed files that set up your AIs' : 'This reply changed files that set up your AIs'}</p>
      <p className="mt-0.5 break-all text-[var(--text-muted)]">{change.folder}</p>
      <p className="mt-0.5 text-[var(--text-muted)]">Claude Code won&apos;t start in this folder until you keep or undo them.</p>
      <p className="mt-0.5 text-[var(--text-muted)]">Edits made elsewhere while it ran show up here too.</p>
      {change.files.map((file) => (
        <SetupFileRow key={file.path} file={file} running={change.running} />
      ))}
      {!change.checkedAll && <p className="mt-1 text-[var(--warn)]">OtherBench couldn&apos;t check everything in this folder, so other files may have changed too.</p>}
      {error !== null && (
        <p role="alert" className="mt-1 break-words text-[var(--danger)]">
          {error}
        </p>
      )}
      {change.running ? (
        <p className="mt-2 text-[var(--text-muted)]">You can answer when the reply in that chat ends.</p>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => answer(true)} className="btn px-2 py-0.5">
            Keep
          </button>
          {change.files.some((f) => f.undoable) && (
            <button type="button" disabled={busy} onClick={() => answer(false)} className="btn px-2 py-0.5">
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SetupFileRow({ file, running }: { file: SetupFileView; running: boolean }): JSX.Element {
  // With a note, only what Undo would put back can be shown.
  const info = useMemo(() => (file.note === null || file.before !== null ? textDiff(file.path, file.before, file.after) : null), [file]);
  return (
    <div className="mt-1">
      <span className="text-[var(--text-muted)]">{KIND_WORDS[file.kind]}</span>
      {(file.note !== null || !info) && (
        <p className="break-words">
          <span className="break-all font-mono">{file.path}</span>
          <span className="text-[var(--text-muted)]">
            : {file.note}
            {info && ' What it held before:'}
          </span>
        </p>
      )}
      {info && <EditDiff info={info} />}
      {file.kind === 'created' && file.undoable && !running && <p className="text-[var(--text-muted)]">Undo deletes this file. If the command moved it here, this is the only copy.</p>}
    </div>
  );
}
