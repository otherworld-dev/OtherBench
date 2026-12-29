import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pluginSkillNames } from '../../src/library/claude-plugins.js';

let tmp: string;
let config: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-plugins-')));
  config = join(tmp, 'claude');
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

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
