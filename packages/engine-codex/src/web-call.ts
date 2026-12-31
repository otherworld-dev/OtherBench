/**
 * Codex's own web tool, as its hook tells of it (0.180.0): one call can hold several searches, and opens, link clicks,
 * finds and looks at pages. OpenAI does the work, so nothing of it is in the sandbox and each call needs a yes.
 */
export const WEB_TOOL = 'webrun';

export type WebCall =
  | { name: 'WebSearch'; args: { query: string } }
  /** It names an address itself, which can carry anything out. */
  | { name: 'WebFetch'; args: { url: string } }
  | { refused: string };

const UNREAD: WebCall = { refused: "OtherBench couldn't read this web call, so it was refused. Send plain searches (search_query), or open, click, find or screenshot for a page." };

type Fields = Record<string, unknown>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const isNumber = (value: unknown): value is number => typeof value === 'number';
const isShort = (value: unknown): boolean => value === 'short' || value === 'medium' || value === 'long';
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);

interface Kind {
  must: Record<string, (value: unknown) => boolean>;
  may?: Record<string, (value: unknown) => boolean>;
  says(entry: Fields): string;
}

const QUERY: Kind = {
  must: { q: isText },
  may: { recency: isNumber, domains: isTexts },
  says: ({ q, recency, domains }) => `${String(q)}${isNumber(recency) ? ` (from the last ${recency} days)` : ''}${isTexts(domains) && domains.length > 0 ? ` (on ${domains.join(', ')})` : ''}`,
};
const KINDS: Record<string, Kind> = {
  search_query: QUERY,
  literature_search_query: QUERY,
  image_query: QUERY,
  open: { must: { ref_id: isText }, may: { lineno: isNumber }, says: (e) => `open ${String(e.ref_id)}${isNumber(e.lineno) ? ` at line ${e.lineno}` : ''}` },
  click: { must: { ref_id: isText, id: isNumber }, says: (e) => `follow link ${String(e.id)} on ${String(e.ref_id)}` },
  find: { must: { ref_id: isText, pattern: isText }, says: (e) => `find "${String(e.pattern)}" on ${String(e.ref_id)}` },
  screenshot: { must: { ref_id: isText, pageno: isNumber }, says: (e) => `look at page ${String(e.pageno)} of ${String(e.ref_id)}` },
};

/** What a call asks for, for its card. Anything this version isn't known to send is refused: a card couldn't show it. */
export function webCall(input: unknown): WebCall {
  if (!isObject(input)) return UNREAD;
  const says: string[] = [];
  const urls = new Set<string>();
  let onlyUrls = true;
  for (const [field, value] of Object.entries(input)) {
    // An empty field asks for nothing.
    if (value === null || (field === 'response_length' && isShort(value))) continue;
    const kind = Object.hasOwn(KINDS, field) ? KINDS[field] : undefined;
    if (!kind || !Array.isArray(value)) return UNREAD;
    for (const entry of value as unknown[]) {
      if (!isObject(entry) || !fits(entry, kind)) return UNREAD;
      const { ref_id: ref } = entry;
      if (isText(ref) && !/^\w+$/.test(ref)) {
        const url = webAddress(ref);
        if (url === null) return UNREAD;
        // The card shows an address and nothing else, so nothing else may go with one.
        if (field !== 'open' || isNumber(entry.lineno)) return { refused: 'Open a page by its address alone first. Then use the id that gives for anything more on the page.' };
        urls.add(url);
      } else onlyUrls = false;
      says.push(kind.says(entry));
    }
  }
  if (says.length === 0) return UNREAD;
  if (urls.size === 0) return { name: 'WebSearch', args: { query: says.join('; ') } };
  if (!onlyUrls) return { refused: 'Search the web and open pages by their address in separate calls: they are allowed separately.' };
  return { name: 'WebFetch', args: { url: [...urls].join(' ') } };
}

function fits(entry: Fields, { must, may = {} }: Kind): boolean {
  if (!Object.entries(must).every(([field, is]) => is(entry[field]))) return false;
  return Object.entries(entry).every(([field, value]) => Object.hasOwn(must, field) || (Object.hasOwn(may, field) && (value === null || may[field]!(value))));
}

function webAddress(text: string): string | null {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}
