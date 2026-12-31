/** What is pushed, for one reader, until `end`. */
export class EventQueue<T> implements AsyncIterable<T> {
  private readonly waiting: T[] = [];
  private ended = false;
  private wake: () => void = () => {};

  /** Whether what is pushed is still read. */
  get open(): boolean {
    return !this.ended;
  }

  push(...events: T[]): void {
    if (this.ended) return;
    this.waiting.push(...events);
    this.wake();
  }

  /** What was pushed is still read. */
  end(): void {
    this.ended = true;
    this.wake();
  }

  /** Ends it with nothing more to read, and gives what was still to be. */
  drop(): T[] {
    this.end();
    return this.waiting.splice(0);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for (;;) {
      while (this.waiting.length > 0) yield this.waiting.shift()!;
      if (this.ended) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }
}
