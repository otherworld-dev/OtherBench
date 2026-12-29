import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandLibraryView, LibraryCommand } from '@otherbench/core/types/skill-library.js';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { library: { commands: vi.fn(), saveCommand: vi.fn(), deleteCommand: vi.fn(), allowed: vi.fn(), takeBack: vi.fn() } } };
});

import { ApiError, api } from '../../state/api.js';
import { emitAppEvent } from '../../state/appEventListeners.js';
import { CommandsPanel } from './CommandsPanel.js';

const library = vi.mocked(api.library);
const command = (name: string, over: Partial<LibraryCommand> = {}): LibraryCommand => ({ name, description: `About ${name}`, argumentHint: '', instructions: `Text of ${name}`, version: `v-${name}`, claudeToo: false, ...over });
const view = (...commands: LibraryCommand[]): CommandLibraryView => ({ commands, canChange: true, problems: [], folder: '/data/library/commands', replacedFolder: '/data/library/replaced', claudeNames: ['init', 'mine'] });
const unsaved = vi.fn();
const open = async (): Promise<ReturnType<typeof userEvent.setup>> => {
  render(<CommandsPanel onUnsaved={unsaved} />);
  await waitFor(() => expect(library.commands).toHaveBeenCalled());
  return userEvent.setup();
};
const field = (name: string | RegExp): HTMLElement => screen.getByRole('textbox', { name });

beforeEach(() => {
  vi.resetAllMocks();
  library.commands.mockResolvedValue(view(command('a', { argumentHint: '[x]' }), command('b')));
  library.allowed.mockResolvedValue({ projects: [] });
});
afterEach(cleanup);

describe('the list', () => {
  it('shows each command, its text on asking, what is wrong, and a name Claude Code has too', async () => {
    library.commands.mockResolvedValue({ ...view(command('init', { claudeToo: true, instructions: 'One\u202e' })), problems: [{ path: '/data/library/commands/clear.md', name: 'clear', problem: "/clear already means something else, so it can't be a command here." }] });
    const user = await open();
    const row = await screen.findByTestId('command-init');
    expect(row).toHaveTextContent('/init');
    expect(row).toHaveTextContent("Yours will be used instead of Claude Code's");
    await user.click(within(row).getByRole('button', { name: 'View /init' }));
    expect(within(row).getByRole('region', { name: 'The text of /init' }).textContent).toBe('One<U+202E>');
    expect(screen.getByTestId('commands-problems')).toHaveTextContent('clear.md: /clear already means something else');
  });

  it('only looks where it may not change, and says where it can be', async () => {
    library.commands.mockResolvedValue({ ...view(command('a')), canChange: false });
    await open();
    await screen.findByTestId('command-a');
    expect(screen.getByText('Commands can be changed only in the OtherBench desktop app.')).toBeInTheDocument();
    for (const name of [/^Add/, /^Edit/, /^Delete/]) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('is read again when one was saved elsewhere, such as from a card', async () => {
    await open();
    await screen.findByTestId('command-a');
    library.commands.mockResolvedValue(view(command('new')));
    act(() => emitAppEvent({ type: 'project-skills-changed' }));
    expect(await screen.findByTestId('command-new')).toBeInTheDocument();
  });
});

describe('adding', () => {
  it('sends what was typed, says so, and gives the focus back', async () => {
    const user = await open();
    library.saveCommand.mockResolvedValue(view(command('release')));
    await user.click(await screen.findByRole('button', { name: 'Add a command' }));
    expect(field('Name')).toHaveFocus();
    await user.type(field('Name'), '/release');
    await user.type(field('Description'), 'Make a release');
    await user.type(field(/^Argument hint/), 'version');
    await user.type(field('Instructions'), 'Release $ARGUMENTS now');
    expect(screen.getByText(/\$ARGUMENTS/, { selector: 'p, p *' })).toBeInTheDocument();
    expect(unsaved).toHaveBeenLastCalledWith(true);
    await user.click(screen.getByText('What is sent'));
    await user.type(field('Try it with'), 'v1');
    expect(screen.getByTestId('command-preview').textContent).toBe('[Command /release]\nRelease v1 now');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(library.saveCommand).toHaveBeenCalledWith({ name: 'release', description: 'Make a release', argumentHint: 'version', instructions: 'Release $ARGUMENTS now' }, null);
    expect(await screen.findByTestId('command-release')).toBeInTheDocument();
    expect(screen.getByTestId('commands-said')).toHaveTextContent('Saved /release.');
    expect(screen.getByRole('button', { name: 'Add a command' })).toHaveFocus();
    expect(unsaved).toHaveBeenLastCalledWith(false);
  });

  it('refuses a bad or a taken name in words, without sending it', async () => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Add a command' }));
    await user.type(field('Name'), 'clear');
    await user.type(field('Description'), 'x');
    await user.type(field('Instructions'), 'x');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('/clear already means something else');
    await user.clear(field('Name'));
    await user.type(field('Name'), 'a');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByRole('alert')).toHaveTextContent('There is a command called a already');
    expect(library.saveCommand).not.toHaveBeenCalled();
    await user.clear(field('Name'));
    await user.type(field('Name'), 'mine');
    expect(screen.getByText(/Yours will be used instead of Claude Code's/)).toBeInTheDocument();
  });

  it('asks before Cancel throws text away, and not when there is none', async () => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Add a command' }));
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Add a command' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Add a command' }));
    await user.type(field('Name'), 'x');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    const question = screen.getByRole('alertdialog', { name: 'Discard changes?' });
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(field('Name')).toHaveValue('x');
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add a command' })).toHaveFocus();
    expect(unsaved).toHaveBeenLastCalledWith(false);
  });
});

