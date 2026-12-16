import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Chat } from '@otherbench/core/ports/store.js';
import { IncognitoBanner } from './IncognitoBanner.js';

const chat = (locked: string | null): Chat => ({ id: 'c1', title: 'Question', locked }) as unknown as Chat;

afterEach(cleanup);

describe('IncognitoBanner', () => {
  it('says an incognito chat has no memory going in or out', () => {
    render(<IncognitoBanner chat={chat('incognito')} />);
    expect(screen.getByRole('note').textContent).toMatch(/^Incognito: no memory goes in or comes out\. This chat starts blank, with none of your memory, projects or notes/);
  });

  it('shows nothing on any other chat', () => {
    for (const locked of [null, 'job', 'guided:helper']) {
      const { container } = render(<IncognitoBanner chat={chat(locked)} />);
      expect(container.innerHTML, String(locked)).toBe('');
      cleanup();
    }
  });
});
