import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodexInstallView, CodexSignInView } from '@otherbench/core/types/codex.js';
import { CODEX_POLL_MS, CodexCantYet, CodexSetup } from './CodexSetup.js';

vi.mock('../../state/api.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../state/api.js')>()),
  api: { codex: { install: vi.fn(), startInstall: vi.fn(), removeInstall: vi.fn(), signIn: vi.fn(), startSignIn: vi.fn(), cancelSignIn: vi.fn(), signOut: vi.fn() } },
}));
vi.mock('../../desktop/bridge.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../desktop/bridge.js')>()), openInBrowser: vi.fn(async () => {}), pickFolder: vi.fn(), isDesktop: () => true }));

import { openInBrowser, pickFolder } from '../../desktop/bridge.js';
import { ApiError, api } from '../../state/api.js';

const codex = vi.mocked(api.codex);
/** What the server answers where Codex was never installed, or as `over` changes it. test/codex-setup.test.tsx asks the real routes. */
const install = (over: Partial<CodexInstallView> = {}): CodexInstallView => ({
  version: '0.180.0', downloadMb: 173, unpackedMb: 492, licence: 'Apache-2.0', folder: null, triedFolder: null, install: { state: 'missing' }, lastFailure: null, canChange: true, ...over,
});
const FOLDER = 'E:\\OtherBench\\codex';
const signIn = (over: Partial<CodexSignInView> = {}): CodexSignInView => ({ account: { via: 'none' }, waiting: false, problem: null, canChange: true, ...over });
const READY = install({ folder: FOLDER, install: { state: 'ready', exe: 'E:\\OtherBench\\codex\\codex.exe' } });
const PLAN = signIn({ account: { via: 'plan', email: 'me@example.com' } });

