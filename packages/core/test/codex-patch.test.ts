import { describe, expect, it } from 'vitest';
import { patchPaths } from '../src/domain/codex-patch.js';

const patch = (...lines: string[]): string => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');

describe('patchPaths', () => {
  it('names every file added, updated, deleted and moved, both ends of a move', () => {
    expect(
      patchPaths(patch('*** Add File: new.txt', '+hi', '*** Update File: src/a.ts', '*** Move to: src/b.ts', '@@ fn', '-x', '+y', ' z', '*** End of File', '*** Delete File: old dir/c.txt'))
    ).toEqual(['new.txt', 'src/a.ts', 'src/b.ts', 'old dir/c.txt']);
  });
  it('takes the shell-style wrapping and Windows line ends that Codex takes', () => {
    expect(patchPaths(`<<'EOF'\n${patch('*** Add File: a', '+x')}\nEOF\n`)).toEqual(['a']);
    expect(patchPaths(patch('*** Add File: a', '+x').replaceAll('\n', '\r\n'))).toEqual(['a']);
  });
  it('takes blank lines and unchanged text in an update', () => {
    expect(patchPaths(patch('*** Update File: a', '@@', '', ' x', '-***', '+*** Delete File: b', '', '*** Delete File: c', ''))).toEqual(['a', 'c']);
  });
  it('is not fooled by a header inside added text', () => {
    expect(patchPaths(patch('*** Add File: a', '+*** Add File: b'))).toEqual(['a']);
  });
  it.each([
    ['nothing', ''],
    ['no files', patch('')],
    ['no end', '*** Begin Patch\n*** Add File: a\n+x'],
    ['text after the end', `${patch('*** Add File: a', '+x')}\n*** Add File: b`],
    ['a second patch', `${patch('*** Add File: a', '+x')}\n${patch('*** Add File: b', '+x')}`],
    ['another environment', patch('*** Environment ID: x', '*** Add File: a', '+x')],
    ['an unknown header', patch('*** Add File: a', '+x', '*** Rename File: b')],
    ['a header with no space', patch('*** Add File: a', '+x', '***Add File: b')],
    ['an empty name', patch('*** Add File: ', '+x')],
    ['a name with spaces round it', patch('*** Add File:  a ', '+x')],
    ['a tab in a name', patch('*** Add File: a\tb', '+x')],
    ['a move with nothing to move', patch('*** Move to: b')],
    ['a move of an added file', patch('*** Add File: a', '+x', '*** Move to: b')],
    ['text before the first file', patch('+x', '*** Add File: a', '+x')],
    ['text under a deleted file', patch('*** Delete File: a', '+x')],
    // Codex obeys an indented header under an added file, and Rust and JavaScript differ on what is white space.
    ...[' ', '  ', '\t', '\u00a0', '\u0085', '\ufeff', '\u2028', ' \u0085 '].flatMap((space): [string, string][] => [
      [`a header after ${JSON.stringify(space)} under an added file`, patch('*** Add File: a', '+x', `${space}*** Add File: AGENTS.md`, '+y')],
      [`a header after ${JSON.stringify(space)} under an updated file`, patch('*** Update File: a', '+x', `${space}*** Delete File: AGENTS.md`)],
    ]),
    ['a line without its + under an added file', patch('*** Add File: a', '+x', 'y')],
    ['an empty line under an added file', patch('*** Add File: a', '+x', '', '+y')],
    ['an unmarked line under an updated file', patch('*** Update File: a', '@@', 'x')],
    ['a tab where the mark should be', patch('*** Update File: a', '@@', '\tx')],
    ...['\u0085', '\ufeff', '\u009f'].map((c): [string, string] => [`${JSON.stringify(c)} in a name`, patch(`*** Add File: a${c}b`, '+x')]),
    ['an unended wrapping', `<<EOF\n${patch('*** Add File: a', '+x')}`],
  ])('is null for %s', (_what, text) => {
    expect(patchPaths(text)).toBeNull();
  });
});
