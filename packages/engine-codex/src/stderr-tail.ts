import { StringDecoder } from 'node:string_decoder';

const REMOVED = '[removed]';

/**
 * `text` with anything that looks like a sign-in token, an API key or the user name and password in an address taken out, and every one of `secrets` as it is:
 * what Codex says can end up in a chat or a log. A named token is found however it was printed: as JSON, as JSON
 * inside a JSON string (`\"refresh_token\":\"...\"`), or by Rust's debug format (`refresh_token: Some("...")`).
 */
export function withoutTokens(text: string, secrets: readonly string[] = []): string {
  let clean = text;
  // Longest first, or one that begins with another would leave its end behind.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) clean = clean.replaceAll(secret, REMOVED);
  return clean
    // In an address, wherever it came from: a proxy's, or a repository's. Rust prints one in parts too (`password: Some("...")`).
    .replace(/(:\/\/)[^\s/"'`<>]+@/g, `$1${REMOVED}@`)
    .replace(/(\b(?:username|password)\\*["']?\s*[:=]\s*(?:Some\(\s*)?\\*(["']))(?:(?!\2)[^\\]|\\(?!\2))+/gi, `$1${REMOVED}`)
    .replace(/\b(Bearer\s+)[^\s"',\\]+/gi, `$1${REMOVED}`)
    .replace(/((?:access|refresh|id)_token\\*["']?\s*[:=]\s*(?:Some\(\s*)?\\*["']?)[^\s"'&,})\\]+/gi, `$1${REMOVED}`)
    .replace(/eyJ[\w-]{8,}(?:\.[\w-]+)*/g, REMOVED)
    .replace(/(?<![A-Za-z0-9])(?:sk-|rt[_.])[\w.-]{8,}/g, REMOVED);
}

/** The values in `env` whose names say they are secret, a proxy's address among them, which can hold a password. Very short ones are left: taking those out would garble ordinary text. */
export function secretValues(env: Readonly<Record<string, string>>): string[] {
  return Object.entries(env)
    .filter(([name, value]) => value.length >= 8 && /TOKEN|SECRET|KEY|PASS|AUTH|CREDENTIAL|(?<!NO_)PROXY/i.test(name))
    .map(([, value]) => value);
}

/** The end of what a process wrote to stderr, at most `max` characters. */
export class StderrTail {
  private readonly decoder = new StringDecoder('utf8');
  private kept = '';
  private cut = false;

  constructor(
    private readonly max: number,
    private readonly secrets: readonly string[] = []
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
    return withoutTokens(whole.replace(/\u001b\[[\d;]*[A-Za-z]/g, ''), this.secrets).trim();
  }
}