function show(view: CodexInstallView, sign: CodexSignInView = signIn(), connectionId: string | null = 'cx', hasKey = false): ReturnType<typeof render> {
  codex.install.mockResolvedValue(view);
  codex.signIn.mockResolvedValue(sign);
  return render(<CodexSetup connectionId={connectionId} hasKey={hasKey} />);
}
const button = (name: string | RegExp): HTMLElement => screen.getByRole('button', { name });
const user = userEvent.setup();

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('installing Codex', () => {
  it('setup shows size, licence and folder before installing', async () => {
    show(install({ folder: FOLDER }));
    const section = await screen.findByRole('region', { name: 'Codex on this computer' });
    expect(section).toHaveTextContent('173 MB to download');
    expect(section).toHaveTextContent('492 MB on disk');
    expect(section).toHaveTextContent('Apache-2.0');
    expect(section).toHaveTextContent('Copies in other folders stay where they are');
    expect(screen.getByLabelText('Folder')).toHaveValue('E:\\OtherBench\\codex');
    expect(codex.startInstall).not.toHaveBeenCalled();

    vi.mocked(pickFolder).mockResolvedValue('E:\\Tools\\Codex');
    await user.click(button('Browse…'));
    expect(screen.getByLabelText('Folder')).toHaveValue('E:\\Tools\\Codex');
    expect(codex.startInstall).not.toHaveBeenCalled();

    codex.startInstall.mockResolvedValue(install({ folder: FOLDER, triedFolder: 'E:\\Tools\\Codex', install: { state: 'installing', percent: 12 } }));
    await user.click(button('Install Codex'));
    expect(codex.startInstall).toHaveBeenCalledExactlyOnceWith('E:\\Tools\\Codex');
    expect(await screen.findByRole('progressbar', { name: 'Installing Codex' })).toHaveAttribute('aria-valuenow', '12');
  });

  it('follows the install until it is there', async () => {
    vi.useFakeTimers();
    show(install({ triedFolder: FOLDER, install: { state: 'installing', percent: 40 } }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    codex.install.mockResolvedValue(READY);
    await act(() => vi.advanceTimersByTimeAsync(CODEX_POLL_MS));
    expect(screen.getByText(/Codex 0\.180\.0 is installed/)).toBeInTheDocument();
    const asked = codex.install.mock.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(5 * CODEX_POLL_MS));
    expect(codex.install).toHaveBeenCalledTimes(asked);
  });

  it.each([
    [install({ triedFolder: FOLDER, install: { state: 'failed', reason: 'The download failed: the server answered 503.' }, lastFailure: 'The download failed: the server answered 503.' }), /the server answered 503/, true],
    [{ ...READY, triedFolder: 'E:\\Other', lastFailure: 'The disk is full.' }, /The disk is full/, false],
    [install({ folder: FOLDER, install: { state: 'wrong_version', found: '0.170.0' } }), /needs Codex 0\.180\.0, but 0\.170\.0 is installed/, true],
    [install({ install: { state: 'unsupported', reason: 'Codex in OtherBench needs Windows.' } }), /needs Windows/, false],
  ])('says what is wrong in words (%#)', async (view, said, mayInstall) => {
    show(view);
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install Codex' }) !== null).toBe(mayInstall);
  });

  it('shows why the server refused a folder', async () => {
    show(install({ folder: FOLDER }));
    codex.startInstall.mockRejectedValue(new ApiError(400, 'Choose a folder, not a whole drive.'));
    await user.click(await screen.findByRole('button', { name: 'Install Codex' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a folder, not a whole drive.');
  });

  it('installs only once a folder is chosen where there never was one', async () => {
    show(install());
    expect(await screen.findByLabelText('Folder')).toHaveValue('');
    expect(button('Install Codex')).toBeDisabled();
    vi.mocked(pickFolder).mockResolvedValue('E:\\Codex');
    await user.click(button('Browse…'));
    expect(screen.getByLabelText('Folder')).toHaveValue('E:\\Codex');
    expect(button('Install Codex')).toBeEnabled();
  });

  it('removes it only after a question, and says why it could not', async () => {
    show(READY);
    await user.click(await screen.findByRole('button', { name: 'Remove Codex' }));
    expect(codex.removeInstall).not.toHaveBeenCalled();
    codex.removeInstall.mockRejectedValueOnce(new ApiError(409, 'A chat is using Codex right now.'));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findByText('A chat is using Codex right now.')).toBeInTheDocument();
    codex.removeInstall.mockResolvedValueOnce(install({ folder: FOLDER }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('button', { name: 'Install Codex' })).toBeInTheDocument();
    // Not lost with the button that asked.
    expect(document.activeElement?.tagName).toBe('BUTTON');
  });

  it('can be installed in another folder once it is there', async () => {
    show(READY);
    await user.click(await screen.findByRole('button', { name: 'Use another folder' }));
    expect(screen.getByLabelText('Folder')).toBeInTheDocument();
    expect(screen.getByText(/Copies in other folders stay where they are/)).toBeInTheDocument();
  });
});

describe('signing in to Codex', () => {
  it('Continue with ChatGPT opens the browser and the panel follows the result', async () => {
    show(READY);
    const start = await screen.findByRole('button', { name: 'Continue with ChatGPT' });
    vi.useFakeTimers();
    codex.startSignIn.mockResolvedValue({ url: 'https://auth.openai.com/authorize?state=1' });
    codex.signIn.mockResolvedValue(signIn({ waiting: true }));
    await act(async () => {
      start.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(openInBrowser).toHaveBeenCalledExactlyOnceWith('https://auth.openai.com/authorize?state=1');
    expect(screen.getByText(/Finish the sign-in in your browser/)).toBeInTheDocument();
    act(() => button('Open the page again').click());
    expect(openInBrowser).toHaveBeenCalledTimes(2);
    codex.signIn.mockResolvedValue(PLAN);
    await act(() => vi.advanceTimersByTimeAsync(CODEX_POLL_MS));
    expect(screen.getByText(/Signed in with ChatGPT as me@example\.com/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('auth.openai.com');
  });

  it('a sign-in under way can be given up', async () => {
    show(READY, signIn({ waiting: true }));
    codex.cancelSignIn.mockResolvedValue(undefined);
    const cancel = await screen.findByRole('button', { name: 'Stop waiting' });
    codex.signIn.mockResolvedValue(signIn());
    await user.click(cancel);
    expect(codex.cancelSignIn).toHaveBeenCalledWith('cx');
    expect(await screen.findByRole('button', { name: 'Continue with ChatGPT' })).toBeInTheDocument();
  });

  it('shows a problem in words, and still offers Sign out', async () => {
    show(READY, signIn({ problem: "The ChatGPT sign-in couldn't be removed from this computer. Sign out again." }));
    expect(await screen.findByRole('alert')).toHaveTextContent("couldn't be removed from this computer");
    expect(button('Sign out')).toBeEnabled();
    expect(button('Continue with ChatGPT')).toBeEnabled();
  });

  it.each([
    [true, 'Signed out.'],
    [false, "Signed out here. OpenAI didn't confirm it."],
  ])('signs out, and says whether OpenAI confirmed it (%s)', async (revoked, said) => {
    show(READY, PLAN);
    codex.signOut.mockResolvedValue({ revoked });
    const out = await screen.findByRole('button', { name: 'Sign out' });
    codex.signIn.mockResolvedValue(signIn());
    await user.click(out);
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Sign out' }));
    const status = await screen.findByText(said, { exact: false });
    expect(status.textContent?.includes('ChatGPT settings')).toBe(!revoked);
  });

  it.each([
    [true, 'Codex replies that are running on this connection are stopped. Codex chats will then use your API key, which OpenAI bills by use.'],
    [false, 'Codex replies that are running on this connection are stopped.'],
  ])('says before a sign-out whether an API key is used after it (%s)', async (hasKey, said) => {
    show(READY, PLAN, 'cx', hasKey);
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(said);
  });

  it('a failed sign-out keeps its reason and can be tried again', async () => {
    show(READY, PLAN);
    codex.signOut.mockRejectedValue(new ApiError(500, 'Sign out again.'));
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    const dialog = screen.getByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    expect(await within(dialog).findByText('Sign out again.')).toBeInTheDocument();
  });

  it('an API key can be used instead', async () => {
    const { rerender } = show(READY);
    expect(await screen.findByText(/or use an API key from OpenAI, below/i)).toBeInTheDocument();
    codex.signIn.mockResolvedValue(signIn({ account: { via: 'api_key' } }));
    rerender(<CodexSetup connectionId="cx" hasKey />);
    expect(await screen.findByText(/Using this connection.s API key/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('asks to sign in again when the sign-in has run out', async () => {
    show(READY, signIn({ account: { via: 'expired' } }));
    expect(await screen.findByText(/sign-in has ended/)).toBeInTheDocument();
    expect(button('Continue with ChatGPT')).toBeEnabled();
    expect(button('Sign out')).toBeEnabled();
  });

  it('waits for a new connection to be saved', async () => {
    show(READY, signIn(), null);
    expect(await screen.findByText(/Save this connection first/)).toBeInTheDocument();
    expect(codex.signIn).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Continue with ChatGPT' })).toBeNull();
  });

  it('says so when the browser did not open', async () => {
    show(READY);
    codex.startSignIn.mockResolvedValue({ url: 'https://auth.openai.com/x' });
    vi.mocked(openInBrowser).mockRejectedValueOnce(new Error('no browser'));
    codex.signIn.mockResolvedValueOnce(signIn()).mockResolvedValue(signIn({ waiting: true }));
    await user.click(await screen.findByRole('button', { name: 'Continue with ChatGPT' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Your browser didn't open");
  });
});

describe('from elsewhere', () => {
  it('the sign-in is not offered from a paired machine or a phone', async () => {
    codex.install.mockRejectedValue(new ApiError(403, 'Codex can only be seen at this computer.'));
    codex.signIn.mockRejectedValue(new ApiError(403, 'Codex can only be seen at this computer.'));
    render(<CodexSetup connectionId="cx" hasKey={false} />);
    expect(await screen.findByText(/at the computer that runs OtherBench/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('nor in a browser on this computer, which still shows how things are', async () => {
    show({ ...READY, canChange: false }, { ...PLAN, canChange: false });
    expect(await screen.findByText(/Signed in with ChatGPT as me@example\.com/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByText(/only in the OtherBench desktop app/)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  });
});

it("Jobs, guided chats and sub-agents say why Codex can't be used", () => {
  render(<CodexCantYet />);
  const section = screen.getByRole('region', { name: "What Codex can't do yet" });
  for (const what of ['Jobs', 'Guided chats', 'Sub-agents']) expect(section).toHaveTextContent(what);
  for (const works of ['Auto mode', 'Plan mode', 'chedules']) expect(section).not.toHaveTextContent(works);
  expect(section).toHaveTextContent(/link/);
  expect(section).toHaveTextContent(/whole drive/);
});
