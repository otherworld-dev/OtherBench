import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ReadOnlyChip } from './ReadOnlyChip.js';

afterEach(cleanup);

it('marks a guided chat as read-only, open, ended or made on another machine, and no other chat', () => {
  for (const g of [{ endedReason: null, here: true }, { endedReason: 'over', here: true }, { endedReason: null, here: false }]) {
    render(<ReadOnlyChip chat={{ guided: { addonId: 'helper', addonName: 'Helper', ...g } }} />);
    expect(screen.getByTestId('read-only-chip')).toHaveTextContent('Read-only');
    cleanup();
  }
  for (const chat of [{}, { guided: null }, null, undefined]) {
    const { container } = render(<ReadOnlyChip chat={chat} />);
    expect(container.innerHTML).toBe('');
  }
});
