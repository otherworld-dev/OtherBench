import { useEffect, useRef, useState } from 'react';

/**
 * One read for the Git tab: fetched when `key` changes and each time `tick`
 * does (a refresh), keeping the last answer on screen while it is fetched
 * again and dropping it when the key changes. A null key fetches nothing.
 * Only the latest fetch for a key lands.
 */
export function useFetched<T>(key: string | null, fetcher: () => Promise<T>, tick: number): { data: T | null; error: unknown; loading: boolean } {
  const [state, setState] = useState<{ key: string | null; data: T | null; error: unknown; done: boolean }>({ key: null, data: null, error: null, done: false });
  const latest = useRef(fetcher);
  useEffect(() => {
    latest.current = fetcher;
  });
  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    latest.current().then(
      (data) => {
        if (!cancelled) setState({ key, data, error: null, done: true });
      },
      (error: unknown) => {
        if (!cancelled) setState((s) => ({ key, data: s.key === key ? s.data : null, error, done: true }));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [key, tick]);
  if (key === null || state.key !== key) return { data: null, error: null, loading: key !== null };
  return { data: state.data, error: state.error, loading: !state.done };
}
