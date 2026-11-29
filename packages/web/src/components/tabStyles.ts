import type { CSSProperties } from 'react';

/**
 * The look of a tab, shared by the chat tab strip (panes/TabBar.tsx) and the
 * Code panel's strip (code/CodePanel.tsx), so the two stay alike (spec
 * 2026-11-29-tab-tints-design). Every tab has its own background and border,
 * so its edges show; the open one sits on the page background under a line of
 * the accent. A tinted tab is washed in `--tab-tint` (set by `tabTintStyle`)
 * and, while closed, carries that colour along its top.
 *
 * Each class is written out whole: Tailwind only makes the ones it can read.
 */
const SHAPE = 'rounded-t border border-b-0 border-t-2 border-[var(--border)]';

const LOOKS = {
  closed: 'bg-[color-mix(in_srgb,var(--bg-sunken)_60%,var(--bg-raised))] hover:bg-[var(--bg-sunken)]',
  closedTinted:
    'border-t-[var(--tab-tint)] bg-[color-mix(in_srgb,var(--tab-tint)_14%,var(--bg-raised))] hover:bg-[color-mix(in_srgb,var(--tab-tint)_22%,var(--bg-raised))]',
  open: 'border-t-[var(--accent)] bg-[var(--bg)]',
  openTinted: 'border-t-[var(--accent)] bg-[color-mix(in_srgb,var(--tab-tint)_14%,var(--bg))]',
} as const;

/** The border and background classes of a tab. A tinted tab also needs `tabTintStyle` on the same element. */
export function tabShellClass(active: boolean, tinted: boolean): string {
  const look = active ? (tinted ? LOOKS.openTinted : LOOKS.open) : tinted ? LOOKS.closedTinted : LOOKS.closed;
  return `${SHAPE} ${look}`;
}

/** Sets `--tab-tint` to one of the six tab tints in index.css; nothing for a tab with no tint. */
export function tabTintStyle(tint: number | null): CSSProperties | undefined {
  return tint === null ? undefined : ({ '--tab-tint': `var(--tab-tint-${tint})` } as CSSProperties);
}
