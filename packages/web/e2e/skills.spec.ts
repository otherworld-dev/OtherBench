import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * Settings > Skills: a skill is imported from a folder with its secrets left out, switched off for a profile and
 * removed; and a project's own skills wait on a line above the message box until they are allowed there.
 */
const SECRET = 'TOKEN=e2e-skill-secret';
/** Pictures for a report, when asked for. */
const shot = async (page: Page, name: string): Promise<void> => {
  const folder = process.env['OTHERBENCH_E2E_SHOTS'];
  if (folder) await page.screenshot({ path: `${folder}/${name}.png` });
};
let folder: string;

function writeSkill(root: string, name: string, more = ''): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: What ${name} is for.\n${more}---\nText of ${name}. <b>not markup</b>\n`);
}

async function seed(request: APIRequestContext, name: string): Promise<string> {
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${name}`, kind: 'mock' } });
  const profile = await request.post(`${BASE_URL}/api/profiles`, { data: { name, connectionId: (await conn.json()).id, modelId: 'mock-standard', isDefault: true } });
  expect(profile.ok()).toBeTruthy();
  return (await profile.json()).id;
}

async function openSkills(page: Page, phone: boolean): Promise<void> {
  await page.goto('/');
  if (phone) await page.getByRole('button', { name: 'Open the sidebar' }).click();
  await page.getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('tab', { name: 'Skills', exact: true }).click();
}

/**
 * As in the desktop app's window, whose every request names where it came from. This browser's page has the server's own
 * address (playwright.config.ts), so its reads name nothing, and it won't let them say otherwise: they are sent from here.
 */
async function asDesktop(page: Page): Promise<void> {
  await page.route('**/api/library/**', async (route) => route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), origin: BASE_URL } }) }));
}

const noSideways = (page: Page): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);

test.beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'otherbench-e2e-skills-'));
});
test.afterEach(() => rmSync(folder, { recursive: true, force: true }));

test('a plain browser may look, and is told once where skills are changed', async ({ page, request }) => {
  const profileId = await seed(request, `Browser ${randomUUID().slice(0, 8)}`);
  writeSkill(join(folder, '.agents', 'skills'), 'waits');
  const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: 'Browser skills', profileId, workspaceRoot: folder } });
  const { id } = (await chat.json()) as { id: string };
  await openSkills(page, false);
  await expect(page.getByText('Skills can be changed only in the OtherBench desktop app.')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Import from a folder' })).toHaveCount(0);
  await page.goto('/');
  const asked = page.waitForResponse((res) => res.url().includes('/library/project-skills'));
  await page.getByTestId(`chat-row-${id}`).locator('[data-row-main]').click();
  expect(await (await asked).json()).toEqual({ waiting: null });
  await expect(page.getByTestId('project-skills-line')).toHaveCount(0);
});

for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]] as const) {
  test.describe(size, () => {
    test.use({ viewport });

    test('imports what was shown, switches it off for a profile, and removes it', async ({ page, request }) => {
      const suffix = randomUUID().slice(0, 8);
      const mine = `tidy-${suffix}`;
      const tied = `tied-${suffix}`;
      const profileName = `Skills ${suffix}`;
      const profileId = await seed(request, profileName);
      writeSkill(folder, mine);
      writeFileSync(join(folder, mine, 'signing.key'), SECRET);
      writeSkill(folder, tied);
      writeFileSync(join(folder, tied, 'LICENSE.txt'), "Users may not use these materials outside of Anthropic's services.");

      await asDesktop(page);
      await openSkills(page, size === 'phone');
      await page.getByRole('button', { name: 'Import from a folder' }).click();
      await page.getByRole('textbox', { name: 'Folder' }).fill(folder);
      await page.keyboard.press('Enter');
      const row = page.getByTestId(`import-skill-${mine}`);
      await expect(row).toContainText('1 left out: signing.key (may hold secrets).');
      await row.getByRole('button', { name: `View ${mine}` }).click();
      await expect(row).toContainText('<b>not markup</b>');
      await expect(page.getByRole('checkbox', { name: `Import ${tied}` })).toBeDisabled();
      expect(await noSideways(page)).toBe(true);
      await page.getByRole('button', { name: 'Import 1 skill' }).click();
      await expect(page.getByRole('button', { name: 'Import from a folder' })).toBeFocused();

      const skill = page.getByTestId(`skill-${mine}`);
      await expect(skill).toContainText('No licence found');
      await expect(page.getByTestId(`skill-${tied}`)).toHaveCount(0);
      expect(await noSideways(page)).toBe(true);

      await page.getByRole('combobox', { name: 'Profile' }).selectOption(profileId);
      await skill.getByRole('checkbox', { name: `Use ${mine} in ${profileName}` }).click();
      await expect(skill.getByRole('checkbox')).not.toBeChecked();
      const profiles = (await (await request.get(`${BASE_URL}/api/profiles`)).json()) as { id: string; skillsOff?: string[] }[];
      expect(profiles.find((p) => p.id === profileId)?.skillsOff).toEqual([mine]);

      await skill.getByRole('button', { name: `Remove ${mine}` }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
      await expect(skill).toHaveCount(0);
      await expect(page.getByTestId('skills-said')).toContainText('It is now in');
    });

    test("a project's skills wait on a line in its chat until they are allowed", async ({ page, request }) => {
      const suffix = randomUUID().slice(0, 8);
      const name = `ship-${suffix}`;
      const profileId = await seed(request, `Project skills ${suffix}`);
      writeSkill(join(folder, '.agents', 'skills'), name);
      const chat = await request.post(`${BASE_URL}/api/chats`, { data: { title: `Skills ${suffix}`, profileId, workspaceRoot: folder } });
      const { id } = (await chat.json()) as { id: string };

      await asDesktop(page);
      await page.goto('/');
      if (size === 'phone') await page.getByRole('button', { name: 'Open the sidebar' }).click();
      await page.getByTestId(`chat-row-${id}`).locator('[data-row-main]').click();
      const line = page.getByTestId('project-skills-line');
      await expect(line).toContainText('This project has a skill that waits for you to allow it.');
      expect(await noSideways(page)).toBe(true);
      await line.getByRole('button', { name: 'Look at it' }).click();
      const view = page.getByRole('dialog', { name: "This project's skills" });
      await expect(view).toContainText(`What ${name} is for.`);
      await view.getByRole('button', { name: `View ${name}` }).click();
      await expect(view).toContainText(`Text of ${name}.`);
      expect(await noSideways(page)).toBe(true);
      await view.getByRole('button', { name: 'Allow this skill' }).click();
      await expect(view).toHaveCount(0);
      await expect(line).toHaveCount(0);

      await openSkills(page, size === 'phone');
      const allowed = page.getByRole('button', { name: `Take back ${folder}` });
      await allowed.scrollIntoViewIfNeeded();
      expect(await noSideways(page)).toBe(true);
      await shot(page, `allowed-projects-skills-${size}`);
      await allowed.click();
      await expect(allowed).toHaveCount(0);
    });
  });
}
