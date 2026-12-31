import type { PlanUsage, PlanWindow } from '@otherbench/core/types/usage.js';
import type { RateLimitSnapshot } from './protocol/v2/RateLimitSnapshot.js';
import type { RateLimitWindow } from './protocol/v2/RateLimitWindow.js';

const HOUR = 60;
const DAY = 24 * HOUR;

/** The windows the meter knows, by how long each is in minutes: Codex says which is which by nothing else. */
const WINDOWS: readonly { id: string; label: string; from: number; to: number }[] = [
  { id: 'five_hour', label: '5-hour', from: 4 * HOUR, to: 6 * HOUR },
  { id: 'seven_day', label: 'Weekly', from: 6 * DAY, to: 8 * DAY },
];

function planWindow(raw: RateLimitWindow | null): PlanWindow | null {
  const minutes = raw?.windowDurationMins;
  if (!raw || typeof minutes !== 'number' || !Number.isFinite(raw.usedPercent)) return null;
  const known = WINDOWS.find(({ from, to }) => minutes >= from && minutes <= to);
  if (!known) return null;
  // Codex gives seconds.
  return { id: known.id, label: known.label, percent: Math.min(100, Math.max(0, raw.usedPercent)), resetsAt: typeof raw.resetsAt === 'number' ? raw.resetsAt * 1000 : null };
}

/** What is known of the plan after one of Codex's updates, which leave out what they have nothing new on. On a ChatGPT-plan sign-in all of it is null. */
export function mergeRateLimits(before: PlanUsage | null, { limitId, primary, secondary }: RateLimitSnapshot, now: number): PlanUsage | null {
  // Some models have a limit of their own besides the plan's.
  if (limitId !== null && limitId !== 'codex') return before;
  const read = [primary, secondary].map(planWindow).filter((window) => window !== null);
  if (read.length === 0) return before;
  const windows = WINDOWS.flatMap(({ id }) => read.find((window) => window.id === id) ?? before?.windows.find((window) => window.id === id) ?? []);
  return { windows, fetchedAt: now };
}

/** Without the windows that have reset since: what is used of the new ones isn't known before the next reply. */
export function stillOpen(usage: PlanUsage, now: number): PlanUsage | null {
  const windows = usage.windows.filter(({ resetsAt }) => resetsAt === null || resetsAt > now);
  return windows.length > 0 ? { ...usage, windows } : null;
}
