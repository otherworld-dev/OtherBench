import { create } from 'zustand';
import { toast } from '../lib/toasts.js';
import { retryStreamsNow } from '../state/sse.js';
import { configureTransport } from '../state/transport.js';
import { desktopBootstrap, isQuickView, onServerStatus, type ServerState } from './bridge.js';

/** Whether the desktop app's server is up, as the shell last said. */
export const useServerStatus = create<{ state: ServerState }>(() => ({ state: 'running' }));

/**
 * Follows the desktop shell's server (desktop/src-tauri/src/supervise.rs): when it died and was started again, asks
 * the shell where it is now (normally the same place) and reconnects this window's streams at once. Each stream's
 * `hello` then re-reads what it shows, as after any drop. Called once per window, before anything is drawn.
 */
export function watchServer(): void {
  const back = async (): Promise<void> => {
    const server = await desktopBootstrap();
    if (server) configureTransport(server);
    useServerStatus.setState({ state: 'running' });
    retryStreamsNow();
    if (!isQuickView()) toast({ text: "OtherBench's server stopped and was started again. Any reply it was writing was cut off.", tone: 'error' });
  };
  onServerStatus((state) => {
    if (state !== 'running') useServerStatus.setState({ state });
    // It can die again before it answers; the shell says so, and the notice stays up.
    else back().catch((err: unknown) => console.error('[otherbench-web] failed to find the restarted server:', err));
  }).catch((err: unknown) => console.error("[otherbench-web] failed to follow the server's state:", err));
}
