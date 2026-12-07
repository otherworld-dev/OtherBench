import type { Migration } from './types.js';

// A location's chat prefix (docs/features/v2-machines-and-sync.md): a path in a chat that starts with it, like a Nextcloud path
// `/Admin/x.md`, opens from this machine's folder for the location when clicked. Synced with the location's name.
export const MIGRATION_064_LOCATION_CHAT_PREFIX: Migration = {
  version: 64,
  name: '064-location-chat-prefix',
  sql: `ALTER TABLE location ADD COLUMN chat_prefix TEXT NULL;`,
};
