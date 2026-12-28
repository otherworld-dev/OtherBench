import type { JSX } from 'react';
import { useServerStatus } from '../desktop/serverStatus.js';

/** Over the top of every desktop window while the app's server is down (desktop/serverStatus.ts). */
export function ServerStatusBanner(): JSX.Element | null {
  const state = useServerStatus((s) => s.state);
  if (state === 'running') return null;
  return (
    <div
      role="alert"
      data-testid="server-status-banner"
      data-overlay-keep=""
      className="fixed left-1/2 top-2 z-50 max-w-[min(40rem,calc(100vw-1.5rem))] -translate-x-1/2 rounded border border-[var(--danger)] bg-[var(--bg-raised)] px-3 py-2 text-sm text-[var(--danger)] shadow-lg"
    >
      {state === 'restarting'
        ? "OtherBench's server stopped. Starting it again…"
        : "OtherBench's server keeps stopping, so it was left off. Quit OtherBench from the tray and open it again."}
    </div>
  );
}
