/**
 * A location's chat prefix (`Location.chatPrefix`): a path written in a chat
 * from somewhere other than this machine, like a Nextcloud path
 * `/Admin/Marketing/x.md`, that opens from this machine's folder for the
 * location when clicked. A message's text can come from anywhere (a guided
 * chat's text is written by staff), so what follows the prefix must stay
 * inside the folder: no `..`, no drive, no stream, no device.
 */

/** The longest a chat prefix may be. */
export const CHAT_PREFIX_MAX = 200;

/** Characters no part of a mapped path may hold: a stream or drive (`:`), a device (`?`), wildcards and NUL. */
const BAD_CHARS = /[:?*"<>|\0]/;

/** `/`-separated parts of `path`, with `\` read as `/`; empty parts dropped. */
function parts(path: string): string[] {
  return path.replace(/\\/g, '/').split('/').filter((p) => p !== '');
}

function badPart(part: string): boolean {
  return part === '.' || part === '..' || BAD_CHARS.test(part);
}

/**
 * The prefix as stored: from the root (`/`), `/` between parts, no trailing
 * `/` (except `/` itself). Throws, with a message for the user, when it isn't one.
 */
export function normaliseChatPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') && !trimmed.startsWith('\\')) throw new Error('A chat prefix starts with /, like / or /Admin.');
  if (/^[\\/]{2}/.test(trimmed)) throw new Error("A chat prefix can't start with //.");
  const p = parts(trimmed);
  if (p.some(badPart)) throw new Error("A chat prefix can't hold . or .. parts, or any of : ? * \" < > |.");
  const prefix = '/' + p.join('/');
  if (prefix.length > CHAT_PREFIX_MAX) throw new Error(`A chat prefix can be at most ${CHAT_PREFIX_MAX} characters.`);
  return prefix;
}

/**
 * The parts of `mentioned` after `prefix`, to join onto the location's
 * folder; null when it doesn't start with the prefix (a whole part at a time,
 * ignoring case, as Windows does), or names nothing past it, or holds a part
 * that could leave the folder. A path with a drive or a share never matches.
 */
export function partsUnderPrefix(mentioned: string, prefix: string): string[] | null {
  if (!/^[\\/]/.test(mentioned) || /^[\\/]{2}/.test(mentioned)) return null;
  const given = parts(mentioned);
  if (given.some(badPart)) return null;
  const want = parts(prefix);
  if (given.length <= want.length) return null;
  for (let i = 0; i < want.length; i++) {
    if (given[i]!.toLowerCase() !== want[i]!.toLowerCase()) return null;
  }
  return given.slice(want.length);
}

/** Locations with a prefix, longest prefix first, so `/Admin` is tried before `/`. */
export function byLongestPrefix<T extends { chatPrefix?: string }>(locations: readonly T[]): (T & { chatPrefix: string })[] {
  return locations
    .filter((l): l is T & { chatPrefix: string } => typeof l.chatPrefix === 'string')
    .sort((a, b) => parts(b.chatPrefix).length - parts(a.chatPrefix).length);
}
