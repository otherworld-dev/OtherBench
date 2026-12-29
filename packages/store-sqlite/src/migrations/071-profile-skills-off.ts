import type { Migration } from './types.js';

// The skills a profile's chats aren't offered (Profile.skillsOff), as a JSON array of names. Every profile made
// before gets an empty list. Like `browser_allowed_sites` (migration 042) it syncs with the rest of its row.
export const MIGRATION_071_PROFILE_SKILLS_OFF: Migration = {
  version: 71,
  name: '071-profile-skills-off',
  sql: `
ALTER TABLE profile ADD COLUMN skills_off TEXT NOT NULL DEFAULT '[]';
`,
};
