import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * Each pane has its own strip of tabs, and a tab's menu moves it to the pane beside it
 * (spec 2026-12-10-pane-tabs-design). Seeds a keyless mock profile and two chats through the real API.
 */
test.beforeEach(async ({ request }) => {
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: 'Mock', kind: 'mock' } });
  expect(conn.ok()).toBeTruthy();
  const { id: connectionId } = await conn.json();
  const profile = await request.post(`${BASE_URL}/api/profiles`, {
    data: { name: 'Mock Profile', connectionId, modelId: 'mock-standard', isDefault: true },
  });
  expect(profile.ok()).toBeTruthy();
});

async function chooseLayout(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Layout: / }).click();
  await page.getByRole('menuitemradio', { name }).click();
}

/** The titles of the tabs in `strip`. */
function stripTabs(page: Page, strip: string) {
  return page.getByTestId(strip).getByRole('tab');
}

test('a tab moves right into its own pane and back left, each pane with its own strip of tabs', async ({ page, request }) => {
  const run = randomUUID().slice(0, 8);
  const profiles = (await (await request.get(`${BASE_URL}/api/profiles`)).json()) as { id: string }[];
  const make = async (title: string): Promise<string> =>
    ((await (await request.post(`${BASE_URL}/api/chats`, { data: { profileId: profiles[0]!.id, title } })).json()) as { id: string }).id;
  const a = await make(`Left ${run}`);
  const b = await make(`Right ${run}`);

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Chats' });
  for (const id of [a, b]) {
    await nav.getByTestId(`chat-row-${id}`).locator('[data-row-main]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open in new tab' }).click();
  }
  // Both in one pane, under the one strip.
  await chooseLayout(page, 'One chat');
  await expect(stripTabs(page, 'tab-bar')).toHaveCount(2);

  // Move right splits the chat area: the tab goes over to its own pane, with its own strip.
  await page.getByTestId(`tab-${b}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move right' }).click();
  await expect(page.getByRole('button', { name: 'Layout: Two side by side' })).toBeVisible();
  await expect(page.getByTestId('tab-bar')).toHaveCount(0);
  await expect(stripTabs(page, 'tab-bar-0')).toHaveCount(1);
  await expect(stripTabs(page, 'tab-bar-0').first()).toContainText(`Left ${run}`);
  await expect(stripTabs(page, 'tab-bar-1')).toHaveCount(1);
  await expect(stripTabs(page, 'tab-bar-1').first()).toContainText(`Right ${run}`);
  const main = page.getByRole('main');
  await expect(main.getByTestId('pane-1')).toHaveAttribute('data-focused', 'true');

  // And back: the right pane is left empty, the left one shows the tab that came back.
  await page.getByTestId(`tab-${b}`).click({ button: 'right' });
  await expect(page.getByRole('menuitem', { name: 'Move right' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Move left' }).click();
  await expect(stripTabs(page, 'tab-bar-0')).toHaveCount(2);
  await expect(stripTabs(page, 'tab-bar-1')).toHaveCount(0);
  await expect(main.getByTestId('pane-0')).toHaveAttribute('data-focused', 'true');

  // Survives a reload.
  await page.reload();
  await expect(stripTabs(page, 'tab-bar-0')).toHaveCount(2);

  // Back to one chat with no tabs for whatever runs next in this browser.
  await chooseLayout(page, 'One chat');
  await page.getByRole('button', { name: `Close tab Left ${run}` }).click();
  await page.getByRole('button', { name: `Close tab Right ${run}` }).click();
});
