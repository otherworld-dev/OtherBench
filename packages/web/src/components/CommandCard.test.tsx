import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../state/api.js';
import { CommandCard, type CommandCardProps } from './CommandCard.js';

const ask: CommandCardProps['ask'] = { kind: 'command', toolName: 'propose_command', name: 'release', description: 'Make a release', argumentHint: '', instructions: 'Release $ARGUMENTS.\n<b>Bold</b>', replaces: null, claudeToo: false, id: 'p1', chatId: 'c1', messageId: 'm1' };
const show = (over: Partial<CommandCardProps['ask']> = {}, onAnswer = vi.fn(async () => {})) => {
  render(<CommandCard ask={{ ...ask, ...over }} profileName="Sonnet" onAnswer={onAnswer} />);
  return onAnswer;
};

describe('CommandCard', () => {
  afterEach(cleanup);

  it('shows the whole text as it is, and saves it on a click', async () => {
    const long = Array.from({ length: 900 }, (_, i) => `Line ${i}`).join('\n');
    const onAnswer = show({ instructions: long });
    expect(screen.getByRole('group', { name: "Sonnet's proposed command" })).toHaveTextContent('/release');
    expect(screen.getByText('Make a release')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'The text of /release' }).textContent).toBe(long);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save' }));
    expect(onAnswer).toHaveBeenCalledWith('p1', { approve: true });
  });

  it('is put away with Not now', async () => {
    const onAnswer = show();
    expect(screen.getByRole('region').textContent).toContain('<b>Bold</b>');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Not now' }));
    expect(onAnswer).toHaveBeenCalledWith('p1', { declined: true });
  });

  it('spells out hidden characters', () => {
    show({ instructions: 'Safe\u202etxt\u200b' });
    expect(screen.getByRole('region').textContent).toBe('Safe<U+202E>txt<U+200B>');
    expect(screen.getByRole('group')).toHaveTextContent('hidden characters');
  });

  it('says what it would replace, every changed line of it', () => {
    show({ replaces: { dropsLines: false, description: 'Mine', argumentHint: '[v]', instructions: Array.from({ length: 900 }, (_, i) => `Old ${i}`).join('\n') } });
    expect(screen.getByTestId('ask-card-p1')).toHaveTextContent('replaces the /release you have');
    const diff = within(screen.getByTestId('edit-diff'));
    expect(diff.getByText('Old 0')).toBeInTheDocument();
    expect(diff.getByText('Old 899')).toBeInTheDocument();
    expect(diff.getByText('Description: Mine')).toBeInTheDocument();
    // A long line is read whole, without scrolling sideways.
    expect(diff.getByText('Old 0').parentElement).toHaveClass('whitespace-pre-wrap');
  });

  it('says when the old file has header lines that would go', () => {
    const replaces = { description: 'Mine', argumentHint: '', instructions: 'Mine.' };
    show({ replaces: { ...replaces, dropsLines: true } });
    expect(screen.getByText("The old file's header has other lines too. The new one won't have them.")).toBeInTheDocument();
    cleanup();
    show({ replaces: { ...replaces, dropsLines: false } });
    expect(screen.queryByText(/other lines/)).toBeNull();
  });

  it('says when Claude Code has one of that name', () => {
    show({ claudeToo: true });
    expect(screen.getByRole('group')).toHaveTextContent("Yours will be used instead of Claude Code's.");
  });

  it('stays, with the reason, when the answer did not go through', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    show({}, vi.fn(async () => { throw new ApiError(400, 'This is a command: save it, or not.'); }));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This is a command');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
