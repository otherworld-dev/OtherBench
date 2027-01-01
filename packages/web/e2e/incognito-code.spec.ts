import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/** An incognito chat in an app (docs/features/incognito-chat.md): started from the app's home, answered by the mock, and still one after a reload. */
let folder: string;
test.beforeEach(() => {
  folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-e2e-incognito-')));
  writeFileSync(join(folder, 'CLAUDE.md'), '# Notes\n');
});
test.afterEach(() => {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* best-effort cleanup */
  }
});

test("an app's incognito chat runs, and is still marked after a reload", async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const made = async (path: string, data: object): Promise<string> => {
    const res = await request.post(`${BASE_URL}/api/${path}`, { data });
    expect(res.ok()).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  };
  const connectionId = await made('connections', { name: `Mock ${suffix}`, kind: 'mock' });
  const defaultProfileId = await made('profiles', { name: `Incognito Profile ${suffix}`, connectionId, modelId: 'mock-standard', isDefault: true });
  const name = `Incognito App ${suffix}`;
  const appId = await made('apps', { name, workspacePath: folder, githubRepo: null, defaultProfileId });

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Chats' });
  await nav.getByTestId('mode-switch').getByRole('button', { name: 'Code' }).click();
  await nav.getByTestId(`group-heading-${appId}`).getByRole('button', { name: new RegExp(`^${name}`) }).click();
  await page.getByTestId('app-home').getByRole('button', { name: `New incognito chat in ${name}` }).click();

  const banner = page.getByTestId('incognito-banner');
  await expect(banner).toContainText("This chat can work on the app's code");
  const textbox = page.getByRole('textbox', { name: /message/i });
  await textbox.fill('Hello from an incognito chat');
  await textbox.press('Enter');
  const thread = page.getByTestId('thread-scroll');
  await expect(thread.getByText(/Here is a mock reply from OtherBench/)).toBeVisible();
  await expect(page.getByLabel('streaming')).toHaveCount(0);

  await page.reload();
  await expect(thread.getByText('Hello from an incognito chat')).toBeVisible();
  await expect(banner).toBeVisible();
  await expect(page.getByTestId('incognito-marker').first()).toBeVisible();
});
