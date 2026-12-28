import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let tell: (state: 'restarting' | 'running' | 'stopped') => void = () => {};
vi.mock('./bridge.js', () => ({
  isQuickView: () => false,
  desktopBootstrap: vi.fn(async () => ({ baseUrl: 'http://127.0.0.1:2222', token: 't' })),
  onServerStatus: vi.fn(async (cb: typeof tell) => {
    tell = cb;
    return () => {};
  }),
}));

import { ServerStatusBanner } from '../components/ServerStatusBanner.js';
import { useToasts } from '../lib/toasts.js';
import { SseClient, type SseHandlers } from '../state/sse.js';
import { apiUrl, configureTransport } from '../state/transport.js';
import { desktopBootstrap } from './bridge.js';
import { useServerStatus, watchServer } from './serverStatus.js';

beforeEach(() => {
  configureTransport({ baseUrl: 'http://127.0.0.1:1111', token: 't' });
  useServerStatus.setState({ state: 'running' });
  useToasts.setState({ toasts: [] });
  watchServer();
  render(<ServerStatusBanner />);
});
afterEach(() => {
  cleanup();
  configureTransport({ baseUrl: '', token: null });
});

describe('watchServer', () => {
  it('says the server is being restarted, then reconnects the streams to where it is now', async () => {
    const urls: string[] = [];
    let handlers!: SseHandlers;
    const client = new SseClient({
      url: () => apiUrl('/events'),
      onHello: vi.fn(),
      onEvent: vi.fn(),
      backoffScheduleMs: [60_000],
      connect: (url, h) => {
        urls.push(url);
        handlers = h;
        return { close: () => {} };
      },
    });
    client.connect();
    expect(screen.queryByRole('alert')).toBeNull();

    handlers.onError();
    act(() => tell('restarting'));
    expect(screen.getByRole('alert')).toHaveTextContent('Starting it again');

    await act(async () => tell('running'));
    expect(screen.queryByRole('alert')).toBeNull();
    // Without waiting out the minute.
    expect(urls).toEqual(['http://127.0.0.1:1111/api/events', 'http://127.0.0.1:2222/api/events']);
    expect(useToasts.getState().toasts.map((t) => t.text)).toEqual([expect.stringContaining('was started again')]);
    client.close();
  });

  it('says what to do when the server keeps stopping', () => {
    act(() => tell('stopped'));
    expect(screen.getByRole('alert')).toHaveTextContent('Quit OtherBench from the tray and open it again.');
  });

  it('keeps the notice up when the server died again before it could be found', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(desktopBootstrap).mockRejectedValueOnce('it died');
    act(() => tell('restarting'));
    await act(async () => tell('running'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});
