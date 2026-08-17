/** Single-consumer async queue: push items, close to end iteration. */
export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  /**
   * Items buffered because no consumer was waiting for them.
   *
   * A consumer reads this to tell "catching up" from "live": a producer that
   * pushes a whole window synchronously leaves the rest of it here while the
   * first item is being handled, so `pending === 0` means the consumer has seen
   * everything produced so far. The claude-tail mirror resolves a transcript's
   * branches per batch on exactly that signal.
   */
  get pending(): number {
    return this.items.length;
  }

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let waiter: ((r: IteratorResult<T>) => void) | undefined;
    while ((waiter = this.waiters.shift())) {
      waiter({ value: undefined as never, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift() as T;
        continue;
      }
      if (this.closed) return;
      const result = await new Promise<IteratorResult<T>>((resolve) =>
        this.waiters.push(resolve),
      );
      if (result.done) return;
      yield result.value;
    }
  }
}
