import { basename, dirname, join } from 'node:path';
import type { OwnFolders } from '@otherbench/core/domain/own-folders.js';
import { realFolderPath } from './real-folder.js';

/**
 * This server's own folders, closed to every AI's file tools. `always` names what a chat's own folder inside them must
 * not open either: the folders there that hold sign-ins, keys or attachments, and each file a link may have put elsewhere.
 */
export function ownFoldersOf({ dbPath, secretsPath, dataDir }: { dbPath: string; secretsPath: string; dataDir: string }): OwnFolders {
  const secretsDir = dirname(secretsPath);
  const db = dbPath === ':memory:' ? [] : [...new Set([dbPath, realFolderPath(dbPath)])];
  return {
    folders: [dataDir, secretsDir],
    always: [
      ...db.flatMap((path) => ['', '-wal', '-shm', '-journal'].map((end) => path + end)),
      ...(db.length > 0 ? ['.attachments', '.codex'].map((end) => join(dataDir, basename(dbPath) + end)) : []),
      secretsPath,
      `${secretsPath}.key`,
      // Attachments from before each database had its own folder; the sign-in password, the devices' key and the HTTPS key.
      ...['attachments', 'login.json', 'device-key.json', 'remote-access'].map((name) => join(secretsDir, name)),
    ],
    library: join(dataDir, 'library'),
  };
}
