import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatFilters } from './ChatFilters.js';

afterEach(cleanup);

const base = { statusOnly: false, setStatusOnly: vi.fn(), machines: null, machineFilter: null, setMachine: vi.fn() };

describe('ChatFilters', () => {
  it('shows an Incognito button that starts a blank chat, only when given one', async () => {
    const onStart = vi.fn();
    render(<ChatFilters {...base} incognito={{ onStart, disabled: false }} />);
    const button = screen.getByRole('button', { name: 'New incognito chat' });
    expect(button).toHaveTextContent('Incognito');
    await userEvent.setup().click(button);
    expect(onStart).toHaveBeenCalledTimes(1);
    cleanup();

    render(<ChatFilters {...base} />);
    expect(screen.queryByRole('button', { name: 'New incognito chat' })).toBeNull();
  });

  it('does nothing while disabled, and stays focusable', async () => {
    const onStart = vi.fn();
    render(<ChatFilters {...base} incognito={{ onStart, disabled: true }} />);
    const button = screen.getByRole('button', { name: 'New incognito chat' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(button);
    expect(onStart).not.toHaveBeenCalled();
  });
});
