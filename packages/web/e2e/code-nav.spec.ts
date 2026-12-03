import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * Code mode navigation (spec docs/superpowers/specs/2026-12-01-code-nav-design.md): with the apps-only sidebar on
 * (playwright.config.ts switches it off for the other specs), an app's line pops its chats out beside the list,
 * a picked chat opens as a tab, the chat's header shows App › Title, and Ctrl+K finds a chat by name.
 *
 * The app and its chats are made through the API, as the native folder picker can't be driven.
 */
test('apps-only sidebar, pop-out, breadcrumb, quick find and the tab menu',async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const name = `Nav App ${suffix}`;
  const created = await request.post(`${BASE_URL}/api/apps`, { data: { name, workspacePath: process.cwd(), githubRepo: null } });
  expect(created.ok()).toBeTruthy();
  const appId = (await created.json()).id as string;
  expect((await request.patch(`${BASE_URL}/api/apps/${appId}`, { data: { open: true } })).ok()).toBeTruthy();
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } });
  const { id: connectionId } = (await conn.json()) as { id: string };
  const profile = (await (await request.post(`${BASE_URL}/api/profiles`, { data: { name: `Nav ${suffix}`, connectionId, modelId: 'mock-standard' } })).json()) as { id: string };
  const titles = [`Webhook retries ${suffix}`, `Landing copy ${suffix}`];
  const chatIds: string[] = [];
  for (const title of titles) {
    const chat = await request.post(`${BASE_URL}/api/chats`, { data: { appId, profileId: profile.id, title } });
    expect(chat.ok()).toBeTruthy();
    chatIds.push(((await chat.json()) as { id: string }).id);
  }

  await page.addInitScript(() => window.localStorage.setItem('otherbench.codeAppsOnly', 'true'));
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Chats' });
  await nav.getByTestId('mode-switch').getByRole('button', { name: 'Code' }).click();

  // One line for the app, no chat rows under it.
  await expect(nav.getByTestId(`group-heading-${appId}`)).toBeVisible();
  await expect(nav.getByTestId(`chat-row-${chatIds[0]}`)).toHaveCount(0);

  // Its line pops the chats out; the filter narrows them; picking one opens it as a tab.
  await nav.getByTestId(`group-heading-${appId}`).getByRole('button', { name: new RegExp(`^${name}`) }).click();
  const popout = page.getByRole('dialog', { name: `${name} chats` });
  await expect(popout).toBeVisible();
  await popout.getByRole('searchbox', { name: `Find in ${name}` }).fill('landing');
  await expect(popout.getByTestId(`chat-row-${chatIds[0]}`)).toHaveCount(0);
  await popout.getByText(titles[1]!).click();
  await expect(popout).toHaveCount(0);
  await expect(page.getByTestId(`tab-${chatIds[1]}`)).toBeVisible();

  // The header says where the chat lives, and its menu lists the app's other chats.
  const crumb = page.getByRole('navigation', { name: 'Breadcrumb' }).filter({ hasText: titles[1]! });
  await expect(crumb).toContainText(name);
  await crumb.getByRole('button', { name: new RegExp(titles[1]!) }).click();
  await expect(page.getByRole('menuitemradio', { name: titles[0] })).toBeVisible();
  await page.keyboard.press('Escape');

  // Ctrl+K finds the other chat by a word of its title and opens it as a tab too.
  await page.keyboard.press('Control+k');
  const find = page.getByRole('dialog', { name: 'Quick find' });
  await expect(find).toBeVisible();
  await page.keyboard.type(`webhook ${suffix}`);
  await page.keyboard.press('Enter');
  await expect(find).toHaveCount(0);
  await expect(page.getByTestId(`tab-${chatIds[0]}`)).toBeVisible();
  await expect(page.getByTestId(`tab-${chatIds[1]}`)).toBeVisible();

  // A right-click on a tab opens that chat's menu, with the tab's own actions on top; Rename edits in the tab.
  await page.getByTestId(`tab-${chatIds[0]}`).click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Chat actions' });
  await expect(menu.getByRole('menuitem', { name: 'Close tab' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Archive' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Rename' }).click();
  const field = page.getByTestId(`tab-${chatIds[0]}`).getByRole('textbox', { name: 'Chat title' });
  await field.fill(`Renamed ${suffix}`);
  await field.press('Enter');
  await expect(page.getByTestId(`tab-${chatIds[0]}`)).toContainText(`Renamed ${suffix}`);
  await page.getByTestId(`tab-${chatIds[0]}`).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Close other tabs' }).click();
  await expect(page.getByTestId(`tab-${chatIds[1]}`)).toHaveCount(0);
  await expect(page.getByTestId(`tab-${chatIds[0]}`)).toBeVisible();

  // A new chat in the app is a tab beside the ones already open.
  await nav.getByTestId(`group-heading-${appId}`).getByRole('button', { name: new RegExp(`^${name}`) }).click();
  await popout.getByRole('button', { name: `New chat in ${name}` }).click();
  await expect(popout).toHaveCount(0);
  await expect(page.getByTestId('tab-bar').getByRole('tab', { name: 'New chat' })).toBeVisible();
  await expect(page.getByTestId(`tab-${chatIds[0]}`)).toBeVisible();
});
