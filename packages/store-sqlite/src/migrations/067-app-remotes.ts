import type { Migration } from './types.js';

// An app's git remotes (spec 2026-12-08-git-tab-design): each remote's name and URL as JSON text, and the one a clone
// starts from. They sync as part of the app row, so a machine without the app's folder can clone the repo and add
// every remote. NULL means none, which is what every existing app has until its folder is read. Adding a column
// doesn't touch hlc, so nothing is logged for sync here.
export const MIGRATION_067_APP_REMOTES: Migration = {
  version: 67,
  name: '067-app-remotes',
  sql: `
ALTER TABLE app ADD COLUMN remotes TEXT NULL;
ALTER TABLE app ADD COLUMN clone_remote TEXT NULL;
`,
};
