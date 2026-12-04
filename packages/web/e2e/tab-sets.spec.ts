import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * Tab sets (spec docs/superpowers/specs/2026-12-02-tab-sets-design.md): a set takes a Chat and a Code chat through +,
 * stays put as its tabs are clicked, swaps the right column with the tab, and comes back after a reload.
 */
test('a tab set mixes Chat and Code chats, and Chat and Code stay as they were', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const app = (await (await request.post(`${BASE_URL}/api/apps`, { data: { name: `Set App ${suffix}`, workspacePath: process.cwd(), githubRepo: null } })).json()) as { id: string };
  const conn = (await (await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } })).json()) as { id: string };
  const profile = (await (await request.post(`${BASE_URL}/api/profiles`, { data: { name: `Sets ${suffix}`, connectionId: conn.id, modelId: 'mock-standard' } })).json()) as { id: string };
  const make = async (title: string, appId?: string): Promise<string> => {
    const res = await request.post(`${BASE_URL}/api/chats`, { data: { profileId: profile.id, title, ...(appId ? { appId } : {}) } });
    expect(res.ok()).toBeTruthy();
    return ((await res.json()) as { id: string }).id;
  };
  const code = await make(`Codeside ${suffix}`, app.id);
  const plain = await make(`Plainside ${suffix}`);

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  const modes = page.getByTestId('mode-switch');
  await modes.getByRole('button', { name: 'Sets' }).click();
  await expect(page.getByTestId('sets-list')).toContainText('Set 1');

  // + adds a chat from either mode.
  for (const word of ['codeside', 'plainside']) {
    await page.getByRole('button', { name: 'Add a chat to this set' }).click();
    await page.keyboard.type(`${word} ${suffix}`);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByTestId(`tab-${code}`)).toBeVisible();
  await expect(page.getByTestId(`tab-${plain}`)).toBeVisible();
  await expect(page.getByTestId(`set-member-${code}`)).toContainText(`Set App ${suffix}`);

  // Clicking a tab stays in the set, and the right column follows it.
  await page.getByTestId(`tab-${code}`).getByRole('tab').click();
  await expect(modes.getByRole('button', { name: 'Sets' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('tab', { name: 'Issues' })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('set-code.png') });
  await page.getByTestId(`set-member-${plain}`).click();
  await expect(modes.getByRole('button', { name: 'Sets' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('tab', { name: 'Issues' })).toHaveCount(0);

  // Closing a tab can be undone.
  await page.getByRole('button', { name: `Close tab Codeside ${suffix}` }).click();
  await expect(page.getByTestId(`tab-${code}`)).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId(`tab-${code}`)).toBeVisible();

  // Rename, then a reload comes back to it.
  await page.getByRole('button', { name: 'Actions for Set 1' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await page.getByRole('textbox', { name: 'Set name' }).fill(`Mix ${suffix}`);
  await page.keyboard.press('Enter');
  await page.reload();
  await expect(page.getByTestId('sets-list')).toContainText(`Mix ${suffix}`);
  await expect(page.getByTestId(`tab-${code}`)).toBeVisible();
  await expect(page.getByTestId(`tab-${plain}`)).toBeVisible();

  // Chat and Code have none of its tabs.
  for (const mode of ['Chat', 'Code']) {
    await modes.getByRole('button', { name: mode }).click();
    await expect(page.getByTestId(`tab-${code}`)).toHaveCount(0);
    await expect(page.getByTestId(`tab-${plain}`)).toHaveCount(0);
  }

  // From Chat, Add to set… makes a second set without leaving, then the tabs are saved as a third.
  await modes.getByRole('button', { name: 'Chat' }).click();
  await page.getByTestId(`chat-row-${plain}`).click();
  await page.getByTestId(`chat-row-${plain}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Add to set…' }).click();
  await expect(page.getByRole('menuitem', { name: `Mix ${suffix} (already in)` })).toBeDisabled();
  await page.getByRole('menuitem', { name: 'New set' }).click();
  await expect(page.getByText('Added to Set 1.')).toBeVisible();
  await expect(modes.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId(`chat-row-${plain}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open in new tab' }).click();
  await page.getByTestId(`tab-${plain}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Save these tabs as a set' }).click();
  await page.getByRole('textbox', { name: 'Set name' }).fill(`Saved ${suffix}`);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('sets-list')).toContainText(`Saved ${suffix}`);
  await expect(page.getByTestId(`set-member-${plain}`)).toBeVisible();

  // Dragged with the mouse, Saved goes above Mix, and a search result joins the open set.
  const heading = (name: string) => page.getByTestId('sets-list').getByRole('button', { name, exact: true });
  await heading(`Saved ${suffix}`).dragTo(heading(`Mix ${suffix}`), { targetPosition: { x: 20, y: 3 } });
  await expect(page.getByTestId('sets-list').locator('[data-set-row]').first()).toContainText(`Saved ${suffix}`);
  const search = page.getByRole('searchbox', { name: 'Search chats' });
  await search.fill(`Codeside ${suffix}`);
  await page.getByTestId(`chat-row-${code}`).click();
  await expect(modes.getByRole('button', { name: 'Sets' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId(`tab-${code}`)).toBeVisible();
  await search.fill('');
  await expect(page.getByTestId(`set-member-${code}`)).toBeVisible();

  // All four buttons can be read at the narrowest sidebar.
  await page.evaluate(() => window.localStorage.setItem('otherbench.sidebarWidth', '12.5'));
  await page.reload();
  await page.screenshot({ path: test.info().outputPath('narrow.png'), clip: { x: 0, y: 0, width: 400, height: 300 } });
  for (const name of ['Chat', 'Code', 'Sets']) {
    const fits = await modes.getByRole('button', { name }).locator('span').first().evaluate((el) => {
      // The text's own width: scrollWidth rounds, and misses a clip of under a pixel that still draws an ellipsis.
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().width <= el.getBoundingClientRect().width;
    });
    expect(fits, name).toBe(true);
  }
});
