// Adds `artifact_version.source_attachment_id`: the attachment a version was
// copied from (a long attached text file made into an artifact, core
// attachment-artifacts.ts), NULL for every other version. Not a foreign key:
// like `message_id`, it may arrive by sync before its row. Existing versions
// stay NULL and nothing is backfilled, so no sync change is logged; the
// column syncs with the row like any other.
export const MIGRATION_061_ARTIFACT_VERSION_SOURCE_ATTACHMENT = `
ALTER TABLE artifact_version ADD COLUMN source_attachment_id TEXT;
`;
