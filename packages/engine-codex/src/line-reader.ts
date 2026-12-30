/**
 * Splits a stream into lines at `\n` only: node:readline would also split at U+2028, which JSON leaves as it is
 * inside a string. Works on bytes, so a character cut in two by a chunk is put back together, and joins a line's
 * pieces once, so one of many megabytes (an image, a long diff) isn't copied again for every chunk.
 */
export class LineReader {
  private pieces: Buffer[] = [];
  private held = 0;
  private stopped = false;

  /** `onTooLong` is called once for a line over `maxBytes`; nothing is read after it. */
  constructor(
    private readonly onLine: (line: string) => void,
    private readonly onTooLong: () => void,
    private readonly maxBytes: number
  ) {}

  push(chunk: Buffer): void {
    let from = 0;
    while (!this.stopped) {
      const end = chunk.indexOf(0x0a, from);
      const piece = chunk.subarray(from, end === -1 ? undefined : end);
      if (this.held + piece.length > this.maxBytes) {
        this.stopped = true;
        this.pieces = [];
        this.onTooLong();
        return;
      }
      this.pieces.push(piece);
      this.held += piece.length;
      if (end === -1) return;
      const line = Buffer.concat(this.pieces, this.held).toString('utf8');
      this.pieces = [];
      this.held = 0;
      from = end + 1;
      this.onLine(line);
    }
  }
}
