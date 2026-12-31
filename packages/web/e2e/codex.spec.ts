import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import type { CodexInstallView, CodexSignInView } from '@otherbench/core/types/codex.js';
import { fakeCodexStartsIn, installFakeCodex, readFakeCodex } from './fixtures/codex/install.mjs';

/**
 * Codex (docs/features/switching-engines.md) against stand-ins: a program that
 * talks as Codex does (fixtures/codex), and an Anthropic endpoint that answers
 * the real Claude Code. Nothing leaves this machine. It has a server of its own,
 * as Codex keeps its folders beside the database.
 *
 * With OTHERBENCH_E2E_SHOTS=<folder> the Settings screen's states are also kept as pictures.
 */
test.skip(process.platform !== 'win32', 'Codex in OtherBench is for Windows');
test.describe.configure({ mode: 'serial' });

const webDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.OTHERBENCH_E2E_CODEX_PORT ?? Number(process.env.OTHERBENCH_E2E_PORT ?? 4756) + 7);
const URL_HERE = `http://127.0.0.1:${PORT}`;
const root = mkdtempSync(join(tmpdir(), 'otherbench-e2e-codex-'));
const work = join(root, 'work');
const log = join(root, 'codex.log');
// Apart from the chat's folder: Codex is kept out of all of the data folder.
const db = join(root, 'data', 'otherbench.db');
const SHOTS = process.env.OTHERBENCH_E2E_SHOTS;

let server: ChildProcess;
let anthropic: Server;
/** What Claude Code sent, a request each, as text. */
const toClaude: string[] = [];

async function api<T = { id: string }>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${URL_HERE}/api${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

/** Answers as Anthropic does, with the last line it was asked. */
function fakeAnthropic(): Promise<Server> {
  const made = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (!req.url?.startsWith('/v1/messages')) return res.writeHead(404).end();
      if (req.url.includes('count_tokens')) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"input_tokens":10}');
      const asked = JSON.parse(body) as { model: string; stream?: boolean; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
      toClaude.push(JSON.stringify(asked.messages));
      const texts = asked.messages.filter((m) => m.role === 'user').flatMap((m) => (typeof m.content === 'string' ? [m.content] : m.content.map((part) => part.text ?? '')));
      const line = texts.flatMap((text) => text.split('\n')).findLast((one) => one.startsWith('Say '));
      const text = `Claude answered: ${line}`;
      const message = { id: `msg_${toClaude.length}`, type: 'message', role: 'assistant', model: asked.model, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
      if (!asked.stream) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ...message, content: [{ type: 'text', text }], stop_reason: 'end_turn' }));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ])
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  return new Promise((resolve) => made.listen(0, '127.0.0.1', () => resolve(made)));
}

/** Where the server takes Codex to be installed; null: it never was. */
function setCodexFolder(folder: string | null): void {
  const settings = new DatabaseSync(db);
  settings.prepare('DELETE FROM app_setting WHERE key = ?').run('codexFolder');
  if (folder !== null) settings.prepare('INSERT INTO app_setting (key, value) VALUES (?, ?)').run('codexFolder', JSON.stringify(folder));
  settings.close();
}

test.beforeAll(async () => {
  for (const folder of [work, dirname(db)]) mkdirSync(folder, { recursive: true });
  anthropic = await fakeAnthropic();
  server = spawn(process.execPath, ['../server/dist/cli.js', 'serve', '--port', String(PORT), '--db', db, '--cors-origin', URL_HERE], {
    cwd: webDir,
    stdio: 'ignore',
    env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, 'claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1' },
  });
  await expect(async () => expect((await fetch(`${URL_HERE}/api/health`)).ok).toBe(true)).toPass({ timeout: 20_000 });

  // The build's own pin, so that the stand-in passes for the Codex this OtherBench installs.
  const { CODEX } = (await import(new URL('../../server/dist/codex/install.js', import.meta.url).href)) as { CODEX: { version: string; integrity: string } };
  installFakeCodex(join(root, 'codex'), CODEX);
  setCodexFolder(join(root, 'codex'));
  for (const folder of [work, join(`${db}.codex`, 'scratch', 'utility')]) fakeCodexStartsIn(folder, log);
});

test.afterAll(async () => {
  if (server && server.exitCode === null) {
    const gone = new Promise((r) => server.once('exit', r));
    server.kill();
    await gone;
  }
  anthropic?.closeAllConnections();
  anthropic?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

/** As in the desktop app's window (skills.spec.ts). */
const asDesktop = (page: Page): Promise<unknown> =>
  page.route('**/api/codex/**', async (route) => route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), origin: URL_HERE } }) }));

async function openConnections(page: Page): Promise<void> {
  await page.goto(URL_HERE);
  // On a phone it is in the drawer.
  if (page.viewportSize()!.width < 640) await page.getByRole('button', { name: 'Open the sidebar' }).click();
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: 'Connections', exact: true }).click();
}

