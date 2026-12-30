import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexInstaller } from '../../server/src/codex/install.js';
import { CodexSignIn } from '../../server/src/codex/sign-in.js';
import { CodexTokens } from '../../server/src/codex/tokens.js';
import type { Container } from '../../server/src/container.js';
import { codexRoutes } from '../../server/src/routes/codex.js';
import { CodexSetup } from '../src/views/settings/CodexSetup.js';

vi.mock('../src/desktop/bridge.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/desktop/bridge.js')>()), openInBrowser: vi.fn(async () => {}), isDesktop: () => true }));

const DESKTOP = 'http://tauri.localhost';

/** The Settings screen on what the server's own routes answer, with a real installer that can't download. */
describe.runIf(process.platform === 'win32')('Codex setup on the real routes', () => {
  let dir: string;
  let installer: CodexInstaller;
  let signIn: CodexSignIn;
  const user = userEvent.setup();

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-codex-setup-')));
    const values = new Map<string, unknown>();
    const settings = { getValue: (key: string) => values.get(key) ?? null, setValue: (key: string, value: unknown) => void values.set(key, value) };
    const secrets = new Map<string, string>();
    const connection = { kind: 'codex', secretRef: null } as const;
    installer = new CodexInstaller({ settings, dataDir: join(dir, 'data'), url: 'http://127.0.0.1:1/codex.tgz', platform: 'win32', arch: 'x64' });
    const tokens = new CodexTokens({
      secrets: { get: async (ref) => secrets.get(ref) ?? null, set: async (ref, value) => void secrets.set(ref, value), delete: async (ref) => void secrets.delete(ref) },
      settings,
      connection: () => connection,
    });
    signIn = new CodexSignIn({ tokens, settings });
    const container = { atThisMachine: () => true, codexInstaller: installer, codexTokens: tokens, codexSignIn: signIn, store: { connections: { get: () => connection } } } as unknown as Container;
    const app: Hono = codexRoutes(container, [DESKTOP]);
    const network = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
      const path = /\/api\/codex(\/.*)$/.exec(input)?.[1];
      return path === undefined ? network(input, init) : app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), Origin: DESKTOP } });
    });
  });
  afterEach(async () => {
    cleanup();
    signIn.dispose();
    await installer.settled();
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  const box = (): Promise<HTMLElement> => screen.findByLabelText('Folder');

  it('can be installed where it never was, once a folder is given', async () => {
    render(<CodexSetup connectionId="cx" hasKey={false} />);
    expect(await box()).toHaveValue('');
    expect(await box()).toHaveAccessibleDescription('Choose a folder with about 700 MB free, on any drive.');
    expect(screen.getByText(/173 MB to download, 492 MB on disk\. Licence: Apache-2\.0\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install Codex' })).toBeDisabled();
    expect(await screen.findByText('Not signed in.')).toBeInTheDocument();
    await user.type(await box(), 'E:');
    expect(screen.getByRole('button', { name: 'Install Codex' })).toBeEnabled();
  });

  it('keeps the folder of a first install that failed, also when the page is opened again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const folder = join(dir, 'codex');
    const { unmount } = render(<CodexSetup connectionId="cx" hasKey={false} />);
    await user.click(await box());
    await user.paste(folder);
    await user.click(screen.getByRole('button', { name: 'Install Codex' }));
    expect(await screen.findByText(/The download failed/, undefined, { timeout: 10_000 })).toBeInTheDocument();
    expect(await box()).toHaveValue(folder);
    unmount();
    render(<CodexSetup connectionId="cx" hasKey={false} />);
    expect(await box()).toHaveValue(folder);
    expect(screen.getByRole('button', { name: 'Install Codex' })).toBeEnabled();
  });

  it('starts a sign-in and gives it up', async () => {
    render(<CodexSetup connectionId="cx" hasKey={false} />);
    await user.click(await screen.findByRole('button', { name: 'Continue with ChatGPT' }));
    await user.click(await screen.findByRole('button', { name: 'Stop waiting' }));
    expect(await screen.findByText('Not signed in.')).toBeInTheDocument();
  });
});
