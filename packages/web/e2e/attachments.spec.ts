import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';

/**
 * Real-browser verification for task 21 (attachments + capability
 * fallback). Everything else (upload/dedupe mechanics, the degrade-to-
 * extracted-text logic, the EngineRequest a vision-less profile actually
 * receives) is already covered by unit/integration tests
 * (packages/server/test/routes/attachments.test.ts,
 * packages/core/test/turn.test.ts) -- this file exists ONLY to prove the
 * two things that need a real DOM and a real drag/paste event to prove at
 * all:
 *
 *   1. Drag-and-drop and paste-to-attach actually work in a browser and
 *      produce a visible chip the user can remove before sending.
 *   2. When the composer's chosen profile lacks vision support, the
 *      degradation note actually renders on screen -- not silence.
 *
 * Uses the keyless mock connection (same technique as smoke.spec.ts) with
 * two profiles: one whose model declares vision support, one that doesn't.
 */

function uniqueSuffix(): string {
  return randomUUID().slice(0, 8);
}

async function seedProfiles(
  request: import('@playwright/test').APIRequestContext,
  suffix: string
): Promise<{ visionProfileName: string; noVisionProfileName: string }> {
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock ${suffix}`, kind: 'mock' } });
  expect(conn.ok()).toBeTruthy();
  const { id: connectionId } = await conn.json();

  const visionModel = await request.post(`${BASE_URL}/api/models`, {
    data: { connectionId, modelId: `vision-model-${suffix}`, displayName: `Vision Model ${suffix}`, supportsVision: true },
  });
  expect(visionModel.ok()).toBeTruthy();

  const noVisionModel = await request.post(`${BASE_URL}/api/models`, {
    data: { connectionId, modelId: `no-vision-model-${suffix}`, displayName: `No-Vision Model ${suffix}`, supportsVision: false },
  });
  expect(noVisionModel.ok()).toBeTruthy();

  const visionProfileName = `Vision Profile ${suffix}`;
  const visionProfile = await request.post(`${BASE_URL}/api/profiles`, {
    data: { name: visionProfileName, connectionId, modelId: `vision-model-${suffix}`, isDefault: true },
  });
  expect(visionProfile.ok()).toBeTruthy();

  const noVisionProfileName = `No-Vision Profile ${suffix}`;
  const noVisionProfile = await request.post(`${BASE_URL}/api/profiles`, {
    data: { name: noVisionProfileName, connectionId, modelId: `no-vision-model-${suffix}` },
  });
  expect(noVisionProfile.ok()).toBeTruthy();

  return { visionProfileName, noVisionProfileName };
}

/**
 * Constructs a real `File` + `DataTransfer` in the PAGE's own JS context
 * (not Node's) and dispatches `dragover` then `drop` directly on the
 * element matching `selector` -- the standard way to exercise a custom
 * (non-`<input type=file>`) drop zone in Playwright, since there is no real
 * OS-level drag to simulate against.
 */
async function dropFile(
  page: import('@playwright/test').Page,
  selector: string,
  filename: string,
  mime: string,
  content: string
): Promise<void> {
  await page.evaluate(
    ({ selector, filename, mime, content }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([content], filename, { type: mime }));
      const el = document.querySelector(selector);
      if (!el) throw new Error(`dropFile: no element matches "${selector}"`);
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    { selector, filename, mime, content }
  );
}

/** Same technique as `dropFile`, but for a `paste` ClipboardEvent on the composer's textarea. */
async function pasteFile(
  page: import('@playwright/test').Page,
  selector: string,
  filename: string,
  mime: string,
  content: string
): Promise<void> {
  await page.evaluate(
    ({ selector, filename, mime, content }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([content], filename, { type: mime }));
      const el = document.querySelector(selector);
      if (!el) throw new Error(`pasteFile: no element matches "${selector}"`);
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { selector, filename, mime, content }
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function chooseProfile(page: import('@playwright/test').Page, profileName: string): Promise<void> {
  // Inside the composer: a sidebar group heading's status ("2 replies ready · 1 replying") also has a "·" in its name.
  await page.getByTestId('composer-dropzone').getByRole('button', { name: /choose a profile|·/ }).click();
  // Anchored at the start: "Vision Profile <suffix>" would otherwise also
  // match as a SUBSTRING of "No-Vision Profile <suffix>" (Playwright's
  // getByRole name-as-regex is unanchored by default), hitting Playwright's
  // strict-mode "resolved to 2 elements" error.
  await page.getByRole('option', { name: new RegExp(`^${escapeRegExp(profileName)}`) }).click();
}

test('drag-and-drop attaches a file, shows a removable chip, and the sent message carries the attachment (visible on the user\'s own message)', async ({ page, request }) => {
  const suffix = uniqueSuffix();
  const { visionProfileName } = await seedProfiles(request, suffix);

  await page.goto('/');
  await page.getByRole('button', { name: '+ New chat' }).click();
  await chooseProfile(page, visionProfileName);

  await dropFile(page, '[data-testid="composer-dropzone"]', 'holiday.png', 'image/png', 'x'.repeat(200));

  // The chip appears before sending, with a working remove button.
  const chip = page.getByTestId('attachment-chip');
  await expect(chip).toBeVisible();
  await expect(chip).toContainText('holiday.png');
  await expect(page.getByRole('button', { name: /remove holiday.png/i })).toBeVisible();

  const textbox = page.getByRole('textbox', { name: /message/i });
  await textbox.fill('What do you see?');
  await textbox.press('Enter');

  // The chip is cleared from the composer after sending...
  await expect(page.getByTestId('composer-dropzone').getByTestId('attachment-chip')).toHaveCount(0);
  // ...and reappears attached to the user's own message in the thread, next
  // to its text -- decision #5's "visible chip per attachment", surviving
  // the round trip through the server and back.
  await expect(page.getByTestId('thread-scroll').getByText('What do you see?')).toBeVisible();
  await expect(page.locator('article[data-role="user"]').getByTestId('attachment-chip')).toBeVisible();
});

test('an attached image opens full size from the composer and, after sending, from the message -- over the whole window, even after a reload', async ({ page, request }) => {
  const suffix = uniqueSuffix();
  const { visionProfileName } = await seedProfiles(request, suffix);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

  await page.goto('/');
  await page.getByRole('button', { name: '+ New chat' }).click();
  await chooseProfile(page, visionProfileName);
  await page.getByTestId('composer-file-input').setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });

  async function expectFullWindowPreview(open: import('@playwright/test').Locator): Promise<void> {
    await open.click();
    const dialog = page.getByTestId('image-lightbox');
    await expect(page.getByTestId('image-lightbox-full')).toBeVisible();
    expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, ...page.viewportSize() });
    // On top as well as the right size: the corners are where the sidebar and the composer's neighbours would show through.
    const onTop = await dialog.evaluate((el) => {
      const { innerWidth: w, innerHeight: h } = window;
      return [[1, 1], [w - 1, 1], [1, h - 1], [w - 1, h - 1]].every(([x, y]) => {
        const hit = document.elementFromPoint(x ?? 0, y ?? 0);
        return hit !== null && el.contains(hit);
      });
    });
    expect(onTop).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }

  await expectFullWindowPreview(page.getByTestId('composer-dropzone').getByRole('button', { name: 'Preview dot.png' }));

  const textbox = page.getByRole('textbox', { name: /message/i });
  await textbox.fill('What do you see?');
  await textbox.press('Enter');

  const sent = page.locator('article[data-role="user"]').getByRole('button', { name: /^Preview / });
  await expectFullWindowPreview(sent);

  await page.reload();
  await expectFullWindowPreview(sent);
});

test('paste-to-attach works, and a profile without vision support shows the degradation note on its reply -- not silence', async ({ page, request }) => {
  const suffix = uniqueSuffix();
  const { noVisionProfileName } = await seedProfiles(request, suffix);

  await page.goto('/');
  await page.getByRole('button', { name: '+ New chat' }).click();
  await chooseProfile(page, noVisionProfileName);

  const textbox = page.getByRole('textbox', { name: /message/i });
  await pasteFile(page, 'textarea[aria-label="Message"]', 'pasted.png', 'image/png', 'y'.repeat(200));
  await expect(page.getByTestId('attachment-chip')).toBeVisible();

  await textbox.fill('Describe this image');
  await textbox.press('Enter');

  // The mock provider replies regardless -- what matters here is that the
  // assistant's own reply carries an honest, visible note that the image
  // was degraded, because THIS profile's model has no vision support.
  const note = page.locator('article[data-role="assistant"]').getByRole('note');
  await expect(note).toBeVisible();
  await expect(note).toContainText('does not support image input');
  await expect(note).toContainText('pasted.png');
});

test('a text file too long to send whole becomes an artifact: a card under the message opens it, and the reply says so', async ({ page, request }) => {
  const suffix = uniqueSuffix();
  // A model that can use tools: the artifact tool is what reads the file, so a model without it gets the cut text.
  const conn = await request.post(`${BASE_URL}/api/connections`, { data: { name: `Mock tools ${suffix}`, kind: 'mock' } });
  expect(conn.ok()).toBeTruthy();
  const { id: connectionId } = await conn.json();
  expect((await request.post(`${BASE_URL}/api/models`, { data: { connectionId, modelId: `tools-model-${suffix}`, displayName: `Tools Model ${suffix}`, supportsTools: true } })).ok()).toBeTruthy();
  const visionProfileName = `Tools Profile ${suffix}`;
  expect((await request.post(`${BASE_URL}/api/profiles`, { data: { name: visionProfileName, connectionId, modelId: `tools-model-${suffix}`, isDefault: true } })).ok()).toBeTruthy();
  // 150,000 characters: over the 100,000 an upload keeps as text.
  const script = Array.from({ length: 5000 }, (_, i) => `Write-Host "line ${String(i + 1).padStart(10, '0')}"`).join('\r\n');

  await page.goto('/');
  await page.getByRole('button', { name: '+ New chat' }).click();
  await chooseProfile(page, visionProfileName);
  // No type from the browser, as Windows gives a .ps1: the extension is what makes it text.
  await page.getByTestId('composer-file-input').setInputFiles({ name: 'deploy.ps1', mimeType: 'application/octet-stream', buffer: Buffer.from(script, 'utf8') });
  await expect(page.getByTestId('composer-dropzone').getByTestId('attachment-chip')).toContainText('deploy.ps1');

  const textbox = page.getByRole('textbox', { name: /message/i });
  await textbox.fill('Tidy this script');
  await textbox.press('Enter');

  const thread = page.getByTestId('thread-scroll');
  await expect(thread.getByText('saved it as the artifact "deploy"')).toBeVisible();
  const card = page.locator('article[data-role="user"]').getByRole('button', { name: /deploy\.ps1.*saved as an artifact/i });
  await expect(card).toBeVisible();

  await card.click();
  const viewer = page.getByRole('complementary', { name: 'Viewer' });
  await expect(viewer.getByText('line 0000000001')).toBeVisible();
});
