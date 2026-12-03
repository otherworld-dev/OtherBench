import type { JSX } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { machineName } from '../state/machines.js';
import { useOtherBenchStore } from '../state/store.js';

/**
 * Shown on an add-on's guided chat (docs/features/guided-chats.md): which add-on made it and what it can't do, or,
 * once the add-on ended it, why. The limits are OtherBench's own, whatever the add-on or the model says.
 */
export function GuidedBanner({ chat }: { chat: Chat }): JSX.Element | null {
  const guided = chat.guided;
  const machines = useOtherBenchStore((s) => s.machines);
  if (!guided) return null;
  if (guided.endedReason !== null) {
    return (
      <div data-testid="guided-ended" role="status" className="mx-4 mb-2 rounded border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-sm">
        This guided chat from {guided.addonName} has ended: {guided.endedReason}
      </div>
    );
  }
  if (!guided.here) {
    return (
      <div data-testid="guided-elsewhere" role="status" className="mx-4 mb-2 rounded border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-sm">
        This is a guided chat from {guided.addonName}, made on {machineName(machines, chat.runsOn)}. It runs there: what you send here goes to it and is answered there, with its tools. It can&apos;t be moved here.
      </div>
    );
  }
  return (
    <div data-testid="guided-banner" role="note" className="mx-4 mb-2 rounded border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-sm">
      <span className="font-medium">Guided by {guided.addonName}.</span>{' '}
      <span className="text-[var(--text-muted)]">It can use only that add-on&apos;s own tools: no files, commands, web, browser or other chats, and none of your memory or notes.{chat.appId ? ' The app is only where it is listed: it has none of its folder, tools, notes or instructions.' : ''}</span>
    </div>
  );
}
