import { expect, type Locator, type Page } from '@playwright/test';

/**
 * An Inspector section by title, opened if it was closed. Most sections start
 * closed; one whose body reports a problem opens itself, so only click a
 * header that is still collapsed. It can open itself between that look and the
 * click, which then closes it, so look again until it is open.
 */
export async function openInspectorSection(page: Page, title: string): Promise<Locator> {
  const section = page.getByRole('complementary', { name: 'Inspector' }).getByRole('heading', { name: title }).locator('xpath=ancestor::section[1]');
  const toggle = section.getByRole('button', { name: new RegExp(`^${title}`) });
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  return section;
}
