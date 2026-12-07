import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from '../state/api.js';
import type { ReleaseCommandView } from '../state/api/release-commands.js';
import { ReleaseCommandsSection } from './ReleaseCommandsSection.js';

const cmd = (over: Partial<ReleaseCommandView> = {}): ReleaseCommandView => ({
  id: 'c1', appId: 'app-1', name: 'Tests', purpose: 'check', place: 'sandbox', command: 'npm test', subfolder: '', timeoutMinutes: 20, optional: false, avd: '',
  approvedHash: null, approvedAt: null, createdAt: 1, updatedAt: 1, hash: 'a'.repeat(64), approved: false, ...over,
});

describe('ReleaseCommandsSection', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows each command as it would run, and approves exactly that', async () => {
    const list = vi.spyOn(api.releaseCommands, 'list').mockResolvedValueOnce({ commands: [cmd()] }).mockResolvedValue({ commands: [cmd({ approved: true, approvedHash: 'a'.repeat(64) })] });
    const approve = vi.spyOn(api.releaseCommands, 'approve').mockResolvedValue({ command: cmd({ approved: true }) });
    render(<ReleaseCommandsSection appId="app-1" />);
    const row = await screen.findByTestId('release-command-c1');
    expect(within(row).getByText('npm test')).toBeInTheDocument();
    expect(within(row).getByText('Not approved')).toBeInTheDocument();
    await userEvent.click(within(row).getByRole('button', { name: 'Approve as shown' }));
    expect(approve).toHaveBeenCalledWith('c1', 'a'.repeat(64));
    expect(await screen.findByText('Approved')).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Approve as shown' })).toBeNull();
  });

  it('adds a command, unapproved, with what was typed', async () => {
    vi.spyOn(api.releaseCommands, 'list').mockResolvedValue({ commands: [] });
    const create = vi.spyOn(api.releaseCommands, 'create').mockResolvedValue({ command: cmd() });
    render(<ReleaseCommandsSection appId="app-1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add a command' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Build');
    await userEvent.selectOptions(screen.getByLabelText('For'), 'build');
    await userEvent.selectOptions(screen.getByLabelText('Runs'), 'pc');
    await userEvent.type(screen.getByLabelText('Command'), 'npm run build');
    await userEvent.type(screen.getByLabelText('Folder in the app (optional)'), 'web');
    await userEvent.click(screen.getByRole('button', { name: 'Add command' }));
    expect(create).toHaveBeenCalledWith('app-1', { name: 'Build', purpose: 'build', place: 'pc', command: 'npm run build', subfolder: 'web', timeoutMinutes: 20, optional: false, avd: '' });
  });

  it('offers optional only for a check', async () => {
    vi.spyOn(api.releaseCommands, 'list').mockResolvedValue({ commands: [] });
    const create = vi.spyOn(api.releaseCommands, 'create').mockResolvedValue({ command: cmd() });
    render(<ReleaseCommandsSection appId="app-1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add a command' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Database tests');
    await userEvent.type(screen.getByLabelText('Command'), 'docker compose run tests');
    await userEvent.selectOptions(screen.getByLabelText('For'), 'build');
    expect(screen.queryByRole('checkbox', { name: /Optional/ })).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('For'), 'check');
    await userEvent.click(screen.getByRole('checkbox', { name: /Optional/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Add command' }));
    expect(create).toHaveBeenCalledWith('app-1', expect.objectContaining({ purpose: 'check', optional: true }));
  });

  it('asks for the emulator to start when a check runs on one', async () => {
    vi.spyOn(api.releaseCommands, 'list').mockResolvedValue({ commands: [] });
    const create = vi.spyOn(api.releaseCommands, 'create').mockResolvedValue({ command: cmd() });
    render(<ReleaseCommandsSection appId="app-1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add a command' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Device tests');
    expect(screen.queryByLabelText(/Emulator \(AVD name\)/)).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Runs'), 'emulator');
    await userEvent.type(screen.getByLabelText(/Emulator \(AVD name\)/), 'Test_AVD');
    await userEvent.type(screen.getByLabelText('Command'), 'gradlew.bat connectedCheck');
    await userEvent.click(screen.getByRole('button', { name: 'Add command' }));
    expect(create).toHaveBeenCalledWith('app-1', expect.objectContaining({ place: 'emulator', avd: 'Test_AVD', purpose: 'check' }));
  });

  it('says why the server refused, such as away from this machine', async () => {
    vi.spyOn(api.releaseCommands, 'list').mockResolvedValue({ commands: [cmd()] });
    vi.spyOn(api.releaseCommands, 'approve').mockRejectedValue(new ApiError(403, 'Release commands can only be changed at this machine.'));
    render(<ReleaseCommandsSection appId="app-1" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Approve as shown' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('only be changed at this machine');
  });
});
