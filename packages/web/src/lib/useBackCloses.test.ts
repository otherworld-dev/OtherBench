import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBackCloses } from './useBackCloses.js';

const originalMatchMedia = window.matchMedia;
function phone(matches: boolean): void {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches, media, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
}
/** Lets the deferred history changes, and jsdom's own deferred popstate, land. */
const settle = (): Promise<void> => act(() => new Promise<void>((r) => setTimeout(r, 40)));
const depth = (): number => (window.history.state as { otherbenchLayers?: number } | null)?.otherbenchLayers ?? 0;
async function back(): Promise<void> {
  window.history.back();
  await settle();
}

beforeEach(() => phone(true));
afterEach(async () => {
  cleanup();
  await settle();
  expect(depth()).toBe(0);
  window.matchMedia = originalMatchMedia;
});

describe('useBackCloses', () => {
  it('closes only the top layer on each Back', async () => {
    const closed: string[] = [];
    const under = renderHook(({ open }) => useBackCloses(open, () => closed.push('under')), { initialProps: { open: true } });
    const over = renderHook(({ open }) => useBackCloses(open, () => closed.push('over')), { initialProps: { open: true } });
    await settle();
    expect(depth()).toBe(2);
    window.history.back();
    await vi.waitFor(() => expect(closed).toEqual(['over']));
    over.rerender({ open: false });
    await settle();
    expect(depth()).toBe(1);
    window.history.back();
    await vi.waitFor(() => expect(closed).toEqual(['over', 'under']));
    under.rerender({ open: false });
  });

  it('takes its entry away when closed some other way, without closing the layer under it', async () => {
    const underClose = vi.fn();
    renderHook(() => useBackCloses(true, underClose));
    const over = renderHook(({ open }) => useBackCloses(open, vi.fn()), { initialProps: { open: true } });
    await settle();
    over.rerender({ open: false });
    await settle();
    expect(depth()).toBe(1);
    expect(underClose).not.toHaveBeenCalled();
  });

  it('keeps listening for a layer that chose to stay open', async () => {
    const close = vi.fn();
    renderHook(() => useBackCloses(true, close));
    await settle();
    await back();
    expect(depth()).toBe(1);
    await back();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it('leaves the history alone off a phone', async () => {
    phone(false);
    const length = window.history.length;
    renderHook(() => useBackCloses(true, vi.fn()));
    await settle();
    expect(window.history.length).toBe(length);
  });
});
