import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "./queue.js";

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe("AsyncEventQueue", () => {
  it("yields pushed items then ends on close", async () => {
    const q = new AsyncEventQueue<number>();
    q.push(1);
    q.push(2);
    q.close();
    expect(await collect(q)).toEqual([1, 2]);
  });

  it("delivers an item pushed after the consumer is waiting", async () => {
    const q = new AsyncEventQueue<string>();
    const collected = collect(q);
    q.push("a");
    q.close();
    expect(await collected).toEqual(["a"]);
  });

  it("ignores pushes after close", async () => {
    const q = new AsyncEventQueue<number>();
    q.push(1);
    q.close();
    q.push(2);
    expect(await collect(q)).toEqual([1]);
  });
});
