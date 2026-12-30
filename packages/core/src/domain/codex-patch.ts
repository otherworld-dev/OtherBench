// All that Unicode or JavaScript calls white space: the two differ in the last two here.
const SPACE_BEFORE = /^[\s\u0085\ufeff]+/;
/** The lines there may be under each kind of header. */
const BODY = { none: /^$/, Delete: /^$/, Add: /^\+/, Update: /^($|[-+ ]|@@)/ };

/**
 * The files a Codex patch (`apply_patch`) touches, or null when it can't be read with certainty; a patch that is null
 * must be refused. A file that is moved gives both its names.
 *
 * Codex takes an indented header for a header in some places and for text in others (seen with 0.180.0), so a patch
 * with one is refused, as is any line that doesn't belong where it is.
 */
export function patchPaths(patch: string): string[] | null {
  const lines = patch.replaceAll('\r\n', '\n').trim().split('\n');
  // Codex also takes a patch wrapped as a shell would write it.
  const wrap = /^<<(['"]?)(\w+)\1$/.exec(lines[0] ?? '');
  if (wrap) {
    if (lines.at(-1) !== wrap[2]) return null;
    lines.pop();
    lines.shift();
  }
  if (lines.length < 3 || lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return null;

  const paths: string[] = [];
  let hunk: 'Add' | 'Update' | 'Delete' | null = null;
  for (const line of lines.slice(1, -1)) {
    if (!line.startsWith('***')) {
      if (line.replace(SPACE_BEFORE, '').startsWith('***') || !BODY[hunk ?? 'none'].test(line)) return null;
      continue;
    }
    if (line === '*** End of File' && hunk === 'Update') continue;
    // What follows the name is part of the name.
    const header = /^\*\*\* (?:(Add|Update|Delete) File|(Move to)): (.*)$/.exec(line);
    const path = header?.[3] ?? '';
    // eslint-disable-next-line no-control-regex
    if (!header || path === '' || path !== path.trim() || /[\u0000-\u001f\u007f-\u009f\ufeff]/.test(path)) return null;
    if (header[2] !== undefined && hunk !== 'Update') return null;
    if (header[1] !== undefined) hunk = header[1] as 'Add' | 'Update' | 'Delete';
    paths.push(path);
  }
  return paths.length > 0 ? [...new Set(paths)] : null;
}
