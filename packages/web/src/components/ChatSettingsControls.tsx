import type { JSX } from 'react';
import { CLAUDE_EFFORTS, isClaudeEffort, type ClaudeEffort } from '@otherbench/core/types/config.js';
import { CODEX_NO_PLAN_MODE } from '@otherbench/core/domain/engine-traits.js';
import { AccountSelect } from './AccountSelect.js';
import type { ChatSettings } from './useChatSettings.js';

const EFFORT_LABELS: Record<ClaudeEffort, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' };

export interface ChatSettingsControlsProps {
  settings: ChatSettings;
  planMode: boolean;
  /** A Codex profile is in the turn: it has no Plan mode, so the toggle is only there to turn off one that is on. */
  noPlanMode: boolean;
  showAutoToggle: boolean;
  autoActive: boolean;
  /** Every Claude Code profile in the turn uses an endpoint backend: no Claude login, so no classifier, plan meter or account. */
  endpointOnly: boolean;
  effort: ClaudeEffort | null;
  claudeAccount: string | null;
}

/** The composer toolbar's Plan and Auto toggles, effort and Claude account: the chat's settings for its next turns. */
export function ChatSettingsControls({ settings, planMode, noPlanMode, showAutoToggle, autoActive, endpointOnly, effort, claudeAccount }: ChatSettingsControlsProps): JSX.Element {
  const { planSaving, togglePlanMode, autoSaving, toggleAutoMode, effortSaving, changeEffort, accountSaving, changeAccount } = settings;
  return (
    <>
      {(planMode || !noPlanMode) && (
        <button
          type="button"
          aria-label="Plan mode"
          aria-pressed={planMode}
          disabled={planSaving}
          title={noPlanMode ? CODEX_NO_PLAN_MODE : 'Plan first: the model sets out a plan and waits for your approval before it changes anything (from the next message)'}
          onClick={() => void togglePlanMode()}
          className="chip shrink-0 px-2 py-0.5 font-mono text-[0.6875rem]"
        >
          Plan
        </button>
      )}

      {showAutoToggle && (
        <button
          type="button"
          aria-label="Auto mode"
          aria-pressed={autoActive}
          disabled={autoSaving}
          title={
            endpointOnly
              ? autoActive
                ? 'Auto mode is on: tool calls your profile allows run without asking. A local model has no classifier, so nothing checks them first.'
                : 'Run tool calls your profile allows without asking (no classifier checks them on a local model; applies at once, even to a reply that is running)'
              : autoActive
                ? 'Auto mode is on: Claude Code decides routine tool calls; your profile limits still apply.'
                : 'Let Claude Code decide routine tool calls (applies at once, even to a reply that is running)'
          }
          onClick={() => void toggleAutoMode()}
          className="chip shrink-0 px-2 py-0.5 font-mono text-[0.6875rem]"
        >
          Auto
        </button>
      )}

      {showAutoToggle && (
        <select
          aria-label="Effort"
          value={effort ?? ''}
          disabled={effortSaving}
          title="Effort: how much Claude Code thinks before it answers, from the next message. Default follows your Claude Code settings."
          onChange={(e) => void changeEffort(isClaudeEffort(e.target.value) ? e.target.value : null)}
          className={`chip shrink-0 field-sizing-content bg-[var(--bg)] px-1.5 py-0.5 font-mono text-[0.6875rem] ${effort ? 'chip-on' : ''}`}
        >
          {/* Just the level, to keep the toolbar to one line; the tooltip says what it is. */}
          <option value="">default</option>
          {CLAUDE_EFFORTS.map((level) => (
            <option key={level} value={level}>
              {EFFORT_LABELS[level]}
            </option>
          ))}
        </select>
      )}

      {/* The Claude login's accounts, so like the plan meter not for a Claude Code profile on an endpoint. */}
      {showAutoToggle && !endpointOnly && <AccountSelect value={claudeAccount} disabled={accountSaving} onChange={(next) => void changeAccount(next)} />}
    </>
  );
}