test('where Codex was never installed, the page opens and asks for a folder', async ({ page }) => {
  setCodexFolder(null);
  await asDesktop(page);
  await openConnections(page);
  await page.getByRole('button', { name: '+ New connection' }).click();
  await page.getByLabel('Connection kind').selectOption({ label: 'ChatGPT (Codex)' });
  const setup = page.getByTestId('codex-setup');
  await expect(setup.getByText(/173 MB to download, 492 MB on disk\. Licence: Apache-2\.0/)).toBeVisible();
  await expect(setup.getByText('Choose a folder with about 700 MB free, on any drive.')).toBeVisible();
  await expect(setup.getByLabel('Folder')).toHaveValue('');
  await expect(setup.getByRole('button', { name: 'Install Codex' })).toBeDisabled();
  // One that can't be used, so that nothing is ever downloaded.
  await setup.getByLabel('Folder').fill('codex');
  await setup.getByRole('button', { name: 'Install Codex' }).click();
  await expect(setup.getByRole('alert')).toContainText('Choose a folder on this computer by its full path');
  await expect(setup.getByLabel('Folder')).toHaveValue('codex');
  setCodexFolder(join(root, 'codex'));
});

test('is set up in Settings with an API key: the connection, its test, its models and a profile', async ({ page }) => {
  await asDesktop(page);
  await openConnections(page);
  await page.getByRole('button', { name: '+ New connection' }).click();
  await page.getByLabel('Connection name').fill('ChatGPT');
  await page.getByLabel('Connection kind').selectOption({ label: 'ChatGPT (Codex)' });
  await expect(page.getByText(/^Codex \S+ is installed in/)).toBeVisible();
  await expect(page.getByText(/Save this connection first/)).toBeVisible();
  await page.getByLabel('API key', { exact: true }).fill('sk-e2e');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText("Using this connection's API key.")).toBeVisible();
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByTestId('test-result')).toHaveText(/\(\d+ms\)$/);
  await page.getByRole('button', { name: 'Discover models' }).click();
  await expect(page.getByTestId('discover-result')).toContainText('Discovered 1 model');

  await page.getByRole('tab', { name: 'Profiles', exact: true }).click();
  await page.getByRole('button', { name: '+ New profile' }).click();
  await page.getByLabel('Profile name').fill('Codex');
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('');
  await page.getByLabel('Model', { exact: true }).selectOption('gpt-fake');
  await expect(page.getByRole('note', { name: 'What these limits mean for Codex' })).toBeVisible();
  await page.getByLabel('Filesystem access').selectOption('readwrite');
  await page.getByLabel('Shell access').check();
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'profile-form.png') });
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId(/^profile-row-/)).toContainText('Codex');
});

test('from a plain browser the setup is shown but not offered', async ({ page }) => {
  await openConnections(page);
  await page.getByText('ChatGPT', { exact: true }).click();
  const setup = page.getByTestId('codex-setup');
  await expect(setup.getByText(/only in the OtherBench desktop app/).first()).toBeVisible();
  await expect(setup.getByRole('button')).toHaveCount(0);
});

const send = async (page: Page, text: string): Promise<void> => {
  const box = page.getByRole('textbox', { name: /message/i });
  await box.fill(text);
  await box.press('Enter');
};
const choose = async (page: Page, from: string, to: string): Promise<void> => {
  await page.getByRole('button', { name: new RegExp(`^${from} · `) }).click();
  await page.getByRole('option', { name: new RegExp(`^${to} `) }).click();
};

