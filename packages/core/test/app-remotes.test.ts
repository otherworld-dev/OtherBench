import { describe, expect, it } from 'vitest';
import {
  APP_REMOTES_MAX,
  diffRemotes,
  isRemoteName,
  isRemoteUrl,
  parseAppRemotes,
  pickCloneRemote,
  remoteLabel,
  sameRemoteUrl,
  sanitizeRemoteUrl,
  storableRemotes,
  usableRemotes,
} from '../src/domain/app-remotes.js';

describe('isRemoteUrl', () => {
  it.each([
    'https://github.com/owner/name.git',
    'https://git.example.com:3000/me/repo',
    'ssh://git@git.example.com/me/repo.git',
    'ssh://git.example.com:2222/me/repo.git',
    'git@github.com:owner/name.git',
  ])('takes %s', (url) => {
    expect(isRemoteUrl(url)).toBe(true);
  });

  it.each([
    ['a password in https', 'https://me:secret@github.com/o/n.git'],
    ['a token as the https user', 'https://ghp_abc@github.com/o/n.git'],
    ['a password in ssh', 'ssh://git:secret@host/o/n.git'],
    ['plain http', 'http://github.com/o/n.git'],
    ['the git protocol', 'git://github.com/o/n.git'],
    ['a file URL', 'file:///c/repos/n.git'],
    ['a transport helper', 'ext::sh -c "touch /tmp/pwned"'],
    ['a Windows path', 'C:\\repos\\n.git'],
    ['a POSIX path', '/srv/git/n.git'],
    ['a relative path', '../n.git'],
    ['an option', '--upload-pack=touch /tmp/pwned'],
    ['an option as the ssh host', 'ssh://-oProxyCommand=calc/x'],
    ['an option as the scp path', 'git@host:-oProxyCommand=calc'],
    ['a space', 'https://github.com/o/n .git'],
    ['a newline', 'https://github.com/o/n\n--upload-pack=x'],
    ['a NUL', 'https://github.com/o/n\0'],
    ['nothing', ''],
    ['a host with no user, scp-style', 'github.com:o/n.git'],
  ])('refuses %s', (_what, url) => {
    expect(isRemoteUrl(url)).toBe(false);
  });

  it('takes a local path only when the caller allows it, and never one with a newline', () => {
    expect(isRemoteUrl('/tmp/repo with space.git', { allowLocal: true })).toBe(true);
    expect(isRemoteUrl('C:\\Temp\\repo.git', { allowLocal: true })).toBe(true);
    expect(isRemoteUrl('/tmp/repo\n.git', { allowLocal: true })).toBe(false);
    expect(isRemoteUrl('\\\\server\\share\\repo.git', { allowLocal: true })).toBe(false);
    expect(isRemoteUrl('ext::sh', { allowLocal: true })).toBe(false);
  });

  it('refuses a URL longer than 2048 characters', () => {
    expect(isRemoteUrl(`https://github.com/o/${'n'.repeat(2048)}`)).toBe(false);
  });
});

describe('isRemoteName', () => {
  it('takes ordinary names and refuses ones git or argv would misread', () => {
    for (const ok of ['origin', 'github', 'up_stream', 'a.b-c', '_x']) expect(isRemoteName(ok)).toBe(true);
    for (const bad of ['', '-origin', '--force', '.hidden', 'a/b', 'a b', 'a..b', 'x.lock', 'x.', 'a\nb', 'n'.repeat(65)]) expect(isRemoteName(bad)).toBe(false);
  });
});

describe('sanitizeRemoteUrl', () => {
  it('takes a credential out of an https URL and a password out of an ssh one', () => {
    expect(sanitizeRemoteUrl('https://me:secret@github.com/o/n.git')).toBe('https://github.com/o/n.git');
    expect(sanitizeRemoteUrl('https://ghp_token@github.com/o/n.git')).toBe('https://github.com/o/n.git');
    expect(sanitizeRemoteUrl('ssh://git:secret@host/o/n.git')).toBe('ssh://git@host/o/n.git');
    expect(sanitizeRemoteUrl('  git@github.com:o/n.git  ')).toBe('git@github.com:o/n.git');
  });

  it('is null for a URL that still is not one OtherBench stores', () => {
    expect(sanitizeRemoteUrl('file:///x')).toBeNull();
    expect(sanitizeRemoteUrl('C:\\x')).toBeNull();
  });
});

