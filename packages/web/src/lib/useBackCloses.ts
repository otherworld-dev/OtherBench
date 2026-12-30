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
  /** Which opening this is, counted over all of them: the higher, the nearer the top. */
  opened: number;
  close: () => void;
}

/** The layers there are on a phone, bottom first. */
const layers: Layer[] = [];
let openings = 0;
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
  // Numbered as it opens, whatever the width. A change of width makes every open layer active at once, and React runs
  // a child's effect before its parent's, so the order they become active in says nothing about which is on top.
  const opened = useRef(0);
  useEffect(() => {
    if (open) opened.current = ++openings;
  }, [open]);
  useEffect(() => {
    if (!active) return;
    const layer: Layer = { opened: opened.current, close: () => latest.current() };
    const above = layers.findIndex((other) => other.opened > layer.opened);
    layers.splice(above === -1 ? layers.length : above, 0, layer);
    // The same function each time, so it is only ever added once; it stays, as entries can outlive their layers.
    window.addEventListener('popstate', onPopState);
    schedule();
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      schedule();
    };
  }, [active]);
}