describe('editing', () => {
  it('starts from what is there, keeps the name, and gives the focus back to its row', async () => {
    const user = await open();
    library.saveCommand.mockResolvedValue(view(command('a', { instructions: 'New' }), command('b')));
    await user.click(await screen.findByRole('button', { name: 'Edit /a' }));
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(field('Description')).toHaveFocus();
    expect(field(/^Argument hint/)).toHaveValue('[x]');
    await user.clear(field('Instructions'));
    await user.type(field('Instructions'), 'New');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(library.saveCommand).toHaveBeenCalledWith({ name: 'a', description: 'About a', argumentHint: '[x]', instructions: 'New' }, 'v-a');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit /a' })).toHaveFocus());
  });

  it('keeps the text when the file changed on disk, shows that, and saves over it only when asked again', async () => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Edit /a' }));
    await user.type(field('Instructions'), ' and mine');
    library.saveCommand.mockRejectedValueOnce(new ApiError(409, '/a was changed on disk since it was shown.'));
    library.commands.mockResolvedValue(view(command('a', { instructions: 'Theirs', version: 'v2' })));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('changed on disk');
    expect(field('Instructions')).toHaveValue('Text of a and mine');
    expect(await screen.findByRole('region', { name: 'What is on disk now' })).toHaveTextContent('Theirs');
    library.saveCommand.mockResolvedValue(view(command('a')));
    await user.click(screen.getByRole('button', { name: 'Save over it' }));
    expect(library.saveCommand).toHaveBeenLastCalledWith(expect.objectContaining({ instructions: 'Text of a and mine' }), 'v2');
  });

  it.each(['a', null])('says a file that became unusable must be repaired or moved first (problem of %s)', async (name) => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Edit /a' }));
    await user.type(field('Instructions'), ' and mine');
    library.saveCommand.mockRejectedValueOnce(new ApiError(409, "a.md is there already, and can't be used as a command."));
    library.commands.mockResolvedValue({ ...view(command('b')), problems: [{ path: '/data/library/commands/a.md', name, problem: 'It has no header between two "---" lines.' }] });
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Your text is still here. Repair or move that file first, then save.'));
    expect(screen.getByRole('alert')).not.toHaveTextContent('put it back');
    expect(field('Instructions')).toHaveValue('Text of a and mine');
    // Moved away: there is none now, so the same click makes a new file.
    library.saveCommand.mockResolvedValue(view(command('a')));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(library.saveCommand).toHaveBeenLastCalledWith(expect.anything(), null);
  });

  it('is not saved over silently when another window changed it while the form was open', async () => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Edit /a' }));
    library.commands.mockResolvedValue(view(command('a', { version: 'v2' })));
    act(() => emitAppEvent({ type: 'project-skills-changed' }));
    await waitFor(() => expect(library.commands).toHaveBeenCalledTimes(2));
    library.saveCommand.mockResolvedValue(view(command('a')));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(library.saveCommand).toHaveBeenCalledWith(expect.anything(), 'v-a');
  });
});

