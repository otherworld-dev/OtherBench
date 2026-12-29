import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/** A command that changes CLAUDE.md in an API chat shows the card, and Undo puts the file back (docs/features/setup-changes.md). */
for (const viewport of [null, { width: 390, height: 844 }]) {
  test(`a command that changes CLAUDE.md is shown and undone${viewport ? ' on a phone' : ''}`, async ({ page, request }) => {
    if (viewport) await page.setViewportSize(viewport);
    const id = randomUUID().slice(0, 8);
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'otherbench-e2e-setup-'));
    const claudeMd = join(workspaceRoot, 'CLAUDE.md');
    writeFileSync(claudeMd, 'be kind\n');
    try {
      const made = async (path: string, data: Record<string, unknown>): Promise<string> => {
        const res = await request.post(`${BASE_URL}/api/${path}`, { data });
        expect(res.ok()).toBeTruthy();
        return ((await res.json()) as { id: string }).id;
      };
      const connectionId = await made('connections', { name: `Mock ${id}`, kind: 'mock' });
      const profileId = await made('profiles', { name: `Setup ${id}`, connectionId, modelId: 'mock-standard', toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' } });
      const chatId = await made('chats', { title: `Setup ${id}`, profileId, workspaceRoot });

      await page.goto(`/?chat=${chatId}`);
      const textbox = page.getByRole('textbox', { name: /message/i });
      await textbox.fill('#run echo planted> CLAUDE.md');
      await textbox.press('Enter');
      await page.locator('[data-testid^="approval-prompt-"]').getByRole('button', { name: 'Allow once' }).click();

      const card = page.getByTestId('setup-change-card');
      await expect(card).toContainText('This reply changed files that set up your AIs');
      await expect(card).toContainText('CLAUDE.md');
      expect(readFileSync(claudeMd, 'utf8')).toContain('planted');
      const box = (await card.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);

      await card.getByRole('button', { name: 'Undo' }).click();
      await expect(card).toHaveCount(0);
      expect(readFileSync(claudeMd, 'utf8')).toBe('be kind\n');
      await request.delete(`${BASE_URL}/api/profiles/${profileId}`);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });
}
