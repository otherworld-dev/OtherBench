import { describe, expect, it } from 'vitest';
import { giteaRepoFromRemote, giteaRepoFromRemotes, isGiteaHost } from '../src/domain/gitea.js';

describe('giteaRepoFromRemote', () => {
  it('reads the host, owner and name from each form of address', () => {
    expect(giteaRepoFromRemote('https://git.example.com/me/swarf.git')).toEqual({ host: 'git.example.com', owner: 'me', repo: 'swarf' });
    expect(giteaRepoFromRemote('https://Git.Example.com:3000/me/swarf/')).toEqual({ host: 'git.example.com:3000', owner: 'me', repo: 'swarf' });
    expect(giteaRepoFromRemote('git@git.example.com:me/swarf.git')).toEqual({ host: 'git.example.com', owner: 'me', repo: 'swarf' });
    // An ssh remote's port is the ssh port; the API is on https, so it is left off.
    expect(giteaRepoFromRemote('ssh://git@git.example.com:2222/me/swarf.git')).toEqual({ host: 'git.example.com', owner: 'me', repo: 'swarf' });
  });

  it('is never a GitHub remote', () => {
    expect(giteaRepoFromRemote('https://github.com/o/r.git')).toBeNull();
    expect(giteaRepoFromRemote('git@github.com:o/r.git')).toBeNull();
    expect(giteaRepoFromRemote('https://gist.github.com/o/r.git')).toBeNull();
  });

  it('is null for anything that is not exactly an owner and a name on a host', () => {
    for (const url of [
      '',
      'https://git.example.com/just-one',
      'https://git.example.com/a/b/c',
      'https://git.example.com/../etc',
      'https://git.example.com/me/..',
      'http://git.example.com/me/swarf.git',
      'file:///srv/git/me/swarf.git',
      'C:\repos\me\swarf',
      'https://me:secret@git.example.com/me/swarf.git',
      'https://git.example.com/me/sw arf',
      'https://git.example.com/me/swarf?x=1',
    ]) {
      expect(giteaRepoFromRemote(url), url).toBeNull();
    }
  });
});

describe('giteaRepoFromRemotes', () => {
  it('prefers origin, else the first that names one, and skips GitHub', () => {
    const github = { name: 'github', url: 'git@github.com:o/swarf.git' };
    const mirror = { name: 'mirror', url: 'https://mirror.example.com/me/swarf.git' };
    const origin = { name: 'origin', url: 'https://git.example.com/me/swarf.git' };
    expect(giteaRepoFromRemotes([github, mirror, origin])?.host).toBe('git.example.com');
    expect(giteaRepoFromRemotes([github, mirror])?.host).toBe('mirror.example.com');
    expect(giteaRepoFromRemotes([github])).toBeNull();
    expect(giteaRepoFromRemotes([])).toBeNull();
  });
});

describe('isGiteaHost', () => {
  it('takes a host with an optional port and nothing else', () => {
    for (const ok of ['git.example.com', 'git.example.com:3000', 'localhost', '192.168.1.10:3000']) expect(isGiteaHost(ok), ok).toBe(true);
    for (const bad of ['', 'git.example.com/x', 'me@git.example.com', '-oProxy', 'a b', 'git..example.com', 'https://git.example.com', 'git.example.com:', 'git.example.com:abc']) expect(isGiteaHost(bad), bad).toBe(false);
  });
});
