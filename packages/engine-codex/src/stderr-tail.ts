import { StringDecoder } from 'node:string_decoder';

const REMOVED = '[removed]';

/** What Codex says, made fit for a chat or a log. */
export type Redact = (text: string) => string;

/** One for a process: `secrets` are the ones it was given. */
export const redactor = (secrets: readonly string[]): Redact => (text) => withoutTokens(text, secrets);

/**
 * `text` with every one of `secrets` taken out, then anything that looks like a sign-in token, an API key or the user
 * name and password in an address. A named token is found however it was printed: as JSON, as JSON inside a JSON
 * string (`\"refresh_token\":\"...\"`), or by Rust's debug format (`refresh_token: Some("...")`). Where it can't be
 * told where a secret ends, too much goes and not too little.
 */
export function withoutTokens(text: string, secrets: readonly string[] = []): string {
  let clean = text;
  // Longest first, or one that begins with another would leave its end behind.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) clean = clean.replace(exactly(secret), REMOVED);
  return clean
    // An address, up to its last @.
    .replace(/(:\/\/)[^\s"<>]*@/g, `$1${REMOVED}@`)
    // The same in parts. In quotes that are themselves escaped, or single, the end isn't sure, so the rest of the line goes.
    .replace(/(\b(?:username|password)["']?\s*[:=]\s*(?:Some\(\s*)?")(?:\\.|[^"\\])*/gi, `$1${REMOVED}`)
    .replace(/(\b(?:username|password)\\*["']?\s*[:=]\s*(?:Some\(\s*)?(?:\\+["']|')).*/gi, `$1${REMOVED}`)
    .replace(/\b(Bearer\s+)[^\s"',\\]+/gi, `$1${REMOVED}`)
    .replace(/((?:access|refresh|id)_token\\*["']?\s*[:=]\s*(?:Some\(\s*)?\\*["']?)[^\s"'&,})\\]+/gi, `$1${REMOVED}`)
    .replace(/eyJ[\w-]{8,}(?:\.[\w-]+)*/g, REMOVED)
    .replace(/(?<![A-Za-z0-9])(?:sk-|rt[_.])[\w.-]{8,}/g, REMOVED);
}

/** A short one only as a word of its own: a user name like `ann` would otherwise be cut out of `planned`. */
function exactly(secret: string): RegExp {
  const plain = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(secret.length < SHORT ? `(?<![A-Za-z0-9])${plain}(?![A-Za-z0-9])` : plain, 'g');
}
const SHORT = 8;

/** The values in `env` whose names say they are secret, but for very short ones, and what a proxy's address holds. */
export function secretValues(env: Readonly<Record<string, string>>): string[] {
  const values = Object.entries(env).flatMap(([name, value]) => {
    if (/(?<!NO_)PROXY/i.test(name)) return [value, ...userInfo(value)];
    return /TOKEN|SECRET|KEY|PASS|AUTH|CREDENTIAL/i.test(name) && value.length >= SHORT ? [value] : [];
  });
  return [...new Set(values)].filter((value) => value !== '');
}

/** The user name and password in an address, as they are there and in each form they may be printed in. */
function userInfo(address: string): string[] {
  const rest = address.replace(/^[a-z][\w+.-]*:\/\//i, '');
  const at = rest.lastIndexOf('@');
  if (at === -1) return [];
  const given = rest.slice(0, at);
  const colon = given.indexOf(':');
  const [user = '', password = ''] = (colon === -1 ? [given] : [given.slice(0, colon), given.slice(colon + 1)]).map(decoded);
  const basic = Buffer.from(`${user}:${password}`).toString('base64');
  return [given, ...(colon === -1 ? [given] : [given.slice(0, colon), given.slice(colon + 1)]), basic, ...[user, password].flatMap((part) => [part, encodeURIComponent(part), JSON.stringify(part).slice(1, -1)])];
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The end of what a process wrote to stderr, at most `max` characters. */
export class StderrTail {
  private readonly decoder = new StringDecoder('utf8');
  private kept = '';
  private cut = false;

  constructor(
    private readonly max: number,
    private readonly redact: Redact = redactor([])
  ) {}

  push(chunk: Buffer): void {
    const all = this.kept + this.decoder.write(chunk);
    this.cut ||= all.length > this.max;
    this.kept = all.slice(-this.max);
  }

  text(): string {
    // Cut anywhere, the first line may begin inside a token, which then no longer looks like one.
    const whole = this.cut ? this.kept.slice(this.kept.indexOf('\n') + 1 || this.kept.length) : this.kept;
    // eslint-disable-next-line no-control-regex
    return this.redact(whole.replace(/\u001b\[[\d;]*[A-Za-z]/g, '')).trim();
  }
}