it('deletes after asking, says where the file went, and moves the focus to Add', async () => {
  const user = await open();
  await user.click(await screen.findByRole('button', { name: 'Delete /b' }));
  library.deleteCommand.mockResolvedValue({ to: '/data/library/replaced/b-2026-12-29.md' });
  library.commands.mockResolvedValue(view(command('a')));
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
  expect(library.deleteCommand).toHaveBeenCalledWith('b', 'v-b');
  await waitFor(() => expect(screen.queryByTestId('command-b')).toBeNull());
  expect(screen.getByTestId('commands-said')).toHaveTextContent('Deleted /b. Its file is now /data/library/replaced/b-2026-12-29.md');
  expect(screen.getByRole('button', { name: 'Add a command' })).toHaveFocus();
});

describe('a refused delete', () => {
  const refuse = async (message: string, status = 409): Promise<ReturnType<typeof userEvent.setup>> => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Delete /b' }));
    library.deleteCommand.mockRejectedValueOnce(new ApiError(status, message));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    return user;
  };

  it('shows what is there now, and only then deletes that', async () => {
    library.commands.mockResolvedValueOnce(view(command('a'), command('b'))).mockResolvedValue(view(command('a'), command('b', { instructions: 'Theirs', version: 'v2' })));
    const user = await refuse('/b was changed on disk since it was shown.');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(within(screen.getByTestId('command-b')).getByRole('alert')).toHaveTextContent('/b was changed on disk since it was shown. This is what is there now.');
    expect(screen.getByRole('region', { name: 'The text of /b' })).toHaveTextContent('Theirs');
    expect(screen.getByRole('button', { name: 'Delete /b' })).toHaveFocus();
    library.deleteCommand.mockResolvedValue({ to: '/r/b.md' });
    library.commands.mockResolvedValue(view(command('a')));
    await user.click(screen.getByRole('button', { name: 'Delete /b' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(library.deleteCommand).toHaveBeenLastCalledWith('b', 'v2');
    await waitFor(() => expect(screen.queryByTestId('command-b')).toBeNull());
  });

  it('takes one that went out of the list, and says so', async () => {
    library.commands.mockResolvedValueOnce(view(command('a'), command('b'))).mockResolvedValue(view(command('a')));
    await refuse('There is no command called b here.', 404);
    await waitFor(() => expect(screen.queryByTestId('command-b')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('There is no command called b here.');
    expect(screen.getByRole('button', { name: 'Add a command' })).toHaveFocus();

    // Another change leaves it; the command itself back again doesn't.
    library.commands.mockResolvedValue(view(command('a'), command('c')));
    act(() => emitAppEvent({ type: 'project-skills-changed' }));
    await screen.findByTestId('command-c');
    expect(screen.getByRole('alert')).toHaveTextContent('There is no command called b here.');
    library.commands.mockResolvedValue(view(command('a'), command('b')));
    act(() => emitAppEvent({ type: 'project-skills-changed' }));
    await screen.findByTestId('command-b');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stays, with the reason, when the file is still the same', async () => {
    await refuse('Commands can be changed only in the OtherBench desktop app.', 403);
    expect(await within(screen.getByRole('alertdialog')).findByRole('alert')).toHaveTextContent('only in the OtherBench desktop app');
  });
});

it('a cancelled delete gives the focus back to its button', async () => {
  const user = await open();
  await user.click(await screen.findByRole('button', { name: 'Delete /b' }));
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Delete /b' })).toHaveFocus();
});
