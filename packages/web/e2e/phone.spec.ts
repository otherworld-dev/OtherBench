import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * The phone layout (App.tsx's data-phone, below 640px) at an iPhone's
 * 390x844: the sidebar as a drawer, a chat full width, an approval card
 * answered with a tap, the chat's status word in the drawer, and Settings. At each step nothing
 * may stick out sideways: the page can't scroll sideways and no element runs
 * past the screen's edge unless it sits in a box that scrolls sideways by
 * itself (a code block, the Settings tabs). A full-page screenshot backs that
 * up: it is exactly as wide as the screen.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

let workspaceRoot: string;

test.beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'otherbench-e2e-phone-'));
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'PHONE LAYOUT CHECK PASSED');
});

// Not rmSync: its retries don't help on a folder a process still stands in.
test.afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function seed(request: import('@playwright/test').APIRequestContext, chatTitle: string): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Phone mock ${suffix}`, kind: 'mock' } });
  expect(conn.ok()).toBeTruthy();
  const profile = await request.post(`${BASE_URL}/api/profiles`, {
    data: {
      name: `Phone ${suffix}`,
      connectionId: (await conn.json()).id,
      modelId: 'mock-standard',
      isDefault: true,
      toolPolicy: { fs: 'readwrite', shell: false, mcpServerIds: [], approvalMode: 'always_ask' },
    },
  });
  expect(profile.ok()).toBeTruthy();
  const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: chatTitle, profileId: (await profile.json()).id, workspaceRoot } });
  expect(chat.ok()).toBeTruthy();
}

/** What sticks out past the screen's right or left edge, outside any box that scrolls sideways. */
async function expectNoSidewaysOverflow(page: Page, step: string): Promise<void> {
  const found = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const bad: string[] = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right <= vw + 1 && r.left >= -1) continue;
      let p = el.parentElement;
      let scrolls = false;
      while (p) {
        const o = getComputedStyle(p).overflowX;
        if (o === 'auto' || o === 'scroll') {
          scrolls = true;
          break;
        }
        p = p.parentElement;
      }
      if (!scrolls) bad.push(`${el.tagName.toLowerCase()}[${el.getAttribute('data-testid') ?? ''}] ${Math.round(r.left)}..${Math.round(r.right)}`);
    }
    return { vw, scrollWidth: document.documentElement.scrollWidth, bodyScrollWidth: document.body.scrollWidth, bad: bad.slice(0, 10) };
  });
  expect(found.vw, step).toBe(390);
  expect(found.scrollWidth, step).toBe(390);
  expect(found.bodyScrollWidth, step).toBeLessThanOrEqual(390);
  expect(found.bad, step).toEqual([]);
  // A full-page screenshot is as wide as everything that can be scrolled to: exactly the screen.
  const png = await page.screenshot({ fullPage: true });
  expect(png.readUInt32BE(16), `${step}: screenshot width`).toBe(390);
}

test('a phone: open a chat from the drawer, answer its approval card, see it marked in the drawer, reach Settings', async ({ page, request }) => {
  const chatTitle = `Phone layout ${randomUUID().slice(0, 8)}`;
  await seed(request, chatTitle);

  await page.goto('/');
  await expect(page.getByTestId('phone-menu')).toBeVisible();
  const drawer = page.getByTestId('sidebar-drawer');
  await expect(drawer).toBeHidden();
  await expectNoSidewaysOverflow(page, 'start');

  // The sidebar is a drawer: open it, pick the chat, and it gets out of the way.
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await expect(drawer).toBeVisible();
  await expectNoSidewaysOverflow(page, 'drawer');
  await drawer.getByRole('button', { name: chatTitle }).first().tap();
  await expect(drawer).toBeHidden();

  // The thread and the composer take the whole width.
  const composer = page.getByRole('textbox', { name: /message/i });
  await expect(composer).toBeVisible();
  const box = await composer.boundingBox();
  expect(box!.width).toBeGreaterThan(300);

  await composer.fill('#tool notes.txt');
  await composer.press('Enter');
  const card = page.locator('[data-testid^="approval-prompt-"]');
  await expect(card).toBeVisible();
  await expectNoSidewaysOverflow(page, 'approval card');
  // Thumb-sized: at least 44px tall.
  const allow = card.getByRole('button', { name: 'Allow once' });
  expect((await allow.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // Waiting on the user: the bar's count says so.
  await expect(page.getByTestId('phone-needs-you')).toBeVisible();
  await allow.tap();
  await expect(card).toHaveCount(0);
  await expect(page.locator('article[data-role="assistant"] .markdown-body').getByText(/PHONE LAYOUT CHECK PASSED/)).toBeVisible();
  await expect(page.getByLabel('streaming')).toHaveCount(0);
  await expectNoSidewaysOverflow(page, 'reply');

  // The finished reply waits on the user: its row in the drawer says so.
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  const row = drawer.locator('[data-testid^="chat-row-"]').filter({ has: page.getByRole('button', { name: chatTitle }) });
  await expect(row.locator('[data-testid^="chat-status-"]')).toHaveText('Your turn');
  expect((await row.getByRole('button', { name: chatTitle }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expectNoSidewaysOverflow(page, 'marked chat');
  await row.getByRole('button', { name: chatTitle }).tap();
  await expect(drawer).toBeHidden();

  // Settings, from the drawer's footer; its tabs scroll sideways inside their own strip.
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await drawer.getByRole('button', { name: 'Settings' }).tap();
  const settings = page.getByTestId('settings-view');
  await expect(settings).toBeVisible();
  await expect(drawer).toBeHidden();
  await expectNoSidewaysOverflow(page, 'settings');
  await settings.getByRole('tab', { name: 'Notifications' }).tap();
  await expect(settings.getByRole('checkbox', { name: 'Scheduled runs' })).toBeVisible();
  await expectNoSidewaysOverflow(page, 'settings: notifications');
  await settings.getByRole('tab', { name: 'Profiles' }).tap();
  await expectNoSidewaysOverflow(page, 'settings: profiles');
  await settings.getByRole('button', { name: 'Close settings' }).tap();
  await expect(settings).toHaveCount(0);
});

/** Back, as a person presses it: once the history holds an entry for each open layer (lib/useBackCloses.ts). */
async function pressBack(page: Page, layers: number): Promise<void> {
  await expect.poll(() => page.evaluate(() => (history.state as { otherbenchLayers?: number } | null)?.otherbenchLayers ?? 0)).toBe(layers);
  await page.goBack();
}

test('a phone: the viewer and the Inspector each take the whole width over the chat, and Back closes them', async ({ page, request }) => {
  const chatTitle = `Phone panels ${randomUUID().slice(0, 8)}`;
  await seed(request, chatTitle);
  await page.goto('/');
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await page.getByTestId('sidebar-drawer').getByRole('button', { name: chatTitle }).first().tap();
  const composer = page.getByRole('textbox', { name: /message/i });
  await composer.fill('a draft');
  const chatWidth = (await composer.boundingBox())!.width;

  await page.getByRole('button', { name: 'Viewer', exact: true }).tap();
  const viewer = page.getByRole('complementary', { name: 'Viewer' });
  await expect(viewer).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('viewer.png') });
  expect((await viewer.boundingBox())!.width).toBe(390);
  // Over the chat, which keeps its width underneath, with the tabs and the menu button still in reach.
  expect((await composer.boundingBox())!.width).toBe(chatWidth);
  await expect(page.getByTestId('phone-menu')).toBeVisible();
  await expectNoSidewaysOverflow(page, 'viewer');
  const close = viewer.getByRole('button', { name: 'Close viewer' });
  expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await close.tap();
  await expect(viewer).toHaveCount(0);
  await expect(composer).toHaveValue('a draft');

  // The phone's Back closes it and stays on the page.
  await page.getByRole('button', { name: 'Viewer', exact: true }).tap();
  await expect(viewer).toBeVisible();
  await pressBack(page, 1);
  await expect(viewer).toHaveCount(0);
  await expect(composer).toHaveValue('a draft');

  // With the viewer up, opening the Chats screen and going Back closes only that.
  await page.getByRole('button', { name: 'Viewer', exact: true }).tap();
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await expect(page.getByTestId('sidebar-drawer')).toBeVisible();
  await pressBack(page, 2);
  await expect(page.getByTestId('sidebar-drawer')).toBeHidden();
  await expect(viewer).toBeVisible();
  await pressBack(page, 1);
  await expect(viewer).toHaveCount(0);

  await page.getByRole('button', { name: 'Inspector', exact: true }).tap();
  const inspector = page.getByRole('complementary', { name: 'Inspector' });
  await expect(inspector).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('inspector.png') });
  expect((await inspector.boundingBox())!.width).toBe(390);
  await expectNoSidewaysOverflow(page, 'inspector');
  await pressBack(page, 1);
  await expect(inspector).toHaveCount(0);
  await expect(composer).toHaveValue('a draft');
});

test('a phone: Code mode\'s panel takes the whole width, and Back closes it, then Settings', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const appName = `Phone app ${suffix}`;
  await seed(request, `Phone seed ${suffix}`);
  const app = await request.post(`${BASE_URL}/api/apps`, { data: { name: appName, workspacePath: workspaceRoot, githubRepo: null } });
  expect(app.ok(), await app.text()).toBeTruthy();
  const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: `Phone code ${suffix}`, appId: (await app.json()).id } });
  expect(chat.ok(), await chat.text()).toBeTruthy();

  await page.goto(`/?chat=${(await chat.json()).id}`);
  await page.getByRole('button', { name: 'Panel', exact: true }).tap();
  const panel = page.getByTestId('code-panel');
  await expect(panel).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('code-panel.png') });
  expect((await panel.boundingBox())!.width).toBe(390);
  await expectNoSidewaysOverflow(page, 'code panel');
  await pressBack(page, 1);
  await expect(panel).toHaveCount(0);

  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await page.getByTestId('sidebar-drawer').getByRole('button', { name: 'Settings' }).tap();
  await expect(page.getByTestId('settings-view')).toBeVisible();
  await pressBack(page, 1);
  await expect(page.getByTestId('settings-view')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Panel', exact: true })).toBeVisible();
});

test('a phone: a connection opens as a page of its own in Settings, and Back returns to its row', async ({ page, request }) => {
  const name = `Phone connection ${randomUUID().slice(0, 8)}`;
  const made = await request.post(`${BASE_URL}/api/connections`, { data: { name, kind: 'mock' } });
  expect(made.ok(), await made.text()).toBeTruthy();
  await page.goto('/');
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await page.getByTestId('sidebar-drawer').getByRole('button', { name: 'Settings' }).tap();
  const settings = page.getByTestId('settings-view');
  await settings.getByRole('tab', { name: 'Connections', exact: true }).tap();
  const row = settings.getByRole('button', { name });
  await row.tap();
  await expect(settings.getByRole('heading', { name })).toBeFocused();
  await expect(settings.getByRole('button', { name: 'Back to the list' })).toBeVisible();
  await expect(row).toBeHidden();
  await pressBack(page, 2);
  await expect(row).toBeFocused();

  // With something typed it asks, and Back is then a Cancel.
  await row.tap();
  await settings.getByLabel('Connection name').fill('typed');
  await pressBack(page, 2);
  const question = page.getByRole('alertdialog', { name: 'Discard changes?' });
  await expect(question).toBeVisible();
  await pressBack(page, 3);
  await expect(question).toHaveCount(0);
  await expect(settings.getByLabel('Connection name')).toHaveValue('typed');
  await pressBack(page, 2);
  await question.getByRole('button', { name: 'Discard' }).tap();
  await expect(row).toBeFocused();
  await pressBack(page, 1);
  await expect(settings).toHaveCount(0);
});

test('a phone: the profile list opens above the message box and picks another profile, and so does the compare list', async ({ page, request }) => {
  const title = `Phone profiles ${randomUUID().slice(0, 8)}`;
  await seed(request, title);
  const other = `Local ${randomUUID().slice(0, 8)}`;
  const connections = (await (await request.get(`${BASE_URL}/api/connections`)).json()) as { id: string; kind: string }[];
  const made = await request.post(`${BASE_URL}/api/profiles`, { data: { name: other, connectionId: connections.find((c) => c.kind === 'mock')!.id, modelId: 'mock-standard' } });
  expect(made.ok(), await made.text()).toBeTruthy();
  await page.goto('/');
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await page.getByTestId('sidebar-drawer').getByRole('button', { name: title }).first().tap();

  const controls = page.locator('[data-composer-controls]');
  await controls.locator('[aria-haspopup="listbox"]').first().tap();
  const list = page.getByRole('listbox', { name: 'Profile', exact: true });
  await page.screenshot({ path: test.info().outputPath('profiles.png') });
  // In sight and on top, not merely in the page: a list cut off by the row it opens from still counts as visible.
  const inSight = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) && r.top >= 0 && r.left >= 0 && r.right <= innerWidth;
  };
  expect(await list.evaluate(inSight)).toBe(true);
  const option = list.getByRole('option', { name: other });
  await option.scrollIntoViewIfNeeded();
  expect((await option.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await option.tap();
  await expect(controls.locator('[aria-haspopup="listbox"]').first()).toContainText(other);
  await expect(list).toHaveCount(0);

  await controls.getByRole('button', { name: 'Compare', exact: true }).tap();
  expect(await page.getByRole('listbox', { name: 'Compare profiles' }).evaluate(inSight)).toBe(true);
  await expectNoSidewaysOverflow(page, 'compare list');
});

/** One finger dragged sideways across `target`, as real touches (Playwright has only taps). */
async function swipe(page: Page, target: import('@playwright/test').Locator, dx: number): Promise<void> {
  const box = (await target.boundingBox())!;
  const x = box.x + box.width / 2 - dx / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  for (let i = 1; i <= 5; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + (dx * i) / 5, y }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

test('a phone: each chat opened is a tab; the Tabs screen lists, closes and brings them back; the top bar swipes between them', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const first = `First ${suffix}`;
  const second = `Second, with a title long enough to run past the edge of any phone ${suffix}`;
  await seed(request, first);
  await seed(request, second);
  await page.goto('/');
  const drawer = page.getByTestId('sidebar-drawer');
  for (const title of [first, second]) {
    await page.getByRole('button', { name: 'Open the sidebar' }).tap();
    await drawer.getByRole('button', { name: title }).first().tap();
    await expect(drawer).toBeHidden();
  }
  const title = page.getByTestId('phone-title');
  const count = page.getByTestId('phone-tabs-button');
  const tabs = page.getByTestId('phone-tabs');
  await expect(title).toContainText(second);
  await expect(count).toHaveText('2');
  await expect(page.getByTestId('tab-bar')).toHaveCount(0);
  await expectNoSidewaysOverflow(page, 'top bar');

  await swipe(page, title, 120);
  await expect(title).toContainText(first);
  await swipe(page, title, -120);
  await expect(title).toContainText(second);

  await count.tap();
  await expect(tabs.getByRole('listitem')).toHaveCount(2);
  await expectNoSidewaysOverflow(page, 'tabs screen');
  await page.screenshot({ path: test.info().outputPath('tabs.png') });
  for (const button of await tabs.getByRole('button').all()) {
    const box = (await button.boundingBox())!;
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  await pressBack(page, 1);
  await expect(tabs).toHaveCount(0);
  await expect(title).toContainText(second);

  // Closed by a swipe, then back with Undo, in its place and on show again.
  await count.tap();
  await swipe(page, tabs.getByRole('listitem').filter({ hasText: second }), -200);
  await expect(tabs.getByRole('listitem')).toHaveCount(1);
  await page.getByTestId('toast').getByRole('button', { name: 'Undo' }).tap();
  await expect(tabs.getByRole('listitem')).toHaveCount(2);
  await tabs.getByRole('listitem').filter({ hasText: first }).getByRole('button').first().tap();
  await expect(tabs).toHaveCount(0);
  await expect(title).toContainText(first);

  // Tabs last over a reload.
  await page.reload();
  await expect(count).toHaveText('2');
  await expect(title).toContainText(first);

  // Holding the title opens the chat's menu, over the chat, and Back closes it. So does a tap.
  const held = (await title.boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: held.x + 40, y: held.y + 20 }] });
  const menu = page.getByRole('menu', { name: 'Chat actions' });
  // Long enough to count as a long press; Chrome on Windows says so when the finger lifts, Android's while it's down.
  await page.waitForTimeout(1000);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(menu).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('title-menu.png') });
  await pressBack(page, 1);
  await expect(menu).toHaveCount(0);

  // A row's menu in the Chats screen goes on Back too, and the screen stays.
  await page.getByRole('button', { name: 'Open the sidebar' }).tap();
  await drawer.getByRole('button', { name: first }).first().click({ button: 'right' });
  await expect(menu).toBeVisible();
  await pressBack(page, 2);
  await expect(menu).toHaveCount(0);
  await expect(drawer).toBeVisible();
  await pressBack(page, 1);
  await expect(drawer).toBeHidden();

  await title.tap();
  await menu.getByRole('menuitem', { name: 'Close tab', exact: true }).tap();
  await expect(title).toContainText(second);

  // With the last tab gone, the Chats screen.
  await count.tap();
  await tabs.getByRole('button', { name: 'Tab options' }).tap();
  await page.getByRole('menuitem', { name: 'Close all tabs' }).tap();
  await expect(tabs).toHaveCount(0);
  await expect(drawer).toBeVisible();
});