test('one chat goes from Claude to Codex and back, each told what the other did', async ({ page }) => {
  test.setTimeout(120_000);
  const endpoint = await api('POST', '/connections', { name: 'Claude', kind: 'claude_code', baseUrl: `http://127.0.0.1:${(anthropic.address() as AddressInfo).port}` });
  const claude = await api('POST', '/profiles', { name: 'Claude', connectionId: endpoint.id, modelId: 'claude-fake', toolPolicy: { fs: 'read', shell: false, mcpServerIds: [], approvalMode: 'always_ask' } });
  const chat = await api('POST', '/chats', { title: 'There and back', profileId: claude.id, workspaceRoot: work });
  await page.goto(URL_HERE);
  await page.getByText('There and back').first().click();
  const thread = page.getByTestId('thread-scroll');

  await send(page, 'Say heron');
  await expect(thread.getByText('Claude answered: Say heron')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByLabel('streaming')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Plan mode' })).toBeVisible();

  await choose(page, 'Claude', 'Codex');
  await expect(page.getByRole('button', { name: 'Plan mode' })).toHaveCount(0);
  await send(page, 'Say otter');
  await expect(thread.getByText('Codex answered: Say otter')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByLabel('streaming')).toHaveCount(0);
  const asked = JSON.stringify(readFakeCodex(log).flatMap((n) => (n.request && ['thread/inject_items', 'turn/start'].includes(n.request.method) ? [n.request.params] : [])));
  expect(asked).toContain('Say heron');
  expect(asked).toContain('Claude answered: Say heron');

  await choose(page, 'Codex', 'Claude');
  await send(page, 'Say badger');
  await expect(thread.getByText('Claude answered: Say badger')).toBeVisible({ timeout: 60_000 });
  const last = toClaude.findLast((messages) => messages.includes('Say badger'))!;
  expect(last).toContain('Say heron');
  expect(last).toContain('Codex answered: Say otter');
  expect(chat.id).toBeTruthy();
});

test('a command Codex wants to run asks first, and does not run when it is refused', async ({ page }) => {
  const codex = (await api<{ id: string; name: string }[]>('GET', '/profiles')).find((p) => p.name === 'Codex')!;
  await api('POST', '/chats', { title: 'A command', profileId: codex.id, workspaceRoot: work, autoMode: false });
  await page.goto(URL_HERE);
  await page.getByText('A command').first().click();
  await send(page, '#run Set-Content -Path made.txt -Value hello');
  const card = page.locator('[data-testid^="approval-prompt-"]');
  await expect(card).toContainText('Set-Content -Path made.txt -Value hello', { timeout: 30_000 });
  await card.getByRole('button', { name: 'Deny' }).click();
  await expect(page.getByTestId('thread-scroll').getByText(/^Codex was refused:/)).toBeVisible({ timeout: 30_000 });
  expect(existsSync(join(work, 'made.txt'))).toBe(false);
  expect(readFakeCodex(log).flatMap((n) => (n.hook ? [n.hook.deny !== null] : []))).toEqual([true]);
});

/** States that can't be had without OpenAI or a download, answered here. */
test('the Settings screen in each of its states fits a desktop and a phone', async ({ page }) => {
  test.setTimeout(90_000);
  const [connection] = (await api<{ id: string; kind: string }[]>('GET', '/connections')).filter((c) => c.kind === 'codex');
  // The connection of the first test has a key. Each state is one the server can answer: with a key it is never "not signed in".
  await api('PATCH', `/connections/${connection!.id}`, { apiKey: null });
  const missing: CodexInstallView = { version: '0.180.0', downloadMb: 173, unpackedMb: 492, licence: 'Apache-2.0', folder: null, triedFolder: null, install: { state: 'missing' }, lastFailure: null, canChange: true };
  const ready: CodexInstallView = { ...missing, folder: 'E:\\Codex', install: { state: 'ready', exe: 'E:\\Codex\\codex-0.180.0\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe' } };
  const failure = 'The download stopped arriving, so it was given up. Try again.';
  const signIn: CodexSignInView = { account: { via: 'none' }, waiting: false, problem: null, canChange: true };
  const states: Record<string, [install: CodexInstallView, signIn: CodexSignInView, shown: string | RegExp]> = {
    'not-installed-no-folder': [missing, signIn, /Choose a folder with about 700 MB free/],
    'not-installed': [{ ...missing, folder: 'E:\\Codex' }, signIn, /173 MB to download, 492 MB on disk/],
    installing: [{ ...missing, triedFolder: 'E:\\Codex', install: { state: 'installing', percent: 42 } }, signIn, /Downloading and unpacking/],
    'signed-out': [ready, signIn, 'Not signed in.'],
    'signing-in': [ready, { ...signIn, waiting: true }, /Finish the sign-in/],
    'signed-in': [ready, { ...signIn, account: { via: 'plan', email: 'you@example.com' } }, /Signed in with ChatGPT as you@example\.com/],
    problem: [
      { ...missing, triedFolder: 'E:\\Codex', install: { state: 'failed', reason: failure }, lastFailure: failure },
      { ...signIn, problem: "OpenAI didn't allow the use of your ChatGPT plan. Your plan or your workspace may not include it. You can use an API key instead." },
      /didn't allow the use/,
    ],
  };
  let now = states['not-installed']!;
  await page.route('**/api/codex/**', (route) => route.fulfill({ json: route.request().url().includes('/install') ? now[0] : now[1] }));
  for (const [width, height] of [[1280, 1000], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    for (const [name, state] of Object.entries(states)) {
      now = state;
      await openConnections(page);
      await page.getByTestId(`connection-row-${connection!.id}`).click();
      const setup = page.getByTestId('codex-setup');
      await expect(setup.getByText(state[2])).toBeVisible();
      // Nothing wider than the screen it is on.
      const box = (await setup.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(await setup.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}-${width}.png`) });
    }
  }
});

test('Codex can be set up by keyboard', async ({ page }) => {
  const installed: CodexInstallView = { version: '0.180.0', downloadMb: 173, unpackedMb: 492, licence: 'Apache-2.0', folder: 'E:\\Codex', triedFolder: null, install: { state: 'ready', exe: 'E:\\Codex\\codex-0.180.0\\codex.exe' }, lastFailure: null, canChange: true };
  const signedIn: CodexSignInView = { account: { via: 'plan', email: 'you@example.com' }, waiting: false, problem: null, canChange: true };
  await page.route('**/api/codex/**', (route) => route.fulfill({ json: route.request().url().includes('/install') ? installed : signedIn }));
  await openConnections(page);
  await page.getByTestId(/^connection-row-/).filter({ hasText: 'ChatGPT' }).press('Enter');
  await page.getByRole('button', { name: 'Remove Codex' }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeFocused();
});
