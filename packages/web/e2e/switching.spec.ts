import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { BASE_URL } from '../playwright.config.js';

/**
 * Switching a chat from one AI to another (docs/features/switching-engines.md),
 * on the real e2e server. Two mock connections stand in for two AIs: a plain
 * one is in the group Other, one with an address on this machine in Local. The
 * Claude connection is only listed, never sent to, so no Claude Code process
 * starts. The server can't be given Claude background work without one, so the
 * refusal that raises the question is stubbed; what is sent after it is not.
 */

interface Seeded {
  chatId: string;
  title: string;
  /** In the group Other. The chat starts on it, unless on Claude. */
  other: string;
  /** In the group Local. */
  local: string;
  localId: string;
  claude: string;
}

async function made(request: APIRequestContext, path: string, data: object): Promise<string> {
  const res = await request.post(`${BASE_URL}/api/${path}`, { data });
  expect(res.ok(), await res.text()).toBeTruthy();
  return ((await res.json()) as { id: string }).id;
}

async function seed(request: APIRequestContext, startsOn: 'other' | 'claude' = 'other'): Promise<Seeded> {
  const tag = randomUUID().slice(0, 8);
  const [other, local, claude, title] = [`Cloudy ${tag}`, `Homely ${tag}`, `Claude ${tag}`, `Switching ${tag}`];
  const otherConn = await made(request, 'connections', { name: `Mock ${tag}`, kind: 'mock' });
  const localConn = await made(request, 'connections', { name: `Mock here ${tag}`, kind: 'mock', baseUrl: 'http://127.0.0.1:9' });
  const claudeConn = await made(request, 'connections', { name: `Claude login ${tag}`, kind: 'claude_code' });
  const profileId = await made(request, 'profiles', { name: other, connectionId: otherConn, modelId: 'mock-standard' });
  const localId = await made(request, 'profiles', { name: local, connectionId: localConn, modelId: 'mock-standard' });
  const claudeId = await made(request, 'profiles', { name: claude, connectionId: claudeConn, modelId: 'claude-opus-5-5' });
  return { chatId: await made(request, 'chats', { profileId: startsOn === 'claude' ? claudeId : profileId, title }), title, other, local, localId, claude };
}

async function openChat(page: Page, s: Seeded): Promise<void> {
  await page.route('**/api/claude/**', (route) => route.fulfill({ json: { usage: null, accounts: [] } }));
  await page.goto('/');
  await page.getByTestId(`chat-row-${s.chatId}`).locator('[data-row-main]').click();
  await expect(box(page)).toBeVisible();
}

const box = (page: Page) => page.getByRole('textbox', { name: /message/i });
const replies = (page: Page) => page.locator('article[data-role="assistant"]');
const line = (page: Page) => page.locator('[data-engine-change]');

async function send(page: Page, text: string): Promise<void> {
  await box(page).fill(text);
  await box(page).press('Enter');
}

async function pick(page: Page, from: string, to: string): Promise<void> {
  await page.getByRole('button', { name: `${from} · ` }).click();
  await page.getByRole('listbox', { name: 'Profile', exact: true }).getByRole('option', { name: to }).click();
  await expect(page.getByRole('button', { name: `${to} · mock-standard` })).toBeVisible();
}

const branch = async (request: APIRequestContext, chatId: string): Promise<CanonMessage[]> =>
  ((await (await request.get(`${BASE_URL}/api/chats/${chatId}/messages`)).json()) as { messages: CanonMessage[] }).messages;

