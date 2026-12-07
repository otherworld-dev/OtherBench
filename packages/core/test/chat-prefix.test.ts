import { describe, expect, it } from 'vitest';
import { byLongestPrefix, normaliseChatPrefix, partsUnderPrefix } from '../src/domain/chat-prefix.js';

describe('a location chat prefix', () => {
  it('is stored from the root with / between parts', () => {
    expect(normaliseChatPrefix(' / ')).toBe('/');
    expect(normaliseChatPrefix('/Admin/')).toBe('/Admin');
    expect(normaliseChatPrefix('\\Admin\\Marketing')).toBe('/Admin/Marketing');
    expect(normaliseChatPrefix('/Admin//Marketing')).toBe('/Admin/Marketing');
  });

  it('refuses anything that is not a plain path from the root', () => {
    for (const bad of ['', 'Admin', 'C:\\Nextcloud', '//server/share', '/Admin/../x', '/./Admin', '/a:b', '/a?', '/' + 'x'.repeat(200)]) {
      expect(() => normaliseChatPrefix(bad), bad).toThrow();
    }
  });
});

describe('a clicked path under a chat prefix', () => {
  it('gives the parts after the prefix, a whole part at a time and ignoring case', () => {
    expect(partsUnderPrefix('/Admin/Marketing/OtherSync/2026-12-01_release-summary_v0.4.1_DRAFT.md', '/')).toEqual([
      'Admin',
      'Marketing',
      'OtherSync',
      '2026-12-01_release-summary_v0.4.1_DRAFT.md',
    ]);
    expect(partsUnderPrefix('/admin/x.md', '/Admin')).toEqual(['x.md']);
    expect(partsUnderPrefix('\\Admin\\x.md', '/Admin')).toEqual(['x.md']);
    expect(partsUnderPrefix('/Administration/x.md', '/Admin')).toBeNull();
    expect(partsUnderPrefix('/Admin', '/Admin')).toBeNull();
    expect(partsUnderPrefix('/', '/')).toBeNull();
  });

  it("never gives a part that could leave the location's folder", () => {
    for (const bad of [
      '/Admin/../../Windows/win.ini',
      '/../secret.txt',
      '/Admin/./x.md',
      '/C:/Windows/win.ini',
      '/x.txt:evil.exe',
      '/??/UNC/host/share/x',
      '//host/share/x.md',
      '\\\\host\\share\\x.md',
      'C:\\Windows\\win.ini',
      'Admin/x.md',
      '/a\0b',
    ]) {
      expect(partsUnderPrefix(bad, '/'), bad).toBeNull();
    }
  });

  it('tries the longest prefix first and skips locations without one', () => {
    const order = byLongestPrefix([
      { id: 'root', chatPrefix: '/' },
      { id: 'none' },
      { id: 'admin', chatPrefix: '/Admin/Marketing' },
      { id: 'one', chatPrefix: '/Admin' },
    ]).map((l) => l.id);
    expect(order).toEqual(['admin', 'one', 'root']);
  });
});
