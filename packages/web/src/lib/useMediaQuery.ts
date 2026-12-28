import { useSyncExternalStore } from 'react';

/** Below this width the inspector can no longer sit as a third docked column -- it collapses (task 19 brief). */
export const NARROW_BREAKPOINT = '(max-width: 1099.98px)';

/** Below this width (a phone held upright, ~390px) the sidebar is a drawer over the chat, opened from a bar at the top. */
export const PHONE_BREAKPOINT = '(max-width: 639.98px)';

/** Whether `query` matches right now, for code outside a component. An engine without matchMedia never matches. */
export function matchesNow(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

/** Whether the window is in the phone layout right now, for code outside a component. */
export function onPhone(): boolean {
  return matchesNow(PHONE_BREAKPOINT);
}

/**
 * Reactive `window.matchMedia` subscription. Used to drive the "inspector
 * collapses below ~1100px" layout rule (App.tsx, and each pane's header)
 * directly off the viewport rather than a resize-event polling loop. An
 * engine without matchMedia (jsdom, very old webviews) never matches.
 */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      if (typeof window.matchMedia !== 'function') return () => {};
      const mql = window.matchMedia(query);
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    },
    () => matchesNow(query),
    () => false
  );
}
