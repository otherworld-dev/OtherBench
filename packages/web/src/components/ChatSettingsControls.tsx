import type { JSX } from 'react';
import { CLAUDE_EFFORTS, isClaudeEffort, type ClaudeEffort } from '@otherbench/core/types/config.js';
import { AccountSelect } from './AccountSelect.js';
import type { ChatSettings } from './useChatSettings.js';

const EFFORT_LABELS: Record<ClaudeEffort, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'extra high', max: 'max' };

export interface ChatSettingsControlsProps {
  settings: ChatSettings;
  planMode: boolean;
  /** A Codex profile is in the turn. */
  codex: boolean;
  /** A Claude Code profile is in the turn. */
  claudeCode: boolean;
  autoActive: boolean;
  /** Every Claude Code profile in the turn uses an endpoint backend: no Claude login, so no classifier, plan meter or account. */
  endpointOnly: boolean;
  effort: ClaudeEffort | null;
  claudeAccount: string | null;
}

/** What Auto does for the AIs in the turn: one that is on, or what turning it on would do. */
function autoTitle(on: boolean, claudeCode: boolean, codex: boolean, endpointOnly: boolean): string {
  if (on) {
    const claude = endpointOnly
      ? 'tool calls your profile allows run without asking. A local model has no classifier, so nothing checks them first.'
      : 'Claude Code decides routine tool calls; your profile limits still apply.';
    const own = 'Codex works in this chat’s folders without asking. It still asks before it leaves its sandbox, uses a command that names a place outside those folders, changes a file that sets up an AI or git, or uses the web, the browser, the computer or an MCP tool that needs your approval.';
    return `Auto mode is on: ${[...(claudeCode ? [claude] : []), ...(codex ? [own] : [])].join(' ')}`;
  }
  const now = 'applies at once, even to a reply that is running';
  if (codex) return `${claudeCode ? `${endpointOnly ? 'Run tool calls your profile allows without asking' : 'Let Claude Code decide routine tool calls'}, and let` : 'Let'} Codex work in this chat’s folders without asking (${now})`;
  return endpointOnly ? `Run tool calls your profile allows without asking (no classifier checks them on a local model; ${now})` : `Let Claude Code decide routine tool calls (${now})`;
}

/** What the effort levels do for the AIs in the turn. */
function effortTitle(claudeCode: boolean, codex: boolean): string {
  if (!codex) return 'Effort: how much Claude Code thinks before it answers, from the next message. Default follows your Claude Code settings.';
  const nearest = "a level the model doesn't have becomes the nearest it has";
  if (!claudeCode) return `Effort: how much Codex thinks before it answers, from the next message. Default is the model's own, and ${nearest}.`;
  return `Effort: how much Claude Code and Codex think before they answer, from the next message. Default follows your Claude Code settings, and the Codex model's own. In Codex ${nearest}.`;
}

/** The composer toolbar's Plan and Auto toggles, effort and Claude account: the chat's settings for its next turns. */
export function ChatSettingsControls({ settings, planMode, codex, claudeCode, autoActive, endpointOnly, effort, claudeAccount }: ChatSettingsControlsProps): JSX.Element {
  const { planSaving, togglePlanMode, autoSaving, toggleAutoMode, effortSaving, changeEffort, accountSaving, changeAccount } = settings;
  return (
    <>
      <button
        type="button"
        aria-label="Plan mode"
        aria-pressed={planMode}
        disabled={planSaving}
        title="Plan first: the model sets out a plan and waits for your approval before it changes anything (from the next message)"
        onClick={() => void togglePlanMode()}
        className="chip shrink-0 px-2 py-0.5 font-mono text-[0.6875rem]"
      >
        Plan
      </button>

      {(claudeCode || codex) && (
        <button
          type="button"
          aria-label="Auto mode"
          aria-pressed={autoActive}
          disabled={autoSaving}
          title={autoTitle(autoActive, claudeCode, codex, endpointOnly)}
          onClick={() => void toggleAutoMode()}
          className="chip shrink-0 px-2 py-0.5 font-mono text-[0.6875rem]"
        >
          Auto
        </button>
      )}

      {(claudeCode || codex) && (
        <select
          aria-label="Effort"
          value={effort ?? ''}
          disabled={effortSaving}
          title={effortTitle(claudeCode, codex)}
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
      {claudeCode && !endpointOnly && <AccountSelect value={claudeAccount} disabled={accountSaving} onChange={(next) => void changeAccount(next)} />}
    </>
  );
}
