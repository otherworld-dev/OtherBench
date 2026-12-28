import { useCallback, useEffect, useRef, type RefCallback } from 'react';

/** How far a finger goes before it counts as moving sideways, or up and down. */
const DECIDE_PX = 8;

export interface SwipeOptions {
  /** The finger lifted past `threshold`. */
  onSwipe: (direction: 'left' | 'right') => void;
  /** Follows the finger: its distance in px, 0 when it lets go or gives up. */
  onMove?: (dx: number) => void;
  threshold: number;
}

/**
 * Sideways swipes with one finger, on the element the returned ref is put on. A touch that starts off going up or
 * down is a scroll and is left alone. Give the element `touch-action: pan-y`, so the browser leaves sideways moves
 * to this.
 *
 * The listeners are the element's own rather than React's, which can't cancel a touchmove: uncancelled, Chrome takes
 * a quick swipe for a fling, and swallows the next tap anywhere on the page to stop it.
 */
export function useSwipe(options: SwipeOptions): RefCallback<HTMLElement> {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });
  return useCallback((el: HTMLElement | null) => {
    if (!el) return;
    let from: { x: number; y: number } | null = null;
    let sideways = false;
    const letGo = (): void => {
      from = null;
      if (sideways) latest.current.onMove?.(0);
      sideways = false;
    };
    const onStart = (e: TouchEvent): void => {
      letGo();
      const t = e.touches[0];
      if (e.touches.length === 1 && t) from = { x: t.clientX, y: t.clientY };
    };
    const onTouchMove = (e: TouchEvent): void => {
      const t = e.touches[0];
      if (!from || !t) return;
      const dx = t.clientX - from.x;
      const dy = t.clientY - from.y;
      if (!sideways) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < DECIDE_PX) return;
        if (Math.abs(dx) <= Math.abs(dy)) {
          from = null;
          return;
        }
        sideways = true;
      }
      if (e.cancelable) e.preventDefault();
      latest.current.onMove?.(dx);
    };
    const onEnd = (e: TouchEvent): void => {
      const t = e.changedTouches[0];
      const dx = from && sideways && t ? t.clientX - from.x : 0;
      letGo();
      if (Math.abs(dx) >= latest.current.threshold) latest.current.onSwipe(dx < 0 ? 'left' : 'right');
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onEnd);
    el.addEventListener('touchcancel', letGo);
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', letGo);
    };
  }, []);
}
