import { basename, dirname, join } from 'node:path';
import type { OwnFolders } from '@otherbench/core/domain/own-folders.js';
import { realFolderPath } from './real-folder.js';

/** What OtherBench keeps beside `secrets.json`: the sign-in password, the devices' key, and the folders of the HTTPS keys. */
export const LOGIN_FILE = 'login.json';
export const DEVICE_KEY_FILE = 'device-key.json';
export const HTTPS_DIR = 'https';
export const REMOTE_ACCESS_DIR = 'remote-access';

/**
 * This server's own folders, closed to every AI's file tools. `secrets` names what a chat's own folder inside them must
 * not open either, and `always` each of those that a link may have put elsewhere. The database's `.imported` folder isn't
 * among them: projects are given its documents to read.
 */
export function ownFoldersOf({ dbPath, secretsPath, dataDir }: { dbPath: string; secretsPath: string; dataDir: string }): OwnFolders {
  const secretsDir = dirname(secretsPath);
  const db = dbPath === ':memory:' ? [] : [...new Set([join(realFolderPath(dirname(dbPath)), basename(dbPath)), realFolderPath(dbPath)])];
  const file = basename(secretsPath);
  const secrets = [
    ...db.map((path) => {
      const name = basename(path);
      return { folder: dirname(path), names: [name, `${name}-wal`, `${name}-shm`, `${name}-journal`, `${name}.before-schema-*`, `${name}.attachments/`, `${name}.codex/`, '*.attachments/', '*.codex/'] };
    }),
    {
      folder: realFolderPath(secretsDir),
      // A `.*` is for the file being written before it takes the name; `attachments` is from before each database had its own.
      names: [...[file, LOGIN_FILE, DEVICE_KEY_FILE].flatMap((name) => [name, `${name}.*`]), `${file}.key`, 'node-*.key', 'node-*.crt', `${HTTPS_DIR}/`, `${REMOTE_ACCESS_DIR}/`, 'attachments/'],
    },
  ];
  const told = new Set<string>();
  return {
    folders: [dataDir, secretsDir],
    always: secrets.flatMap(({ folder, names }) => names.filter((name) => !name.includes('*')).map((name) => join(folder, name))),
    secrets,
    onUnresolved: (path) => {
      if (told.has(path)) return;
      told.add(path);
      console.warn(`[otherbench-server] couldn't find where "${path}" really is, so every AI's file tools are refused everything until it can be: they are kept out of OtherBench's own folders.`);
    },
    library: join(dataDir, 'library'),
  };
}
