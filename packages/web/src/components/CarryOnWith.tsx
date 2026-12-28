import { useMemo, useRef, useState, type JSX } from 'react';
import { chatLockOf } from '@otherbench/core/domain/chat-lock.js';
import { canCarryOn, carryOnTargets, ENGINE_GROUP_NAMES } from '@otherbench/core/domain/engine-traits.js';
import { contextLineOf } from '@otherbench/core/domain/context-lines.js';
import { isHandoverRequest } from '@otherbench/core/domain/handover.js';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { Profile } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { toast } from '../lib/toasts.js';
import { api } from '../state/api.js';
import { useFeatures } from '../state/features.js';
import { useOtherBenchStore } from '../state/store.js';
import { Menu } from './Menu.js';
import { isBackgroundRunning, useSwitchQuestion } from './useSwitchQuestion.js';

/** A job or guided chat (or one locked in a way this build doesn't know) stays on the profile it was given. */
function staysOnItsProfile(chat: Chat): boolean {
  const lock = chatLockOf(chat.locked);
  return !!chat.guided || (lock !== null && lock.kind !== 'incognito');
}

/**
 * "Carry on with..." under a reply that stopped on a limit, a sign-in
 * problem, service trouble or a refusal: a list of the other AIs, and the one
 * chosen carries on from there. Not in a job or guided chat, on a handover
 * summary or a compact, in a chat another machine runs, or once something follows the
 * reply. The server checks all of it again.
 */
export function CarryOnWith({ message }: { message: CanonMessage }): JSX.Element | null {
  const chat = useOtherBenchStore((s) => s.chats.find((c) => c.id === message.chatId));
  if (!canCarryOn(message)) return null;
  if (!chat || staysOnItsProfile(chat)) return null;
  return <CarryOnButton message={message} runsOn={chat.runsOn} />;
}

function CarryOnButton({ message, runsOn }: { message: CanonMessage; runsOn: string }): JSX.Element | null {
  const { id: messageId, chatId, parentId } = message;
  const profiles = useOtherBenchStore((s) => s.profiles);
  const connections = useOtherBenchStore((s) => s.connections);
  // Until the machines have loaded, the chat is taken to run here; the server refuses it if not.
  const selfNodeId = useOtherBenchStore((s) => s.machines?.self.id ?? runsOn);
  const goneOn = useOtherBenchStore((s) => Object.values(s.messages).some((m) => m.parentId === messageId));
  const handoverOrCompact = useOtherBenchStore((s) => {
    const parent = parentId !== null ? s.messages[parentId] : undefined;
    return parent !== undefined && (isHandoverRequest(parent) || contextLineOf(parent)?.kind === 'compact');
  });
  const defaults = useFeatures((f) => f.engineDefaults);
  const targets = useMemo(() => carryOnTargets({ failed: message, profiles, connections, defaults, selfNodeId }), [message, profiles, connections, defaults, selfNodeId]);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const switchQuestion = useSwitchQuestion(chatId);

  async function send(profile: Profile, stopBackground = false): Promise<void> {
    setBusy(true);
    try {
      await api.chats.carryOn(chatId, { messageId, profileId: profile.id, ...(stopBackground ? { stopBackground } : {}) });
      useOtherBenchStore.getState().pickComposerProfile(chatId, profile.id);
    } finally {
      setBusy(false);
    }
  }

  async function choose(profile: Profile): Promise<void> {
    try {
      await send(profile);
    } catch (err) {
      if (isBackgroundRunning(err)) {
        switchQuestion.ask({ to: profile.name, send: () => send(profile, true) });
        return;
      }
      console.error('[otherbench-web] failed to carry a reply on with another AI:', err);
      toast({ tone: 'error', chatId, text: err instanceof Error && err.message ? err.message : "Couldn't carry on with that AI." });
    }
  }

  const offered = selfNodeId === runsOn && !goneOn && !handoverOrCompact && targets.length > 0;
  // An open question outlives the button (Claude may reply by itself meanwhile), and keeps its place here, so the server's answer to it is seen.
  return (
    <>
      {offered && (
        <button
          ref={buttonRef}
          type="button"
          disabled={busy}
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          // The menu closes on a press outside it, this button included: kept from it, so a second press closes rather than reopens.
          onPointerDown={(e) => {
            if (menu !== null) e.nativeEvent.stopImmediatePropagation();
          }}
          onClick={(e) => {
            const at = e.currentTarget.getBoundingClientRect();
            setMenu(menu === null ? { x: at.left, y: at.bottom + 4 } : null);
          }}
          className="btn px-2 py-0.5 text-xs"
        >
          Carry on with...
        </button>
      )}
      {offered && menu !== null && (
        <Menu
          label="Carry on with"
          position={menu}
          items={targets.map(({ group, profile }) => ({ id: group, label: `${ENGINE_GROUP_NAMES[group]} · ${profile.name}`, onSelect: () => void choose(profile) }))}
          onClose={(reason) => {
            setMenu(null);
            if (reason === 'dismiss') buttonRef.current?.focus();
          }}
        />
      )}
      {switchQuestion.dialog}
    </>
  );
}
