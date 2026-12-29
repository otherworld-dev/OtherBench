import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * What the pages save is what a model that isn't Claude gets: a skill of this machine and a command that asks for it,
 * and a project's own of both, from waiting to taken back. The pages themselves, on a phone too, are in skills.spec.ts,
 * command-library.spec.ts and commands.spec.ts.
 */
let folder: string;
test.beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'otherbench-e2e-library-'));
});
// The library is the whole run's: what is left in it would be in every other spec's.
test.afterEach(async ({ request }) => {
  const headers = { Origin: BASE_URL };
  const { commands } = (await (await request.get(`${BASE_URL}/api/library/commands`)).json()) as { commands: { name: string; version: string }[] };
  for (const { name, version } of commands) await request.delete(`${BASE_URL}/api/library/commands/${name}?version=${version}`, { headers });
  const { skills } = (await (await request.get(`${BASE_URL}/api/library/skills`)).json()) as { skills: { name: string }[] };
  for (const { name } of skills) await request.post(`${BASE_URL}/api/library/skills/${name}/remove`, { headers });
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function writeSkill(root: string, name: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: What ${name} is for.\n---\nThe text of ${name}.\n`);
}

/** A chat on a mock API profile. */
async function seed(request: APIRequestContext, suffix: string, workspaceRoot: string | null): Promise<{ chatId: string; profileId: string; profileName: string }> {
  const profileName = `Library ${suffix}`;
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } });
  const profile = await request.post(`${BASE_URL}/api/profiles`, { data: { name: profileName, connectionId: (await conn.json()).id, modelId: 'mock-standard' } });
  const profileId = ((await profile.json()) as { id: string }).id;
  const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: `Library ${suffix}`, profileId, ...(workspaceRoot === null ? {} : { workspaceRoot }) } });
  return { chatId: ((await chat.json()) as { id: string }).id, profileId, profileName };
}

/** As in the desktop app's window (skills.spec.ts). */
const asDesktop = (page: Page): Promise<void> =>
  page.route('**/api/library/**', async (route) => route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), origin: BASE_URL } }) })).then(() => undefined);

async function openSettings(page: Page, tab: 'Skills' | 'Commands'): Promise<void> {
  await page.goto('/');
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: tab, exact: true }).click();
}
async function openChat(page: Page, chatId: string): Promise<void> {
  await page.goto('/');
  await page.getByTestId(`chat-row-${chatId}`).locator('[data-row-main]').click();
}
const box = (page: Page): Locator => page.getByRole('textbox', { name: /message/i });
const thread = (page: Page): Locator => page.getByTestId('thread-scroll');
async function send(page: Page, text: string): Promise<void> {
  await box(page).fill(text);
  await box(page).press('Enter');
}
/** What a reply sent now is told of itself: the mock writes its prompt out. */
async function promptOf(page: Page): Promise<string> {
  const replies = page.locator('article[data-role="assistant"] .markdown-body');
  const before = await replies.count();
  await send(page, '#echo-system');
  await expect(replies).toHaveCount(before + 1);
  await expect(page.getByLabel('streaming')).toHaveCount(0);
  return (await replies.last().textContent()) ?? '';
}

test('a skill and a command of this machine work on a profile that is not Claude, until the skill is switched off there', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const [tidy, spare, command] = [`tidy-${suffix}`, `spare-${suffix}`, `use-${suffix}`];
  writeSkill(folder, tidy);
  writeSkill(folder, spare);
  const { chatId, profileId, profileName } = await seed(request, suffix, null);

  await asDesktop(page);
  await openSettings(page, 'Skills');
  await page.getByRole('button', { name: 'Import from a folder' }).click();
  await page.getByRole('textbox', { name: 'Folder' }).fill(folder);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Import 2 skills' }).click();
  await expect(page.getByTestId(`skill-${tidy}`)).toBeVisible();

  await page.getByRole('tab', { name: 'Commands', exact: true }).click();
  await page.getByRole('button', { name: 'Add a command' }).click();
  const form = page.getByTestId('command-form');
  await form.getByRole('textbox', { name: 'Name' }).fill(command);
  await form.getByRole('textbox', { name: 'Description' }).fill('Use a skill');
  await form.getByRole('textbox', { name: 'Instructions' }).fill('#skill $ARGUMENTS');
  await form.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId(`command-${command}`)).toBeVisible();

  await openChat(page, chatId);
  const offered = await promptOf(page);
  expect(offered).toContain('load it with load_skill and follow it');
  expect(offered).toContain(`${tidy}: What ${tidy} is for.`);

  // Picked from the menu, sent as its text, shown as it was typed; and that text has the model load the skill.
  await box(page).fill('/');
  await page.getByRole('listbox', { name: 'Commands' }).getByRole('option').filter({ hasText: command }).click();
  await expect(box(page)).toHaveValue(`/${command} `);
  await box(page).pressSequentially(tidy);
  await box(page).press('Enter');
  await expect(thread(page).getByText(`/${command} ${tidy}`, { exact: true })).toBeVisible();
  await expect(thread(page).getByText(`The skill says: The text of ${tidy}.`)).toBeVisible();
  const sent = thread(page).locator('details').filter({ hasText: 'What was sent' });
  await expect(sent.getByText(`#skill ${tidy}`)).toBeHidden();
  await sent.getByText('What was sent').click();
  await expect(sent.getByText(`#skill ${tidy}`)).toBeVisible();

  await openSettings(page, 'Skills');
  await page.getByRole('combobox', { name: 'Profile' }).selectOption(profileId);
  const off = page.getByTestId(`skill-${tidy}`).getByRole('checkbox', { name: `Use ${tidy} in ${profileName}` });
  await off.click();
  await expect(off).not.toBeChecked();
  await openChat(page, chatId);
  const without = await promptOf(page);
  expect(without).toContain(`${spare}: What ${spare} is for.`);
  expect(without).not.toContain(tidy);
  await send(page, `/${command} ${tidy}`);
  await expect(thread(page).getByText(`The skill wasn't loaded: There is no skill "${tidy}".`)).toBeVisible();
});

test("a project's own skill and command wait, are allowed and used, and are taken back", async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const [skill, command] = [`ours-${suffix}`, `ship-${suffix}`];
  writeSkill(join(folder, '.agents', 'skills'), skill);
  mkdirSync(join(folder, '.agents', 'commands'), { recursive: true });
  writeFileSync(join(folder, '.agents', 'commands', `${command}.md`), '---\ndescription: Ship it our way\n---\n#skill $ARGUMENTS\n');
  const { chatId } = await seed(request, suffix, folder);
  const refused = page.getByRole('alert').filter({ hasText: `This project's /${command} isn't allowed yet.` });
  const line = page.getByTestId('project-skills-line');
  const waits = async (): Promise<void> => {
    await expect(line).toContainText('This project has 1 skill and 1 command that wait for you to allow them.');
    expect(await promptOf(page)).not.toContain(skill);
    await send(page, `/${command} ${skill}`);
    await expect(refused).toBeVisible();
    await expect(box(page)).toHaveValue(`/${command} ${skill}`);
  };

  await asDesktop(page);
  await openChat(page, chatId);
  await waits();

  // Each is allowed by its own button.
  await line.getByRole('button', { name: 'Look at them' }).click();
  const view = page.getByTestId('project-skills-view');
  await view.getByRole('button', { name: 'Allow this skill' }).click();
  await expect(view.getByTestId(`waiting-skill-${skill}`)).toHaveCount(0);
  await view.getByRole('button', { name: 'Allow this command' }).click();
  await expect(view).toHaveCount(0);
  await expect(line).toHaveCount(0);

  expect(await promptOf(page)).toContain(`${skill}: What ${skill} is for.`);
  await send(page, `/${command} ${skill}`);
  await expect(thread(page).getByText(`The skill says: The text of ${skill}.`)).toBeVisible();

  for (const kind of ['Skills', 'Commands'] as const) {
    await openSettings(page, kind);
    const back = page.getByRole('button', { name: `Take back ${folder}` });
    await back.click();
    await expect(back).toHaveCount(0);
  }
  await openChat(page, chatId);
  await waits();
});
