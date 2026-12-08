import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { BASE_URL } from '../playwright.config.js';
import { openPanelTab } from './code-panel.js';

/**
 * App repos and the Git tab (spec docs/superpowers/specs/2026-12-08-git-tab-design.md), through the real server
 * and a real git repo: a new app records its folder's remotes, the Code panel has a Git tab (and no Issues tab of
 * its own) with the remotes, stats and commits, remotes typed in the app form are saved, and an app whose folder
 * isn't on this machine offers the clone.
 *
 * The remotes are addresses nothing ever contacts: recording only reads `git remote -v`, and nothing here fetches,
 * pushes or clones (a clone from a folder on disk is refused outside the server's own tests, and CI has no network
 * remote to clone from). GitHub's views aren't covered: there is no `gh` in CI, and the app has no GitHub repo.
 */
const BRANCH = 'git-tab-e2e';
const ORIGIN = 'https://git.example.invalid/e2e/git-tab.git';
const SECOND = 'ssh://git@second.example.invalid/e2e/git-tab.git';

const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

let repo: string;

function git(...args: string[]): void {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

test.beforeEach(() => {
  test.skip(!hasGit, 'git is not installed');
  repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-e2e-gittab-')));
  git('init', '-q');
  git('symbolic-ref', 'HEAD', `refs/heads/${BRANCH}`);
  git('config', 'user.name', 'OtherBench E2E');
  git('config', 'user.email', 'e2e@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(repo, 'README.md'), '# Git tab e2e\n');
  git('add', 'README.md');
  git('commit', '-q', '-m', 'First commit of the git tab e2e');
  // A password in the folder's own config must never reach the app.
  git('remote', 'add', 'origin', ORIGIN.replace('https://', 'https://someone:hunter2@'));
  git('remote', 'add', 'second', SECOND);
});

test.afterEach(() => {
  if (!repo) return;
  try {
    rmSync(repo, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* best-effort cleanup */
  }
});

test('an app records its remotes, the Git tab shows them with its stats and commits, and remotes can be typed in the app form', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const appName = `Git Tab App ${suffix}`;
  const created = await request.post(`${BASE_URL}/api/apps`, { data: { name: appName, workspacePath: repo, githubRepo: null } });
  expect(created.ok()).toBeTruthy();
  const app = await created.json();
  expect(app.remotes).toEqual([
    { name: 'origin', url: ORIGIN },
    { name: 'second', url: SECOND },
  ]);
  expect(JSON.stringify(app)).not.toContain('hunter2');

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Chats' });
  await nav.getByTestId('mode-switch').getByRole('button', { name: 'Code' }).click();
  await nav.getByTestId(`group-heading-${app.id}`).getByRole('button', { name: new RegExp(`^${appName}`) }).click();
  await expect(page.getByTestId('app-home').getByRole('heading', { name: appName })).toBeVisible();
  // The repo is in order here, so the home has nothing to offer.
  await expect(page.getByTestId('app-home').getByTestId('repo-setup')).toHaveCount(0);

  const panel = page.getByTestId('code-panel');
  await expect(panel.getByTestId('code-panel-tab-issues')).toHaveCount(0);
  await openPanelTab(page, 'git', 'Git');
  const tab = panel.getByTestId('git-tab');

  // The header: the branch, and each remote without its scheme, user or password.
  await expect(tab.getByTestId('git-header-branch')).toHaveText(BRANCH);
  const remotes = tab.getByRole('list', { name: 'Remotes' });
  await expect(remotes.locator('li[data-remote="origin"]')).toContainText('git.example.invalid/e2e/git-tab');
  await expect(remotes.locator('li[data-remote="second"]')).toContainText('second.example.invalid/e2e/git-tab');
  await expect(tab).not.toContainText('hunter2');
  // Never fetched, and the one commit is on neither remote.
  await expect(remotes.locator('li[data-remote="origin"]')).toContainText('1 to push');
  await expect(tab.getByTestId('git-last-fetched')).toContainText('Never fetched');

  // Local stats, and no GitHub numbers for an app with no GitHub repo.
  await expect(tab.getByTestId('stat-commits')).toContainText('1');
  await expect(tab.getByTestId('stat-pulls')).toHaveCount(0);
  await expect(tab.getByTestId('stat-issues')).toHaveCount(0);
  await expect(tab.getByRole('img', { name: /Commits per week/ })).toBeVisible();

  // Changes: a new file shows there, in the embedded git panel, with the count on the heading.
  writeFileSync(join(repo, 'notes.txt'), 'new\n');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(tab.getByTestId('git-view-changes')).toContainText('1');
  await expect(tab.getByTestId('git-panel').getByRole('list', { name: 'Changed files' })).toContainText('notes.txt');

  // Commits: the log, and one commit's diff.
  await tab.getByTestId('git-view-commits').click();
  const row = tab.getByRole('list', { name: 'Commits' }).getByRole('button', { name: /First commit of the git tab e2e/ });
  await expect(row).toContainText('not pushed');
  await row.click();
  await expect(tab.getByTestId('commit-detail')).toContainText('README.md');
  await tab.getByRole('button', { name: 'Back to commits' }).click();

  // The view headings never scroll: the row is as wide as the panel lets it be, and no wider.
  const fits = await tab.getByRole('tablist', { name: 'Git views' }).evaluate((el) => el.scrollWidth <= el.clientWidth);
  expect(fits).toBe(true);

  // Push with two remotes asks which one; nothing is pushed until one is chosen.
  await tab.getByTestId('git-push').click();
  const form = tab.getByTestId('push-form');
  await expect(form).toContainText(`Push ${BRANCH} to which remote?`);
  await expect(form.getByRole('radio')).toHaveCount(2);
  await expect(form.getByRole('checkbox', { name: "Don't ask again for this app" })).not.toBeChecked();
  await form.getByRole('button', { name: 'Cancel' }).click();
  await expect(form).toHaveCount(0);

  const repoState = await (await request.get(`${BASE_URL}/api/apps/${app.id}/repo`)).json();
  expect(repoState.cloneRemote).toBe('origin');
  expect(repoState.folder).toMatchObject({ state: 'repo', differs: [] });

  // Remotes are typed by hand in the app form: a third one is added there and saved with the form.
  await page.getByTestId('app-home').getByRole('button', { name: 'Edit…' }).click();
  const appForm = page.getByTestId('app-view');
  const remotesField = appForm.getByRole('group', { name: 'Git remotes' });
  await expect(remotesField.getByRole('textbox', { name: 'Remote 1 address' })).toHaveValue(ORIGIN);
  await remotesField.getByRole('button', { name: 'Add remote' }).click();
  await remotesField.getByRole('textbox', { name: 'Remote 3 name' }).fill('github');
  await remotesField.getByRole('textbox', { name: 'Remote 3 address' }).fill('https://someone:hunter2@github.com/e2e/git-tab.git');
  await appForm.getByRole('button', { name: 'Save' }).click();
  // A password in a typed address is refused with the reason, and nothing is saved.
  await expect(appForm.getByRole('alert')).toContainText('no password or token');
  await remotesField.getByRole('textbox', { name: 'Remote 3 address' }).fill('git@github.com:e2e/git-tab.git');
  await appForm.getByRole('button', { name: 'Save' }).click();
  await expect(appForm).toHaveCount(0);
  const saved = await (await request.get(`${BASE_URL}/api/apps/${app.id}`)).json();
  expect(saved.remotes).toEqual([
    { name: 'origin', url: ORIGIN },
    { name: 'second', url: SECOND },
    { name: 'github', url: 'git@github.com:e2e/git-tab.git' },
  ]);
  // The folder doesn't have the new remote yet, so the Git tab offers to add it, showing the address it would add.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const setup = tab.getByTestId('repo-setup');
  await expect(setup).toContainText('github is not set in this folder');
  await expect(setup).toContainText('fixing adds: git@github.com:e2e/git-tab.git');
  await setup.getByRole('button', { name: 'Fix this folder' }).click();
  await expect(tab.getByRole('list', { name: 'Remotes' }).locator('li[data-remote="github"]')).toBeVisible();
});

test('an app whose folder is not on this machine offers to clone it, on its home and in the Git tab', async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8);
  const appName = `Git Tab Elsewhere ${suffix}`;
  const created = await request.post(`${BASE_URL}/api/apps`, { data: { name: appName, workspacePath: repo, githubRepo: null } });
  expect(created.ok()).toBeTruthy();
  const app = await created.json();
  // The folder goes, as on a machine that never had it; the app keeps the remotes it recorded.
  rmSync(repo, { recursive: true, force: true, maxRetries: 3 });

  const state = await (await request.get(`${BASE_URL}/api/apps/${app.id}/repo`)).json();
  expect(state.folder).toEqual({ state: 'empty', root: repo });
  expect(state.remotes.map((r: { name: string }) => r.name)).toEqual(['origin', 'second']);

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Chats' });
  await nav.getByTestId('mode-switch').getByRole('button', { name: 'Code' }).click();
  await nav.getByTestId(`group-heading-${app.id}`).getByRole('button', { name: new RegExp(`^${appName}`) }).click();

  const card = page.getByTestId('app-home').getByTestId('repo-setup');
  await expect(card).toContainText("This app's folder isn't on this machine yet.");
  await expect(card).toContainText(repo);
  await expect(card.getByRole('button', { name: 'Clone here' })).toBeEnabled();
  await expect(card).toContainText('Clones from origin, then adds second.');

  await openPanelTab(page, 'git', 'Git');
  const tab = page.getByTestId('code-panel').getByTestId('git-tab');
  await expect(tab.getByTestId('repo-setup').getByRole('button', { name: 'Clone here' })).toBeEnabled();
  // The stored remotes still show; there is nothing local to count, and the remote actions are off.
  await expect(tab.getByRole('list', { name: 'Remotes' }).locator('li')).toHaveCount(2);
  await expect(tab.getByTestId('git-stats')).toHaveCount(0);
  await expect(tab.getByRole('button', { name: 'Fetch' })).toBeDisabled();
  await expect(tab.getByTestId('git-push')).toBeDisabled();
});
