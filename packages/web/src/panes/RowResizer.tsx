import { useRef, type JSX, type KeyboardEvent, type PointerEvent } from 'react';

/**
 * A horizontal drag bar between two stacked areas (spec 2026-12-08-terminal-placement-design): the Code panel's two
 * halves, and the top edge of the terminal strip under the chat. Drag it, or focus it and use Up/Down; double-click
 * resets. The caller does the arithmetic: `onDragStart` notes where it started, `onDrag` gets how far the pointer has
 * moved down since, in pixels. It sits in the layout's flow, a thin bar that lights up on hover or focus.
 */
export function RowResizer({
  label,
  valueNow,
  min,
  max,
  onDragStart,
  onDrag,
  onStep,
  onReset,
}: {
  label: string;
  valueNow: number;
  min: number;
  max: number;
  onDragStart: () => void;
  onDrag: (dyPx: number) => void;
  /** An arrow key: -1 for Up, 1 for Down. */
  onStep: (dir: -1 | 1) => void;
  onReset: () => void;
}): JSX.Element {
  const startY = useRef<number | null>(null);

  function onPointerDown(e: PointerEvent<HTMLDivElement>): void {
    if (e.button !== 0) return;
    startY.current = e.clientY;
    onDragStart();
    // Optional: older engines (and jsdom) have no pointer capture; dragging then just follows the pointer over the bar.
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>): void {
    if (startY.current === null) return;
    onDrag(e.clientY - startY.current);
  }

  function onPointerUp(e: PointerEvent<HTMLDivElement>): void {
    if (startY.current === null) return;
    startY.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    onStep(e.key === 'ArrowUp' ? -1 : 1);
  }

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.round(valueNow * 100) / 100}
      title="Drag to resize; double-click to reset"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      className="h-1 shrink-0 cursor-row-resize touch-none bg-[var(--border)] outline-none hover:bg-[var(--accent)] focus-visible:bg-[var(--accent)]"
    />
  );
}
