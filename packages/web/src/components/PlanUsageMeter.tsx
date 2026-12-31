import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { MAIN_ACCOUNT } from '@otherbench/core/types/claude-accounts.js';
import type { PlanUsage, PlanWindow } from '@otherbench/core/types/usage.js';
import { api } from '../state/api.js';
import { useClaudeAccounts } from '../state/claudeAccounts.js';
import { useChanged } from '../lib/useChanged.js';

/** How often an open meter reads the plan usage again (the server serves its last reading until it's this old). */
export const PLAN_USAGE_POLL_MS = 5 * 60_000;

/** The plan-wide windows the compact line shows, with their short names; the rest are in the tooltip. */
const SHORT: Record<string, string> = { five_hour: '5h', seven_day: 'week' };

/** A model's own weekly window ("model:Fable"), which the plan counts apart from the plan-wide week. */
const MODEL_WINDOW = 'model:';

/** The short name the compact line gives a window ("5h", "week", "fable"), or null for one only the tooltip lists. */
export function shortWindowName(id: string): string | null {
  if (id.startsWith(MODEL_WINDOW)) return id.slice(MODEL_WINDOW.length).toLowerCase();
  return SHORT[id] ?? null;
}

/** A plan's model windows, in the order they were read. */
export function modelWindows(usage: PlanUsage): PlanWindow[] {
  return usage.windows.filter((w) => w.id.startsWith(MODEL_WINDOW));
}

/** Amber from 80% used, red from 95%. */
export function usageColour(percent: number): string {
  if (percent >= 95) return 'text-[var(--danger)]';
  if (percent >= 80) return 'text-[var(--warn)]';
  return 'text-[var(--text-muted)]';
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** "15:10" for a time today, "Thu 16:00" for another day. */
export function formatReset(at: number, now: number): string {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return sameDay ? clock(at) : `${new Date(at).toLocaleDateString([], { weekday: 'short' })} ${clock(at)}`;
}

/** One line per window, then when it was read: the tooltip, and what a screen reader hears. */
export function usageDetails(usage: PlanUsage, now: number): string {
  const line = (w: PlanWindow) => `${w.label}: ${Math.round(w.percent)}% used${w.resetsAt !== null ? `, resets ${formatReset(w.resetsAt, now)}` : ''}`;
  return [...usage.windows.map(line), `As of ${clock(usage.fetchedAt)}`].join('\n');
}

/**
 * What `read` last gave, and when it came: the "now" its reset times are told
 * against. Read on mount, every PLAN_USAGE_POLL_MS, and again (`refresh`) when
 * a reply finishes (`busy` going false). `of` is whose usage it is: a new one
 * starts afresh.
 */
function useReading<T>(busy: boolean, of: string | null, read: (refresh: boolean) => Promise<T>): { value: T; at: number } | null {
  const [reading, setReading] = useState<{ value: T; at: number } | null>(null);
  // The previous one's reading must not sit under the new one's name, or outlive a failed read.
  if (useChanged([of])) setReading(null);
  const wasBusy = useRef(busy);
  // Whose is on screen, for a reading that lands after the chat has moved on.
  const ofRef = useRef(of);
  useLayoutEffect(() => {
    ofRef.current = of;
  });

  function load(refresh: boolean): Promise<void> {
    return read(refresh).then(
      (value) => {
        // A reading for one the chat has since left must not show.
        if (of === ofRef.current) setReading({ value, at: Date.now() });
      },
      (err: unknown) => {
        // Keep the last reading; the next poll tries again.
        console.error('[otherbench-web] failed to read the plan usage:', err);
      }
    );
  }

  useEffect(() => {
    void load(false);
    const timer = setInterval(() => void load(false), PLAN_USAGE_POLL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load is a fresh closure each render; a new account is what restarts the poll.
  }, [of]);

  useEffect(() => {
    if (wasBusy.current && !busy) void load(true);
    wasBusy.current = busy;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load is a fresh closure each render; a reply ending is what triggers the refresh.
  }, [busy]);

  return reading;
}

/** The compact line, or nothing for a plan with none of its windows. `account` leads the tooltip. */
function UsageFigures({ usage, at, plan, account }: { usage: PlanUsage; at: number; plan: string; account: string | null }): JSX.Element | null {
  const compact = usage.windows.filter((w) => shortWindowName(w.id) !== null);
  if (compact.length === 0) return null;
  const details = (account ? `${account}\n` : '') + usageDetails(usage, at);
  return (
    <span
      tabIndex={0}
      data-testid="plan-usage"
      title={details}
      aria-label={`${plan} plan usage. ${details.replace(/\n/g, '. ')}`}
      // Hidden in a narrow composer (its @container), so Send keeps its place on the line.
      className="whitespace-nowrap text-xs text-[var(--text-muted)] @max-md:hidden"
    >
      {compact.map((w, i) => (
        <span key={w.id}>
          {i > 0 && ' · '}
          {/* The window names give way in a narrow composer (its @container); the tooltip still lists every window. */}
          <span className="@max-lg:hidden">{shortWindowName(w.id)} </span>
          <span className={`font-medium ${usageColour(w.percent)}`}>{Math.round(w.percent)}%</span>
        </span>
      ))}
    </span>
  );
}

/**
 * How much of the Claude plan's 5-hour and weekly limits is used (Deck #825),
 * and of each model's own weekly limit (Fable's) when the plan has one,
 * beside Effort in a Claude Code chat. Shows nothing until there's a reading,
 * or when the login has no plan.
 */
export function PlanUsageMeter({ busy, account }: { busy: boolean; account: string | null }): JSX.Element | null {
  const reading = useReading(busy, account, (refresh) => api.claude.planUsage(refresh, account ?? undefined));
  const accountName = useClaudeAccounts((s) => {
    if (account) return s.accounts.find((a) => a.slug === account)?.name ?? account;
    // A Default chat runs on the default account (main unless another is set): named once there is another it could be confused with.
    return s.accounts.some((a) => !a.main) ? (s.accounts.find((a) => a.default)?.name ?? s.accounts.find((a) => a.main)?.name ?? MAIN_ACCOUNT.name) : null;
  });
  return reading?.value.usage ? <UsageFigures usage={reading.value.usage} at={reading.at} plan="Claude" account={accountName} /> : null;
}

/** The same for a Codex connection's ChatGPT plan. Codex mostly gives no figures there: then a link to the page that has them. */
export function CodexUsageMeter({ busy, connectionId }: { busy: boolean; connectionId: string }): JSX.Element | null {
  const reading = useReading(busy, connectionId, () => api.codex.usage(connectionId));
  if (!reading) return null;
  const { usage, seeAt } = reading.value;
  if (usage) return <UsageFigures usage={usage} at={reading.at} plan="ChatGPT" account={null} />;
  if (!seeAt) return null;
  return (
    <a
      href={seeAt}
      target="_blank"
      rel="noreferrer"
      title="Codex doesn't say how much of your ChatGPT plan is used. This opens the page on ChatGPT that does."
      className="whitespace-nowrap text-xs text-[var(--text-muted)] underline hover:text-[var(--text)] @max-md:hidden"
    >
      Plan usage
    </a>
  );
}
