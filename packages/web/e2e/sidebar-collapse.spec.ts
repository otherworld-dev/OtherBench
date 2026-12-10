import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * The sidebar folds to a slim strip and back (button or Ctrl+B), stays folded over a reload, and while folded a tab's
 * right-click menu still shows: the hidden list draws it.
 */
test('folds the sidebar to a strip, keeps the tab menu working, and brings it back', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } });
  const { id: connectionId } = (await conn.json()) as { id: string };
  const profile = (await (await request.post(`${BASE_URL}/api/profiles`, { data: { name: `Fold ${suffix}`, connectionId, modelId: 'mock-standard' } })).json()) as { id: string };
  const chat = (await (await request.post(`${BASE_URL}/api/chats`, { data: { profileId: profile.id, title: `Folded ${suffix}` } })).json()) as { id: string };

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Chats', exact: true });
  await nav.getByTestId(`chat-row-${chat.id}`).locator('[data-row-main]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open in new tab' }).click();
  const tab = page.getByTestId(`tab-${chat.id}`);
  await expect(tab).toBeVisible();

  await nav.getByRole('button', { name: 'Collapse sidebar' }).click();
  const strip = page.getByTestId('sidebar-strip');
  await expect(strip).toBeVisible();
  await expect(nav).toBeHidden();
  expect((await strip.boundingBox())!.width).toBeLessThan(48);

  // The tab's menu still opens, and works.
  await tab.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Chat actions' });
  await expect(menu.getByRole('menuitem', { name: 'Archive' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // Settings is still on the strip.
  await expect(strip.getByRole('button', { name: 'Settings' })).toBeVisible();

  await page.reload();
  await expect(page.getByTestId('sidebar-strip')).toBeVisible();

  await page.locator('body').click();
  await page.keyboard.press('Control+b');
  await expect(nav).toBeVisible();
  await expect(page.getByTestId('sidebar-strip')).toHaveCount(0);
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();
  await page.getByRole('button', { name: 'Expand sidebar' }).click();
  await expect(nav).toBeVisible();
});
