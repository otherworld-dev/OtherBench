import { useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react';
import { useChanged } from '../lib/useChanged.js';
import { Menu } from '../components/Menu.js';
import { tabShellClass } from '../components/tabStyles.js';
import type { CodePanelTab } from '../state/store.js';
import { visibleTabs } from './visibleTabs.js';

/** Width kept for the "»" button, and the gap between tabs, when working out how many tabs fit. */
const OVERFLOW_BUTTON_PX = 32;
const TAB_GAP_PX = 2;

export interface PanelTabDef {
  id: CodePanelTab;
  label: string;
}

/**
 * One half of the Code panel's tab strip (CodePanel): the tabs that fit, the rest under "»", arrow keys between
 * them, and `children` (the app name, the buttons) at the end of the row. `idBase` names the tabs for the half's
 * tabpanel, `panelId`; `testIdPrefix` gives each tab `${testIdPrefix}-${id}`.
 */
export function PanelTabStrip({
  tabs,
  selected,
  onPick,
  label,
  idBase,
  panelId,
  testIdPrefix,
  children,
}: {
  tabs: PanelTabDef[];
  selected: CodePanelTab;
  onPick: (tab: CodePanelTab) => void;
  label: string;
  idBase: string;
  panelId: string;
  testIdPrefix: string;
  children?: ReactNode;
}): JSX.Element {
  const tabRefs = useRef(new Map<CodePanelTab, HTMLButtonElement>());
  const stripRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [fits, setFits] = useState(Number.POSITIVE_INFINITY);
  const [morePos, setMorePos] = useState<{ x: number; y: number } | null>(null);
  const tabKey = tabs.map((t) => t.id).join();

  // How many tabs fit: the strip's width against the tabs' natural widths (an
  // invisible row measures them). Without ResizeObserver (jsdom) all fit.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip || typeof ResizeObserver === 'undefined') return;
    const measure = (): void => {
      const widths = Array.from(measureRef.current?.children ?? [], (el) => (el as HTMLElement).offsetWidth);
      if (widths.length === 0 || widths.every((w) => w === 0)) return;
      const total = widths.reduce((a, w) => a + w + TAB_GAP_PX, -TAB_GAP_PX);
      if (total <= strip.clientWidth) return setFits(widths.length);
      let room = strip.clientWidth - OVERFLOW_BUTTON_PX;
      let n = 0;
      for (const w of widths) {
        if (room < w) break;
        room -= w + TAB_GAP_PX;
        n++;
      }
      setFits(Math.max(1, n));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [tabKey]);

  // The menu is anchored to the button; close it if the strip changes under it.
  if (useChanged([fits])) setMorePos(null);

  const { shown, overflow } = visibleTabs(tabs, selected, fits);

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const next = e.key === 'ArrowRight' ? shown[(index + 1) % shown.length] : e.key === 'ArrowLeft' ? shown[(index + shown.length - 1) % shown.length] : e.key === 'Home' ? shown[0] : e.key === 'End' ? shown.at(-1) : undefined;
    if (!next) return;
    e.preventDefault();
    onPick(next.id);
    tabRefs.current.get(next.id)?.focus();
  }

  return (
    <div className="flex items-center gap-2 border-b border-[var(--border)] px-2 pt-1.5">
      {/* overflow-hidden: the invisible measuring row below is as wide as every tab, and must never make the strip scroll. */}
      <div ref={stripRef} className="relative flex min-w-0 flex-1 items-end gap-0.5 overflow-hidden">
        <div ref={measureRef} aria-hidden="true" className="pointer-events-none invisible absolute left-0 top-0 flex gap-0.5 whitespace-nowrap">
          {tabs.map((t) => (
            <span key={t.id} className="border px-2 py-1 text-xs">
              {t.label}
            </span>
          ))}
        </div>
        <div role="tablist" aria-label={label} className="flex min-w-0 items-end gap-0.5">
          {shown.map((t, i) => (
            <button
              key={t.id}
              ref={(el) => {
                if (el) tabRefs.current.set(t.id, el);
                else tabRefs.current.delete(t.id);
              }}
              type="button"
              role="tab"
              id={`${idBase}-tab-${t.id}`}
              data-testid={`${testIdPrefix}-${t.id}`}
              aria-selected={selected === t.id}
              aria-controls={panelId}
              tabIndex={selected === t.id ? 0 : -1}
              onClick={() => onPick(t.id)}
              onKeyDown={(e) => onKeyDown(e, i)}
              className={`${tabShellClass(selected === t.id, false)} px-2 py-1 text-xs ${selected === t.id ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {overflow.length > 0 && (
          <button
            ref={moreRef}
            type="button"
            aria-label="More tabs"
            aria-haspopup="menu"
            aria-expanded={morePos !== null}
            onClick={() => {
              const rect = moreRef.current?.getBoundingClientRect();
              setMorePos(rect ? { x: rect.left, y: rect.bottom } : { x: 0, y: 0 });
            }}
            className="shrink-0 rounded px-2 py-1 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-sunken)]"
          >
            »
          </button>
        )}
      </div>
      {children}
      {morePos && overflow.length > 0 && (
        <Menu
          label="More tabs"
          position={morePos}
          items={overflow.map((t) => ({ id: t.id, label: t.label, onSelect: () => onPick(t.id) }))}
          onClose={(reason) => {
            setMorePos(null);
            if (reason === 'dismiss') moreRef.current?.focus();
          }}
        />
      )}
    </div>
  );
}
