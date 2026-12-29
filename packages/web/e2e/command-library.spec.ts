import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * Settings > Commands: a command is added, changed and deleted, and unsaved text isn't lost by an accidental close; and
 * one a model proposes is saved only by the click on its card.
 */
const noSideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
/** As in the desktop app's window (skills.spec.ts). */
const asDesktop = (page: Page): Promise<void> =>
  page.route('**/api/library/**', async (route) => route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), origin: BASE_URL } }) })).then(() => undefined);
/** Pictures for a report, when asked for. */
const shot = async (page: Page, name: string): Promise<void> => {
  const folder = process.env['OTHERBENCH_E2E_SHOTS'];
  if (folder) await page.screenshot({ path: `${folder}/${name}.png` });
};

// The library is the whole run's: what is left in it would be in every other spec's / menu.
test.afterEach(async ({ request }) => {
  const headers = { Origin: BASE_URL };
  const { commands } = (await (await request.get(`${BASE_URL}/api/library/commands`)).json()) as { commands: { name: string; version: string }[] };
  for (const { name, version } of commands) await request.delete(`${BASE_URL}/api/library/commands/${name}?version=${version}`, { headers });
});

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test.describe(size, () => {
    test.use({ viewport });

    test('a command is added, changed and deleted', async ({ page }) => {
      const name = `notes-${randomUUID().slice(0, 8)}`;
      await asDesktop(page);
      await page.goto('/');
      if (size === 'phone') await page.getByRole('button', { name: 'Open the sidebar' }).click();
      await page.getByRole('button', { name: 'Settings' }).click();
      await page.getByRole('tab', { name: 'Commands' }).click();

      await page.getByRole('button', { name: 'Add a command' }).click();
      const form = page.getByTestId('command-form');
      await expect(form.getByRole('textbox', { name: 'Name' })).toBeFocused();
      await form.getByRole('textbox', { name: 'Name' }).fill(name);
      await form.getByRole('textbox', { name: 'Description' }).fill('Write release notes from the commits');
      await form.getByRole('textbox', { name: 'Argument hint' }).fill('[version]');
      await form.getByRole('textbox', { name: 'Instructions' }).fill('Write release notes for $ARGUMENTS.\n\nLeave out anything only a developer would notice.');
      await form.getByText('What is sent').click();
      await form.getByRole('textbox', { name: 'Try it with' }).fill('v1.2');
      await expect(form.getByTestId('command-preview')).toHaveText(`[Command /${name}]\nWrite release notes for v1.2.\n\nLeave out anything only a developer would notice.`);
      expect(await noSideways(page)).toBe(true);
      await shot(page, `commands-form-${size}`);

      await page.keyboard.press('Escape');
      const question = page.getByRole('alertdialog', { name: 'Discard changes?' });
      await question.getByRole('button', { name: 'Cancel' }).click();
      await expect(form.getByRole('textbox', { name: 'Try it with' })).toBeFocused();
      await form.getByRole('textbox', { name: 'Description' }).press('Enter');
      await expect(page.getByRole('button', { name: 'Add a command' })).toBeFocused();
      const row = page.getByTestId(`command-${name}`);
      await expect(row).toContainText('[version]');
      await row.getByRole('button', { name: `View /${name}` }).click();
      await expect(row.getByRole('region')).toContainText('Leave out anything');
      expect(await noSideways(page)).toBe(true);
      await shot(page, `commands-page-${size}`);

      await row.getByRole('button', { name: `Edit /${name}` }).click();
      await form.getByRole('textbox', { name: 'Instructions' }).fill('Shorter.');
      await form.getByRole('button', { name: 'Save' }).click();
      await expect(row.getByRole('button', { name: `Edit /${name}` })).toBeFocused();

      await row.getByRole('button', { name: `Delete /${name}` }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
      await expect(row).toHaveCount(0);
      await expect(page.getByTestId('commands-said')).toContainText('Its file is now');
    });

    test('a proposed command is saved by its card alone, and then works', async ({ page, request }) => {
      const suffix = randomUUID().slice(0, 8);
      const name = `ship-${suffix}`;
      const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } });
      const profile = await request.post(`${BASE_URL}/api/profiles`, { data: { name: `Proposes ${suffix}`, connectionId: (await conn.json()).id, modelId: 'mock-standard' } });
      const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: `Proposal ${suffix}`, profileId: (await profile.json()).id } });
      const { id } = (await chat.json()) as { id: string };
      const names = async (): Promise<string[]> => ((await (await request.get(`${BASE_URL}/api/library/commands`)).json()) as { commands: { name: string }[] }).commands.map((one) => one.name);

      await page.goto('/');
      if (size === 'phone') await page.getByRole('button', { name: 'Open the sidebar' }).click();
      await page.getByTestId(`chat-row-${id}`).locator('[data-row-main]').click();
      const box = page.getByRole('textbox', { name: /message/i });
      const card = page.getByRole('group', { name: /proposed command$/ });
      await box.fill(`#propose-command ${name}`);
      await box.press('Enter');
      await expect(card).toContainText(`/${name}`);
      await expect(card.getByRole('region')).toContainText('Leave out anything only a developer would notice.');
      expect(await noSideways(page)).toBe(true);
      await shot(page, `command-card-${size}`);
      expect(await names()).not.toContain(name);
      await card.getByRole('button', { name: 'Not now' }).click();
      await expect(page.getByText(/The command was not saved/)).toBeVisible();
      expect(await names()).not.toContain(name);

      await box.fill(`#propose-command ${name}`);
      await box.press('Enter');
      await card.getByRole('button', { name: 'Save' }).click();
      await expect(page.getByText(/The command was saved/)).toBeVisible();
      expect(await names()).toContain(name);
      await box.fill(`/${name.slice(0, 7)}`);
      await expect(page.getByRole('listbox', { name: 'Commands' }).getByRole('option').filter({ hasText: name })).toBeVisible();
    });
  });
}