describe('parseAppRemotes and usableRemotes', () => {
  it('reads a JSON string or a list, keeping each name once and at most the limit', () => {
    expect(parseAppRemotes('[{"name":"origin","url":"u1"},{"name":"origin","url":"u2"},{"name":"b","url":"u3"}]')).toEqual([
      { name: 'origin', url: 'u1' },
      { name: 'b', url: 'u3' },
    ]);
    const many = Array.from({ length: 12 }, (_, i) => ({ name: `r${i}`, url: 'u' }));
    expect(parseAppRemotes(many)).toHaveLength(APP_REMOTES_MAX);
  });

  it('reads anything malformed as no remotes', () => {
    for (const bad of ['not json', '{"name":"x"}', null, undefined, 7, [{ name: 1, url: 'u' }], [null], ['x']]) expect(parseAppRemotes(bad)).toEqual([]);
  });

  it('leaves out a synced remote whose name or URL may not reach git', () => {
    const remotes = [
      { name: 'origin', url: 'https://github.com/o/n.git' },
      { name: '--upload-pack=x', url: 'https://github.com/o/n.git' },
      { name: 'evil', url: 'ext::sh -c x' },
      { name: 'local', url: 'file:///etc' },
    ];
    expect(usableRemotes({ remotes })).toEqual([remotes[0]]);
    expect(usableRemotes({})).toEqual([]);
  });
});

describe('storableRemotes', () => {
  it("makes a folder's remotes storable and names the ones it left out", () => {
    expect(
      storableRemotes([
        { name: 'origin', url: 'https://me:pw@git.example.com/me/n.git' },
        { name: 'backup', url: '/mnt/backup/n.git' },
        { name: 'github', url: 'git@github.com:o/n.git' },
      ])
    ).toEqual({
      remotes: [
        { name: 'origin', url: 'https://git.example.com/me/n.git' },
        { name: 'github', url: 'git@github.com:o/n.git' },
      ],
      skipped: ['backup'],
    });
  });
});

describe('pickCloneRemote', () => {
  const remotes = [
    { name: 'github', url: 'a' },
    { name: 'origin', url: 'b' },
  ];
  it('is the stored choice, else origin, else the first, else none', () => {
    expect(pickCloneRemote(remotes, 'github')?.name).toBe('github');
    expect(pickCloneRemote(remotes, 'gone')?.name).toBe('origin');
    expect(pickCloneRemote(remotes, null)?.name).toBe('origin');
    expect(pickCloneRemote([remotes[0]!], null)?.name).toBe('github');
    expect(pickCloneRemote([], 'origin')).toBeNull();
  });
});

describe('diffRemotes', () => {
  it('is empty when they agree, a trailing .git or slash aside', () => {
    expect(sameRemoteUrl('https://h/o/n.git', 'https://h/o/n/')).toBe(true);
    expect(diffRemotes([{ name: 'origin', url: 'https://h/o/n.git' }], [{ name: 'origin', url: 'https://h/o/n' }])).toEqual([]);
  });

  it('names a missing remote, a different URL and one that is not stored', () => {
    expect(
      diffRemotes(
        [
          { name: 'origin', url: 'https://h/o/n' },
          { name: 'github', url: 'git@github.com:o/n.git' },
        ],
        [
          { name: 'origin', url: 'https://other/o/n' },
          { name: 'fork', url: 'https://h/me/n' },
        ]
      )
    ).toEqual([
      { name: 'origin', kind: 'url-differs', stored: 'https://h/o/n', here: 'https://other/o/n' },
      { name: 'github', kind: 'missing-here', stored: 'git@github.com:o/n.git', here: null },
      { name: 'fork', kind: 'not-stored', stored: null, here: 'https://h/me/n' },
    ]);
  });
});

describe('remoteLabel', () => {
  it('is host and path without scheme, user or .git', () => {
    expect(remoteLabel('https://github.com/o/n.git')).toBe('github.com/o/n');
    expect(remoteLabel('git@github.com:o/n.git')).toBe('github.com/o/n');
    expect(remoteLabel('ssh://git@git.example.com:2222/me/n.git')).toBe('git.example.com:2222/me/n');
  });
});
