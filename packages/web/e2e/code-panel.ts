import { expect, type Page } from '@playwright/test';

const NEXTCLOUD_PARTS = new Set(['deck', 'wiki', 'links']);

/**
 * Selects a code panel tab by its id, from the strip or, when the panel is too
 * narrow to show it, from the More tabs menu. `label` is the tab's name as the
 * menu lists it. Deck, Wiki and Links are parts of the Nextcloud tab: that tab
 * opens, then its switcher (when more than one part is on) picks the part.
 */
export async function openPanelTab(page: Page, id: string, label: string): Promise<void> {
  const panel = page.getByTestId('code-panel');
  if (NEXTCLOUD_PARTS.has(id)) {
    await openPanelTab(page, 'nextcloud', 'Nextcloud');
    // With only one part on there is no switcher, and that part is already open.
    const part = panel.getByTestId(`nextcloud-part-${id}`);
    if ((await panel.getByRole('group', { name: 'Nextcloud' }).count()) === 0) return;
    await part.click();
    await expect(part).toHaveAttribute('aria-pressed', 'true');
    return;
  }
  const tab = panel.getByTestId(`code-panel-tab-${id}`);
  if (await tab.isVisible()) await tab.click();
  else {
    await panel.getByRole('button', { name: 'More tabs' }).click();
    await page.getByRole('menuitem', { name: label }).click();
  }
  await expect(panel.getByTestId(`code-panel-tab-${id}`)).toHaveAttribute('aria-selected', 'true');
}
