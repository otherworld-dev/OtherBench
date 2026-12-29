import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createProjectTrust, MAX_TRUSTED_FOLDERS } from '../../src/library/trust.js';

function settings(first: unknown = null) {
  const values = new Map<string, unknown>([['projectLibraryTrust', first]]);
  return {
    values,
    getValue: (key: string): unknown => values.get(key) ?? null,
    setValue: (key: string, value: unknown): void => void values.set(key, JSON.parse(JSON.stringify(value))),
  };
}
const skills = join(process.cwd(), 'Project', '.agents', 'skills');
const commands = join(process.cwd(), 'Project', '.agents', 'commands');

describe('project trust', () => {
  it('allows one folder as it is, and not another or a later state of it', () => {
    const store = settings();
    const trust = createProjectTrust(store);
    expect(trust.allowed(skills, 'h1')).toBe(false);
    trust.allow(skills, 'h1');
    expect(trust.allowed(skills, 'h1')).toBe(true);
    expect(trust.allowed(skills, 'h2')).toBe(false);
    expect(trust.allowed(commands, 'h1')).toBe(false);
    trust.allow(commands, 'h3');
    trust.allow(skills, 'h2');
    expect([trust.allowed(skills, 'h1'), trust.allowed(skills, 'h2'), trust.allowed(commands, 'h3')]).toEqual([false, true, true]);
    expect(trust.folders().map((folder) => folder.toLowerCase())).toEqual([commands, skills].map((folder) => folder.toLowerCase()));
    // Kept, not held in memory.
    expect(createProjectTrust(store).allowed(skills, 'h2')).toBe(true);
  });

  it('takes an allow back, but knows the folder still, so what was made of it can be cleared away', () => {
    const store = settings();
    const trust = createProjectTrust(store);
    trust.allow(skills, 'h1');
    trust.allow(commands, 'h2');
    expect(trust.allowedFolders()).toEqual([skills, commands]);
    trust.takeBack(skills.toUpperCase() === skills || process.platform !== 'win32' ? skills : skills.toUpperCase());
    expect(trust.allowed(skills, 'h1')).toBe(false);
    expect(trust.allowed(skills, '')).toBe(false);
    expect(trust.allowedFolders()).toEqual([commands]);
    expect(createProjectTrust(store).folders()).toContain(skills);
    trust.takeBack(`${skills}-never`);
    expect(trust.folders()).toHaveLength(2);
    trust.allow(skills, 'h1');
    expect(trust.allowed(skills, 'h1')).toBe(true);
  });

  it('takes two spellings of a folder as one', () => {
    const trust = createProjectTrust(settings());
    trust.allow(skills, 'h1');
    expect(trust.allowed(`${skills}${sep}`, 'h1')).toBe(true);
    expect(trust.allowed(join(skills, '..', 'skills'), 'h1')).toBe(true);
    expect(trust.allowed(skills.toUpperCase(), 'h1')).toBe(process.platform === 'win32');
    if (process.platform === 'win32') expect(trust.allowed(skills.replaceAll('\\', '/'), 'h1')).toBe(true);
  });

  it.each([['text'], [7], [[]], [{ [skills]: 7 }], [{ [skills]: { hash: 7 } }]])('reads a damaged value %j as nothing allowed, and can be allowed again', (damaged) => {
    const trust = createProjectTrust(settings(damaged));
    expect(trust.allowed(skills, 'h1')).toBe(false);
    trust.allow(skills, 'h1');
    expect(trust.allowed(skills, 'h1')).toBe(true);
  });

  it('never allows an empty hash, and forgets the folders allowed longest ago', () => {
    const trust = createProjectTrust(settings());
    trust.allow(skills, '');
    expect(trust.allowed(skills, '')).toBe(false);
    for (let i = 0; i <= MAX_TRUSTED_FOLDERS; i++) trust.allow(`${skills}${i}`, 'h');
    expect(trust.allowed(`${skills}0`, 'h')).toBe(false);
    expect(trust.allowed(`${skills}1`, 'h')).toBe(true);
  });
});
