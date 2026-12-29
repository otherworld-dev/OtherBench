import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * A project's own command with a model that isn't Claude: refused until it is allowed, then picked from the / menu,
 * sent as its text and shown as it was typed.
 */
/** Pictures for a report, when asked for. */
const shot = async (page: Page, name: string): Promise<void> => {
  const folder = process.env['OTHERBENCH_E2E_SHOTS'];
  if (folder) await page.screenshot({ path: `${folder}/${name}.png` });
};
let folder: string;
test.beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'otherbench-e2e-commands-'));
  mkdirSync(join(folder, '.agents', 'commands'), { recursive: true });
  writeFileSync(join(folder, '.agents', 'commands', 'ship.md'), '---\ndescription: Ship a version\nargument-hint: "[version]"\n---\nCheck $ARGUMENTS, then ship it.\n');
});
test.afterEach(() => rmSync(folder, { recursive: true, force: true }));

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test.describe(size, () => {
    test.use({ viewport });

    test("a project's command is allowed, picked, sent and folded", async ({ page, request }) => {
      const suffix = randomUUID().slice(0, 8);
      const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } });
      const profile = await request.post(`${BASE_URL}/api/profiles`, { data: { name: `Commands ${suffix}`, connectionId: (await conn.json()).id, modelId: 'mock-standard' } });
      const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: `Commands ${suffix}`, profileId: (await profile.json()).id, workspaceRoot: folder } });
      const { id } = (await chat.json()) as { id: string };

      // As in the desktop app's window (skills.spec.ts).
      await page.route('**/api/library/**', async (route) => route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), origin: BASE_URL } }) }));
      await page.goto('/');
      if (size === 'phone') await page.getByRole('button', { name: 'Open the sidebar' }).click();
      await page.getByTestId(`chat-row-${id}`).locator('[data-row-main]').click();
      const box = page.getByRole('textbox', { name: /message/i });
      const line = page.getByTestId('project-skills-line');
      await expect(line).toContainText('This project has a command that waits for you to allow it.');
      await shot(page, `project-line-${size}`);
      await box.fill('/ship v1');
      await box.press('Enter');
      await expect(page.getByRole('alert').filter({ hasText: "This project's /ship isn't allowed yet." })).toBeVisible();
      await expect(box).toHaveValue('/ship v1');

      await line.getByRole('button', { name: 'Look at it' }).click();
      await page.getByRole('dialog', { name: "This project's commands" }).getByRole('button', { name: 'Allow this command' }).click();
      await expect(line).toHaveCount(0);

      await box.fill('/');
      const option = page.getByRole('listbox', { name: 'Commands' }).getByRole('option');
      await expect(option).toHaveCount(1);
      await expect(option).toContainText('Ship a version');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await box.press('Enter');
      await expect(box).toHaveValue('/ship ');
      await box.pressSequentially('v1');
      await box.press('Enter');

      const thread = page.getByTestId('thread-scroll');
      const sent = thread.locator('details').filter({ hasText: 'What was sent' });
      await expect(thread.getByText('/ship v1', { exact: true })).toBeVisible();
      await expect(sent.getByText('Check v1, then ship it.')).toBeHidden();
      await sent.getByText('What was sent').click();
      await expect(sent.getByText('Check v1, then ship it.')).toBeVisible();
      await expect(page.getByText('[Command')).toHaveCount(0);

      // Its file goes: the edit box says that it would be sent as plain text.
      rmSync(join(folder, '.agents', 'commands', 'ship.md'));
      const mine = page.locator('[id^="msg-"]').filter({ hasText: '/ship v1' }).first();
      await mine.hover();
      await mine.getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(page.getByTestId('edit-profile-note')).toContainText('/ship is no longer a command here.');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await shot(page, `edit-note-${size}`);
      await page.getByRole('button', { name: 'Cancel' }).click();

      if (size === 'phone') await page.getByRole('button', { name: 'Open the sidebar' }).click();
      await page.getByRole('button', { name: 'Settings' }).click();
      await page.getByRole('tab', { name: 'Commands', exact: true }).click();
      const allowed = page.getByRole('button', { name: `Take back ${folder}` });
      await allowed.scrollIntoViewIfNeeded();
      await shot(page, `allowed-projects-commands-${size}`);
      await allowed.click();
      await expect(allowed).toHaveCount(0);
    });
  });
}
