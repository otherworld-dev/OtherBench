import { describe, expect, it } from 'vitest';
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