test('switching in the picker, which lists the profiles by AI, draws the line above the first reply of the new one', async ({ page, request }) => {
  const s = await seed(request);
  await openChat(page, s);
  await send(page, 'first question');
  await expect(replies(page)).toHaveCount(1);
  await expect(page.getByLabel('streaming')).toHaveCount(0, { timeout: 15_000 });
  await expect(line(page)).toHaveCount(0);

  // Each profile is under its own AI, and the groups come in the set order.
  await page.getByRole('button', { name: `${s.other} · mock-standard` }).click();
  const list = page.getByRole('listbox', { name: 'Profile', exact: true });
  await expect(list.getByRole('group', { name: 'Claude' }).getByRole('option', { name: s.claude })).toHaveCount(1);
  await expect(list.getByRole('group', { name: 'Local' }).getByRole('option', { name: s.local })).toHaveCount(1);
  await expect(list.getByRole('group', { name: 'Other' }).getByRole('option', { name: s.other })).toHaveCount(1);
  const order = await list.getByRole('group').evaluateAll((groups) => groups.map((g) => document.getElementById(g.getAttribute('aria-labelledby')!)!.textContent));
  expect(order).toEqual(['Claude', 'Codex', 'Gemini', 'OpenAI', 'Local', 'Other'].filter((g) => order.includes(g)));
  await page.screenshot({ path: test.info().outputPath('picker.png') });
  await page.getByRole('button', { name: `${s.other} · mock-standard` }).click();
  await expect(list).toHaveCount(0);

  await pick(page, s.other, s.local);
  await send(page, '#slow second question');
  // From the start of the reply, not only once it is done.
  await expect(page.getByLabel('streaming')).toHaveCount(1);
  await expect(line(page)).toHaveText('A local model took over from here');
  await expect(page.getByLabel('streaming')).toHaveCount(0, { timeout: 20_000 });

  // The same after a reload, between the question and its reply, and nothing more for the next reply by the same AI.
  await page.reload();
  await page.getByTestId(`chat-row-${s.chatId}`).locator('[data-row-main]').click();
  await expect(line(page)).toHaveText('A local model took over from here');
  await send(page, 'third question');
  await expect(replies(page)).toHaveCount(3);
  await expect(page.getByLabel('streaming')).toHaveCount(0, { timeout: 15_000 });
  await expect(line(page)).toHaveCount(1);
  const y = async (l: ReturnType<typeof line>): Promise<number> => (await l.boundingBox())!.y;
  const at = await y(line(page));
  expect(at).toBeGreaterThan(await y(page.locator('article[data-role="user"]').nth(1)));
  expect(at).toBeLessThan(await y(replies(page).nth(1)));
  await page.screenshot({ path: test.info().outputPath('line.png') });
});

test('a failed reply is carried on with another AI', async ({ page, request }) => {
  const s = await seed(request);
  // The e2e server is shared, so which Local profile the button offers is set here and put back after.
  const settings = `${BASE_URL}/api/settings`;
  const before = ((await (await request.get(settings)).json()) as { engineDefaults?: object }).engineDefaults ?? {};
  const set = await request.patch(settings, { data: { engineDefaults: { ...before, local: s.localId } } });
  expect(set.ok(), await set.text()).toBeTruthy();
  try {
    await openChat(page, s);
    await send(page, '#fail please');
    await expect(replies(page)).toHaveCount(1);
    await page.getByRole('button', { name: 'Carry on with...' }).click();
    const menu = page.getByRole('menu', { name: 'Carry on with' });
    // Not the AI that failed.
    await expect(menu.getByRole('menuitem', { name: /^Other · / })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: `Local · ${s.local}` }).click();

    await expect(replies(page)).toHaveCount(2);
    await expect(replies(page).nth(1).locator('.markdown-body')).toContainText('Here is a mock reply', { timeout: 15_000 });
    await expect(line(page)).toHaveText('A local model took over from here');
    await expect(page.getByRole('button', { name: 'Carry on with...' })).toHaveCount(0);
    // The chat has moved: the next message goes to the same one.
    await expect(page.getByRole('button', { name: `${s.local} · mock-standard` })).toBeVisible();

    const messages = await branch(request, s.chatId);
    const failed = messages.find((m) => m.status === 'error')!;
    const asked = messages.find((m) => m.parentId === failed.id)!;
    expect(asked.role).toBe('user');
    expect(messages.find((m) => m.parentId === asked.id)!.producedBy!.profileId).toBe(s.localId);
  } finally {
    await request.patch(settings, { data: { engineDefaults: before } });
  }
});

test('with Claude at work in the background, a switch asks first: Cancel keeps the text, and going on sends it', async ({ page, request }) => {
  const s = await seed(request, 'claude');
  await openChat(page, s);
  await pick(page, s.claude, s.local);
  const bodies: { stopBackground?: boolean }[] = [];
  await page.route(`**/api/chats/${s.chatId}/turns`, async (route) => {
    const body = route.request().postDataJSON() as { stopBackground?: boolean };
    bodies.push(body);
    if (body.stopBackground) return route.continue();
    return route.fulfill({ status: 409, json: { kind: 'background-running', error: 'Claude is still working in the background in this chat.' } });
  });

  await send(page, 'over to you');
  const question = page.getByRole('alertdialog', { name: 'Claude is still working' });
  await expect(question).toContainText(`Stop it and send this to ${s.local}?`);
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toHaveCount(0);
  await expect(box(page)).toHaveValue('over to you');
  expect(await branch(request, s.chatId)).toEqual([]);

  await box(page).press('Enter');
  await question.getByRole('button', { name: 'Stop it and send' }).click();
  await expect(question).toHaveCount(0);
  await expect(box(page)).toHaveValue('');
  await expect(replies(page)).toHaveCount(1);
  await expect(page.getByLabel('streaming')).toHaveCount(0, { timeout: 15_000 });
  expect(bodies.map((b) => b.stopBackground ?? false)).toEqual([false, false, true]);
});
