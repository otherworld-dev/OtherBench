import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pluginSkillNames } from '../../src/library/claude-plugins.js';

/** Every path looked at. One on another computer is refused here, so nothing can reach out. `links`: where a link is said to point. */
const hooks = vi.hoisted((): { seen: string[]; links: Map<string, string> } => ({ seen: [], links: new Map() }));
const watched = vi.hoisted(() => <T extends object>(real: T, names: string[]): T => {
  const out = { ...real } as Record<string, unknown>;
  for (const name of names) {
    const act = (real as Record<string, unknown>)[name] as (...args: unknown[]) => unknown;
    const watching = (...args: unknown[]): unknown => {
      hooks.seen.push(String(args[0]));
      if (/^[\\/]{2}/.test(String(args[0]))) throw new Error('a network path was touched');
      return name.startsWith('readlink') && hooks.links.has(String(args[0])) ? hooks.links.get(String(args[0])) : act(...args);
    };
    out[name] = Object.assign(watching, act);
  }
  return { ...out, default: out } as unknown as T;
});
vi.mock('node:fs/promises', async (original) => watched(await original<typeof import('node:fs/promises')>(), ['stat', 'lstat', 'readdir', 'readFile', 'readlink']));
vi.mock('node:fs', async (original) => watched(await original<typeof import('node:fs')>(), ['lstatSync', 'realpathSync', 'statSync']));

let tmp: string;
let config: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-plugins-')));
  config = join(tmp, 'claude');
});
afterEach(() => {
  hooks.links.clear();
  rmSync(tmp, { recursive: true, force: true });
});

function put(path: string, content: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}
const at = (plugin: string, ...rest: string[]): string => join(config, 'plugins', 'cache', 'market', plugin, '1.0.0', ...rest);
const skill = (name: string): string => `---\nname: ${name}\ndescription: d\n---\nx`;
const setUp = (plugins: Record<string, unknown>, enabledPlugins: Record<string, unknown>): void => {
  put(join(config, 'plugins', 'installed_plugins.json'), { version: 2, plugins });
  put(join(config, 'settings.json'), { env: {}, enabledPlugins });
};
const user = (plugin: string) => [{ scope: 'user', installPath: at(plugin), version: '1.0.0' }];
const names = async () => [...(await pluginSkillNames(config))].sort();

it('gives the skills of plugins that are installed for the user and on', async () => {
  for (const plugin of ['on', 'off', 'unsaid', 'local', 'pinned', 'old']) put(at(plugin, 'skills', `${plugin}-skill`, 'SKILL.md'), skill(`${plugin}-skill`));
  put(at('on', 'skills', 'not-one', 'readme.md'), 'x');
  setUp(
    { 'on@market': user('on'), 'off@market': user('off'), 'unsaid@market': user('unsaid'), 'local@market': [{ scope: 'local', projectPath: tmp, installPath: at('local') }], 'pinned@market': user('pinned'), 'old@market': { installPath: at('old') } },
    // `gone` is on, but not installed.
    { 'on@market': true, 'off@market': false, 'local@market': true, 'pinned@market': ['1.0.0'], 'old@market': true, 'gone@market': true }
  );
  expect(await names()).toEqual(['old-skill', 'on-skill', 'pinned-skill']);
});

it('reads the folders a manifest names, and a plugin that is a skill itself', async () => {
  put(at('more', '.claude-plugin', 'plugin.json'), { name: 'more', skills: ['./extra', './one', '../../../../../../outside'] });
  put(at('more', 'skills', 'a', 'SKILL.md'), skill('a'));
  put(at('more', 'extra', 'b', 'SKILL.md'), skill('b'));
  put(at('more', 'one', 'SKILL.md'), skill('c'));
  put(join(tmp, 'outside', 'd', 'SKILL.md'), skill('d'));
  put(at('single', 'SKILL.md'), skill('e'));
  setUp({ 'more@market': user('more'), 'single@market': user('single') }, { 'more@market': true, 'single@market': true });
  expect(await names()).toEqual(['a', 'b', 'c', 'e']);
});

it('counts what is missing or broken as no plugin', async () => {
  expect(await names()).toEqual([]);
  put(join(config, 'settings.json'), '{ "enabledPlugins": { "a@m": true }, ');
  put(join(config, 'plugins', 'installed_plugins.json'), 'null');
  expect(await names()).toEqual([]);
  setUp({ 'a@m': [null, 7, { scope: 'user' }, { scope: 'user', installPath: 'relative' }, { scope: 'user', installPath: join(tmp, 'gone') }], 'b@m': null }, { 'a@m': true, 'b@m': true });
  expect(await names()).toEqual([]);
});

it.runIf(process.platform === 'win32')('looks at nothing on another computer, or out of the plugin, that a manifest or the list of plugins names', async () => {
  const far = ['\\\\far.invalid\\share\\s', '//far.invalid/share/s', '\\\\?\\UNC\\far.invalid\\share', '\\??\\UNC\\far.invalid\\share'];
  const outside = join(tmp, 'outside');
  put(join(outside, 'SKILL.md'), skill('outside'));
  put(at('p', 'skills', 'a', 'SKILL.md'), skill('a'));
  put(at('p', '.claude-plugin', 'plugin.json'), { name: 'p', skills: [...far, outside, '../../../../../../outside', '/outside'] });
  setUp({ 'p@market': user('p'), ...Object.fromEntries(far.map((path, n) => [`f${n}@market`, [{ scope: 'user', installPath: path }]])) }, { 'p@market': true, ...Object.fromEntries(far.map((_, n) => [`f${n}@market`, true])) });
  hooks.seen.length = 0;
  expect(await names()).toEqual(['a']);
  expect(hooks.seen.filter((path) => path.includes('far.invalid') || path.includes('outside') || path.startsWith('\\\\'))).toEqual([]);
});

it.runIf(process.platform === 'win32')('follows a link to a folder here, but none that says it leads to another computer', async () => {
  const near = join(tmp, 'near');
  put(join(near, 'b', 'SKILL.md'), skill('b'));
  put(at('p', '.claude-plugin', 'plugin.json'), { name: 'p', skills: ['./extra'] });
  put(at('q', '.claude-plugin', 'plugin.json'), { name: 'q', skills: ['./extra'] });
  put(at('q', 'extra', 'c', 'SKILL.md'), skill('c'));
  for (const link of [at('p', 'skills'), at('p', 'extra'), at('q', 'skills')]) symlinkSync(near, link, 'junction');
  hooks.links.set(at('p', 'skills'), '\\\\far.invalid\\share').set(at('p', 'extra'), '\\\\far.invalid\\share');
  setUp({ 'p@market': user('p'), 'q@market': user('q') }, { 'p@market': true, 'q@market': true });
  hooks.seen.length = 0;
  expect(await names()).toEqual(expect.arrayContaining(['b', 'c']));
  expect(hooks.seen.filter((path) => path.startsWith(at('p', 'skills') + sep) || path.startsWith(at('p', 'extra') + sep))).toEqual([]);
});
