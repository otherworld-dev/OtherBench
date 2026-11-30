import { describe, expect, it } from 'vitest';
import css from '../index.css?raw';
import { tabShellClass, tabTintStyle } from './tabStyles.js';

describe('tabStyles', () => {
  it('gives a tinted tab its colour as a CSS variable, and an untinted one nothing', () => {
    expect(tabTintStyle(3)).toEqual({ '--tab-tint': 'var(--tab-tint-3)' });
    expect(tabTintStyle(null)).toBeUndefined();
  });

  it('the open tab carries the accent top line; a closed one never does', () => {
    expect(tabShellClass(true, false)).toContain('border-t-[var(--accent)]');
    expect(tabShellClass(true, true)).toContain('border-t-[var(--accent)]');
    expect(tabShellClass(false, false)).not.toContain('--accent');
    expect(tabShellClass(false, true)).not.toContain('--accent');
    expect(tabShellClass(false, true)).toContain('border-t-[var(--tab-tint)]');
  });

  it('only a tinted tab takes the tint wash', () => {
    expect(tabShellClass(false, false)).not.toContain('--tab-tint');
    expect(tabShellClass(true, false)).not.toContain('--tab-tint');
    expect(tabShellClass(true, true)).toContain('--tab-tint');
  });
});

/**
 * Text on a tinted tab has to stay readable in both themes (4.5:1, the bar index.css holds its other colours to).
 * Worked out from the colours in index.css, mixed the way the classes in tabStyles.ts mix them: a closed tab is the
 * tint at `--tab-wash` over `--bg-raised`, and over `--bg-sunken` under the pointer.
 */
describe('tab wash contrast', () => {
  const darkAt = css.indexOf('@media (prefers-color-scheme: dark)');
  const themes = { light: css.slice(css.indexOf(':root {'), darkAt), dark: css.slice(darkAt, css.indexOf('html,', darkAt)) };

  const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  const mix = (a: [number, number, number], pct: number, b: [number, number, number]): [number, number, number] =>
    a.map((v, i) => (v * pct + b[i]! * (100 - pct)) / 100) as [number, number, number];
  const lum = (c: [number, number, number]): number => {
    const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const contrast = (a: [number, number, number], b: [number, number, number]): number => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
    return (hi + 0.05) / (lo + 0.05);
  };

  for (const [name, block] of Object.entries(themes)) {
    const colour = (v: string): [number, number, number] => rgb(new RegExp(`--${v}: (#[0-9a-f]{6});`).exec(block)![1]!);
    const wash = Number(/--tab-wash: (\d+)%;/.exec(block)?.[1] ?? 14);

    it(`${name}: a closed tinted tab's title is readable, at rest and under the pointer`, () => {
      for (let n = 1; n <= 6; n++) {
        const tint = colour(`tab-tint-${n}`);
        expect(contrast(colour('text-muted'), mix(tint, wash, colour('bg-raised'))), `tint ${n} at rest`).toBeGreaterThanOrEqual(4.5);
        expect(contrast(colour('text-muted'), mix(tint, wash, colour('bg-sunken'))), `tint ${n} under the pointer`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  // A tinted pane (panes/PaneGrid.tsx) mixes the tint into all three backgrounds at `--pane-wash` (`.pane-tinted`).
  for (const [name, block] of Object.entries(themes)) {
    const colour = (v: string): [number, number, number] => rgb(new RegExp(`--${v}: (#[0-9a-f]{6});`).exec(block)![1]!);
    const wash = Number(/--pane-wash: (\d+)%;/.exec(block)?.[1]);

    it(`${name}: text in a tinted pane is readable on every background`, () => {
      expect(wash).toBeGreaterThan(0);
      for (let n = 1; n <= 6; n++) {
        const tint = colour(`tab-tint-${n}`);
        for (const bg of ['bg', 'bg-raised', 'bg-sunken']) {
          expect(contrast(colour('text-muted'), mix(tint, wash, colour(bg))), `muted text, tint ${n} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
        for (const bg of ['bg', 'bg-raised']) {
          expect(contrast(colour('accent'), mix(tint, wash, colour(bg))), `accent, tint ${n} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }

  it('a tinted pane mixes its tint into the three backgrounds', () => {
    const rule = /\.pane-tinted \{([^}]*)\}/.exec(css)?.[1] ?? '';
    for (const bg of ['bg', 'bg-raised', 'bg-sunken']) {
      expect(rule).toContain(`--${bg}: color-mix(in srgb, var(--tab-tint) var(--pane-wash), var(--root-${bg}));`);
    }
    expect(css).toContain('--root-bg: var(--bg);');
  });

  it('a closed tinted tab is washed at --tab-wash, and darkens to the sunken colour under the pointer', () => {
    expect(tabShellClass(false, true)).toContain('bg-[color-mix(in_srgb,var(--tab-tint)_var(--tab-wash),var(--bg-raised))]');
    expect(tabShellClass(false, true)).toContain('hover:bg-[color-mix(in_srgb,var(--tab-tint)_var(--tab-wash),var(--bg-sunken))]');
    expect(tabShellClass(true, true)).toContain('bg-[color-mix(in_srgb,var(--tab-tint)_var(--tab-wash),var(--bg))]');
  });
});
