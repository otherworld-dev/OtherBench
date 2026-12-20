import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../state/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../state/api.js')>();
  return { ...actual, api: { remoteAccess: { status: vi.fn(), change: vi.fn(), setPassword: vi.fn(), signOutDevice: vi.fn() } } };
});

import { api, ApiError, type RemoteAccessStatus } from '../../state/api.js';
import { DesktopRemoteAccess } from './DesktopRemoteAccess.js';

const OFF: RemoteAccessStatus = {
  available: true,
  enabled: false,
  state: 'off',
  problem: null,
  hasPassword: false,
  chosenAddress: null,
  addresses: ['192.168.1.20', '172.20.0.1'],
  port: 4747,
  url: null,
  pin: null,
  pairing: null,
  certificateEnds: null,
  devices: [],
};
const READY: RemoteAccessStatus = { ...OFF, hasPassword: true };
const ON: RemoteAccessStatus = {
  ...READY,
  enabled: true,
  state: 'on',
  url: 'https://192.168.1.20:4747',
  pin: 'abc',
  pairing: 'otherbench://connect?url=https%3A%2F%2F192.168.1.20%3A4747&pin=abc',
  certificateEnds: Date.UTC(2029, 1, 1),
  devices: [{ id: 'p1', deviceLabel: 'OtherBench app on Android', address: '192.168.1.99', createdAt: Date.UTC(2026, 11, 20, 9), lastSeenAt: Date.UTC(2026, 11, 20, 10), expiresAt: Date.UTC(2027, 0, 19), remember: true, current: false }],
};

beforeEach(() => {
  vi.mocked(api.remoteAccess.status).mockResolvedValue(OFF);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const theSwitch = () => screen.getByTestId('remote-access-switch');

describe('Settings → Remote access in the desktop app', () => {
  it("is off, and can't be turned on until a password is set", async () => {
    const user = userEvent.setup();
    render(<DesktopRemoteAccess />);
    await waitFor(() => expect(screen.getByTestId('remote-access-state')).toHaveTextContent('Off'));
    expect(theSwitch()).toBeDisabled();
    expect(screen.getByText('Set a password first.')).toBeInTheDocument();
    expect(screen.getByText('When it is on, the address for the phone will be https://192.168.1.20:4747.')).toBeInTheDocument();

    const set = screen.getByRole('button', { name: 'Set password' });
    await user.type(screen.getByLabelText('Password'), 'too short');
    expect(set).toBeDisabled();
    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    vi.mocked(api.remoteAccess.setPassword).mockResolvedValue(READY);
    await user.click(set);
    expect(api.remoteAccess.setPassword).toHaveBeenCalledWith('correct horse battery');
    expect(await screen.findByText('Password set.')).toBeInTheDocument();
    expect(theSwitch()).toBeEnabled();
    expect(screen.getByLabelText('New password')).toHaveValue('');
  });

  it('says it is asking on this computer while a switch-on waits, then shows the address, the QR code and the devices', async () => {
    vi.mocked(api.remoteAccess.status).mockResolvedValue(READY);
    let answer: (s: RemoteAccessStatus) => void = () => {};
    vi.mocked(api.remoteAccess.change).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const user = userEvent.setup();
    render(<DesktopRemoteAccess />);
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    await user.click(theSwitch());
    expect(api.remoteAccess.change).toHaveBeenCalledWith({ enabled: true });
    expect(await screen.findByTestId('remote-access-asking')).toHaveTextContent('press OK there');
    answer(ON);
    await waitFor(() => expect(screen.getByTestId('remote-access-state')).toHaveTextContent('On · listening on https://192.168.1.20:4747'));
    expect(screen.queryByTestId('remote-access-asking')).toBeNull();
    expect(screen.getByTestId('remote-access-url')).toHaveTextContent('https://192.168.1.20:4747');

    expect(screen.queryByTestId('remote-access-qr')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show QR code' }));
    expect(screen.getByRole('img', { name: 'QR code for the OtherBench phone app' })).toBeInTheDocument();
    expect(screen.getByText(/not the password/)).toBeInTheDocument();

    const devices = screen.getByRole('list', { name: 'Signed-in devices' });
    expect(within(devices).getByText('OtherBench app on Android')).toBeInTheDocument();
    vi.mocked(api.remoteAccess.signOutDevice).mockResolvedValue();
    vi.mocked(api.remoteAccess.status).mockResolvedValue({ ...ON, devices: [] });
    await user.click(within(devices).getByRole('button', { name: 'Sign out' }));
    expect(api.remoteAccess.signOutDevice).toHaveBeenCalledWith('p1');
    expect(await screen.findByText('No device is signed in.')).toBeInTheDocument();
  });

  it("stays off and says why when the question on this computer isn't answered with OK", async () => {
    vi.mocked(api.remoteAccess.status).mockResolvedValue(READY);
    vi.mocked(api.remoteAccess.change).mockRejectedValue(new ApiError(403, "It wasn't turned on: it needs an OK in the question OtherBench shows on this computer. You pressed Cancel."));
    const user = userEvent.setup();
    render(<DesktopRemoteAccess />);
    await waitFor(() => expect(theSwitch()).toBeEnabled());
    await user.click(theSwitch());
    expect(await screen.findByRole('alert')).toHaveTextContent('You pressed Cancel.');
    expect(theSwitch()).not.toBeChecked();
  });

  it('shows why it is waiting or failed, and changes the address and the port', async () => {
    vi.mocked(api.remoteAccess.status).mockResolvedValue({ ...READY, enabled: true, state: 'error', problem: 'Port 4747 is already in use on this computer. Pick another port.' });
    const user = userEvent.setup();
    render(<DesktopRemoteAccess />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Port 4747 is already in use');
    expect(screen.getByTestId('remote-access-state')).toHaveTextContent("Couldn't start");

    const change = screen.getByRole('button', { name: 'Change port' });
    expect(change).toBeDisabled();
    await user.type(screen.getByLabelText('Port'), '80');
    expect(change).toBeDisabled();
    await user.clear(screen.getByLabelText('Port'));
    await user.type(screen.getByLabelText('Port'), '5000');
    vi.mocked(api.remoteAccess.change).mockResolvedValue({ ...ON, port: 5000, url: 'https://192.168.1.20:5000' });
    await user.click(change);
    expect(api.remoteAccess.change).toHaveBeenCalledWith({ port: 5000 });
    await waitFor(() => expect(screen.getByTestId('remote-access-state')).toHaveTextContent('https://192.168.1.20:5000'));

    await user.selectOptions(screen.getByLabelText("This computer's address"), '172.20.0.1');
    expect(api.remoteAccess.change).toHaveBeenLastCalledWith({ address: '172.20.0.1' });
    await user.selectOptions(screen.getByLabelText("This computer's address"), 'Pick for me (192.168.1.20)');
    expect(api.remoteAccess.change).toHaveBeenLastCalledWith({ address: null });
  });

  it('turns off without asking', async () => {
    vi.mocked(api.remoteAccess.status).mockResolvedValue(ON);
    vi.mocked(api.remoteAccess.change).mockResolvedValue(READY);
    const user = userEvent.setup();
    render(<DesktopRemoteAccess />);
    await waitFor(() => expect(theSwitch()).toBeChecked());
    await user.click(theSwitch());
    expect(api.remoteAccess.change).toHaveBeenCalledWith({ enabled: false });
    await waitFor(() => expect(screen.getByTestId('remote-access-state')).toHaveTextContent('Off'));
    expect(screen.queryByTestId('remote-access-asking')).toBeNull();
  });
});
