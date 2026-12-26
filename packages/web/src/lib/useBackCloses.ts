import { useEffect, useRef } from 'react';
import { PHONE_BREAKPOINT, useMediaQuery } from './useMediaQuery.js';

/**
 * On a phone, Back (Android's button or gesture, in the app too) closes what is open over the chat rather than
 * leaving the page. Each open thing is a layer, and the history holds one extra entry per layer: Back takes the top
 * entry away, which closes the top layer; a layer closed some other way has its entry taken away for it.
 *
 * One listener for them all, as each closing by itself would close every layer on the first Back.
 */
interface Layer {
  close: () => void;
}

const layers: Layer[] = [];
/** Entries of ours below the current place in the history. A reload keeps the history, so it starts from the page's own. */
let entries: number | null = null;
/** A history.go() of ours hasn't landed yet: its popstate is not the user's Back. */
let going = false;
let scheduled = false;

function depthNow(): number {
  const depth = (window.history.state as { otherbenchLayers?: unknown } | null)?.otherbenchLayers;
  return typeof depth === 'number' ? depth : 0;
}

/** Matches the entries to the open layers. Deferred, so one layer closing as another opens (a change of chat) moves nothing. */
function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    if (going) return;
    entries ??= depthNow();
    while (entries < layers.length) {
      entries += 1;
      window.history.pushState({ otherbenchLayers: entries }, '');
    }
    if (entries > layers.length) {
      going = true;
      window.history.go(layers.length - entries);
    }
  }, 0);
}

function onPopState(): void {
  entries = depthNow();
  if (going) going = false;
  else for (const layer of layers.slice(entries).reverse()) layer.close();
  // Also puts an entry back for a layer that chose to stay open.
  schedule();
}

/** While `open`, on a phone, Back calls `close`. */
export function useBackCloses(open: boolean, close: () => void): void {
  const active = useMediaQuery(PHONE_BREAKPOINT) && open;
  const latest = useRef(close);
  useEffect(() => {
    latest.current = close;
  });
  useEffect(() => {
    if (!active) return;
    const layer: Layer = { close: () => latest.current() };
    layers.push(layer);
    // The same function each time, so it is only ever added once; it stays, as entries can outlive their layers.
    window.addEventListener('popstate', onPopState);
    schedule();
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      schedule();
    };
  }, [active]);
}
