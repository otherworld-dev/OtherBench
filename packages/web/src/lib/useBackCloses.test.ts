import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, StrictMode, type ReactNode } from 'react';
import { useBackCloses } from './useBackCloses.js';

const originalMatchMedia = window.matchMedia;
let narrow = true;
const watching = new Set<() => void>();
function phone(matches: boolean): void {
  narrow = matches;
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({
    get matches() {
      return narrow;
    },
    media,
    addEventListener: (_: string, onChange: () => void) => watching.add(onChange),
    removeEventListener: (_: string, onChange: () => void) => watching.delete(onChange),
  }));
}
/** The window changes width under what is already open, as a phone turned sideways and back does. */
async function turn(toPhone: boolean): Promise<void> {
  act(() => {
    narrow = toPhone;
    for (const onChange of [...watching]) onChange();
  });
  await settle();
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
  describe.each([
    { mode: 'as built', wrapper: ({ children }: { children: ReactNode }) => children },
    { mode: 'in Strict Mode', wrapper: StrictMode },
  ])('across a turn of the phone, $mode', ({ wrapper }) => {
    const closed: string[] = [];
    function Layer({ name, open, children }: { name: string; open: boolean; children?: ReactNode }): ReactNode {
      useBackCloses(open, () => closed.push(name));
      return children;
    }
    beforeEach(() => closed.splice(0));

    /** A form in a panel in Settings, each inside the one it opened from, as React runs the innermost's effects first. */
    const nested = (open: { settings?: boolean; panel?: boolean; form?: boolean }): ReactNode =>
      createElement(Layer, { name: 'settings', open: open.settings ?? false }, createElement(Layer, { name: 'panel', open: open.panel ?? false }, createElement(Layer, { name: 'form', open: open.form ?? false })));

    async function backCloses(name: string): Promise<void> {
      closed.splice(0);
      await back();
      expect(closed).toEqual([name]);
    }

    it('still closes the newest layer first', async () => {
      const view = render(nested({ settings: true }), { wrapper });
      view.rerender(nested({ settings: true, form: true }));
      await settle();
      await turn(false);
      expect(depth()).toBe(0);
      await turn(true);
      expect(depth()).toBe(2);
      await backCloses('form');
      view.rerender(nested({ settings: true }));
      await settle();
      await backCloses('settings');
      view.rerender(nested({}));
    });

    it('keeps the others in order when one closes while the screen is wide', async () => {
      const view = render(nested({ settings: true }), { wrapper });
      view.rerender(nested({ settings: true, panel: true }));
      view.rerender(nested({ settings: true, panel: true, form: true }));
      await settle();
      await turn(false);
      view.rerender(nested({ settings: true, form: true }));
      await turn(true);
      expect(depth()).toBe(2);
      await backCloses('form');
      view.rerender(nested({ settings: true }));
      await settle();
      await backCloses('settings');
      view.rerender(nested({}));
    });

    it('puts a layer opened while the screen is wide over those already open', async () => {
      const view = render(nested({ form: true }), { wrapper });
      view.rerender(nested({ panel: true, form: true }));
      await settle();
      await turn(false);
      view.rerender(nested({ panel: true }));
      view.rerender(nested({ panel: true, form: true }));
      view.rerender(nested({ settings: true, panel: true, form: true }));
      await turn(true);
      await backCloses('settings');
      view.rerender(nested({ panel: true, form: true }));
      await settle();
      await backCloses('form');
      view.rerender(nested({}));
    });
  });
});
