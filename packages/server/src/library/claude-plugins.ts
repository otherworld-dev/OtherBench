import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { containPath } from '@otherbench/core/domain/paths.js';
import { parseSkill } from '@otherbench/core/domain/skills.js';
import { isNetworkPath, isWithin } from '../shared/notes-home.js';
import { localPath } from './local-path.js';

const MAX_BYTES = 4 * 1024 * 1024;

/**
 * The skills of the plugins that are installed for the user and switched on in one Claude config folder, by name, so
 * Claude Code isn't given a second copy of one. What is missing or can't be read counts as no plugin: Claude Code then
 * has the copy too, which does no harm. A plugin on for one project only isn't among them, nor one that comes from the
 * Claude account (`plugins/synced`), whose layout isn't documented.
 * What is on another computer, by its path or by a link, isn't looked at: only looking signs in there.
 *
 * `plugins/installed_plugins.json`: `{ plugins: { "name@marketplace": [{ scope, installPath }] } }` (an object instead
 * of the list in its first version). `settings.json`: `{ enabledPlugins: { "name@marketplace": true } }`.
 */
export async function pluginSkillNames(configDir: string): Promise<ReadonlySet<string>> {
  const names = new Set<string>();
  const enabled = objectOf(objectOf(await json(join(configDir, 'settings.json')))['enabledPlugins']);
  const installed = objectOf(objectOf(await json(join(configDir, 'plugins', 'installed_plugins.json')))['plugins']);
  for (const [plugin, entries] of Object.entries(installed)) {
    // A list is of the versions allowed, which is on as well.
    if (!Object.hasOwn(enabled, plugin) || !(enabled[plugin] === true || Array.isArray(enabled[plugin]))) continue;
    for (const entry of Array.isArray(entries) ? entries : [entries]) {
      const { scope, installPath } = objectOf(entry);
      if (scope !== undefined && scope !== 'user' && scope !== 'managed') continue;
      if (typeof installPath !== 'string' || !isAbsolute(installPath) || isNetworkPath(installPath)) continue;
      for (const name of await skillsIn(installPath)) names.add(name);
    }
  }
  return names;
}

/** A plugin's skills: in `skills`, in the folders its manifest names, or with neither the plugin itself. */
async function skillsIn(plugin: string): Promise<string[]> {
  const { skills } = objectOf(await json(join(plugin, '.claude-plugin', 'plugin.json')));
  const listed: string[] = [];
  for (const path of Array.isArray(skills) ? skills : [skills]) if (typeof path === 'string') listed.push(...(await inside(plugin, path)));
  const own = join(plugin, 'skills');
  const folders = [...((await isThere(own)) ? [own] : []), ...listed];
  if (folders.length === 0) return nameOf(plugin);
  const names: string[] = [];
  for (const folder of folders) {
    const itself = await nameOf(folder);
    names.push(...itself);
    if (itself.length > 0) continue;
    for (const child of await childrenOf(folder)) if (await isThere(join(folder, child, 'SKILL.md'))) names.push(child);
  }
  return names;
}

/** The name of the skill a folder itself is, or none. */
async function nameOf(folder: string): Promise<string[]> {
  const text = await read(join(folder, 'SKILL.md'));
  if (text === null) return [];
  const skill = parseSkill(text);
  return ['problem' in skill ? basename(folder) : skill.name];
}

/** The folder a manifest names, when it is in the plugin: judged by the text first, before anything there is looked at. */
async function inside(root: string, path: string): Promise<string[]> {
  if (isAbsolute(path) || isNetworkPath(path)) return [];
  const full = resolve(root, path);
  if (isNetworkPath(full) || !(full === resolve(root) || isWithin(root, full))) return [];
  if ((await localPath(full)) === null) return [];
  try {
    return [containPath(root, path)];
  } catch {
    return [];
  }
}

async function isThere(path: string): Promise<boolean> {
  const real = await localPath(path);
  return real !== null && stat(real).then(() => true, () => false);
}
async function childrenOf(folder: string): Promise<string[]> {
  const real = await localPath(folder);
  return real === null ? [] : readdir(real).catch(() => []);
}
const objectOf = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

async function read(path: string): Promise<string | null> {
  const real = await localPath(path);
  if (real === null) return null;
  try {
    const { size } = await stat(real);
    return size > MAX_BYTES ? null : await readFile(real, 'utf8');
  } catch {
    return null;
  }
}

async function json(path: string): Promise<unknown> {
  try {
    return JSON.parse((await read(path)) ?? 'null');
  } catch {
    return null;
  }
}
