import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * The chat agenda (spec 2026-12-07-chat-agenda-design) in a real browser, on the keyless mock connection:
 * `#agenda topic|state:text|...` calls the real set_chat_agenda tool, and the Inspector's Agenda section shows the
 * topic with the done item crossed off and the current one marked. The switch is off by default and turned back off
 * at the end: the e2e server keeps one database for the whole run (one worker).
 */

const suffix = (): string => randomUUID().slice(0, 8);

async function seed(request: APIRequestContext, title: string): Promise<void> {
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix()}`, kind: 'mock' } });
  expect(conn.ok()).toBeTruthy();
  const { id: connectionId } = (await conn.json()) as { id: string };
  const profile = await request.post(`${BASE_URL}/api/profiles`, {
    data: { name: `Agenda ${suffix()}`, connectionId, modelId: 'mock-standard', isDefault: true, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' } },
  });
  expect(profile.ok()).toBeTruthy();
  const { id: profileId } = (await profile.json()) as { id: string };
  const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title, profileId } });
  expect(chat.ok()).toBeTruthy();
}

async function send(page: Page, text: string): Promise<void> {
  const textbox = page.getByRole('textbox', { name: /message/i });
  await textbox.fill(text);
  await textbox.press('Enter');
  await expect(page.getByLabel('streaming')).toHaveCount(0, { timeout: 15_000 });
}

test('the agent writes the agenda and the Inspector shows it: done crossed off, the current item marked', async ({ page, request }) => {
  const title = `Agenda ${suffix()}`;
  await seed(request, title);
  const off = await request.patch(`${BASE_URL}/api/settings`, { data: { chatAgenda: false } });
  expect(off.ok()).toBeTruthy();
  try {
    await page.goto('/');
    await page.getByRole('button', { name: title }).click();
    const inspector = page.getByRole('complementary', { name: 'Inspector' });

    // Off: no section, and the model isn't offered the tool.
    await send(page, '#agenda Not offered|now:x');
    await expect(page.locator('article[data-role="assistant"]').last()).toContainText('No agenda tool.');
    await expect(inspector.getByRole('heading', { name: 'Agenda', exact: true })).toHaveCount(0);

    expect((await request.patch(`${BASE_URL}/api/settings`, { data: { chatAgenda: true } })).ok()).toBeTruthy();
    await expect(inspector.getByRole('heading', { name: 'Agenda', exact: true })).toBeVisible();
    await expect(inspector.getByTestId('chat-agenda-empty')).toContainText('No agenda yet.');

    await send(page, '#agenda Adding the agenda tab|done:Spec|now:Build it|todo:Tests');
    const reply = page.locator('article[data-role="assistant"]').last();
    await expect(reply).toContainText('Agenda noted.');
    await expect(reply).not.toContainText('set_chat_agenda');
    await expect(inspector.getByTestId('chat-agenda-topic')).toHaveText('Adding the agenda tab');
    await expect(inspector.locator('li[data-state="done"]')).toHaveClass(/line-through/);
    await expect(inspector.locator('li[data-state="now"]')).toHaveAttribute('aria-current', 'step');
    await expect(inspector.getByText('1 of 3 done')).toBeVisible();
  } finally {
    await request.patch(`${BASE_URL}/api/settings`, { data: { chatAgenda: false } });
  }
});
