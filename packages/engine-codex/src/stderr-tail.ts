import { StringDecoder } from 'node:string_decoder';

const REMOVED = '[removed]';

/** `text` with anything that looks like a sign-in token or an API key taken out: what Codex says can end up in a chat or a log. */
export function withoutTokens(text: string): string {
  return text
    .replace(/\b(Bearer\s+)[^\s"',]+/gi, `$1${REMOVED}`)
    .replace(/((?:access|refresh|id)_token["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, `$1${REMOVED}`)
    .replace(/eyJ[\w-]{8,}(?:\.[\w-]+)*/g, REMOVED)
    .replace(/(?<![A-Za-z0-9])sk-[\w-]{8,}/g, REMOVED);
}

/** The end of what a process wrote to stderr, at most `max` characters. */
export class StderrTail {
  private readonly decoder = new StringDecoder('utf8');
  private kept = '';
  private cut = false;

  constructor(private readonly max: number) {}

  push(chunk: Buffer): void {
    const all = this.kept + this.decoder.write(chunk);
    this.cut ||= all.length > this.max;
    this.kept = all.slice(-this.max);
  }

  text(): string {
    // Cut anywhere, the first line may begin inside a token, which then no longer looks like one.
    const whole = this.cut ? this.kept.slice(this.kept.indexOf('\n') + 1 || this.kept.length) : this.kept;
    return withoutTokens(whole).trim();
  }
}
