import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileTailer } from "./tail.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function tmpFile(name: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-tail-"));
  dirs.push(d);
  return join(d, name);
}
async function drain(tailer: FileTailer, n: number): Promise<string[]> {
  const out: string[] = [];
  for await (const line of tailer.lines) { out.push(line); if (out.length === n) break; }
  return out;
}

describe("FileTailer", () => {
  it("emits existing lines on the first poll (backfill)", async () => {
    const path = await tmpFile("a.jsonl");
    await writeFile(path, '{"n":1}\n{"n":2}\n');
    const tailer = new FileTailer(path);
    await tailer.poll();
    const lines = await drain(tailer, 2);
    expect(lines).toEqual(['{"n":1}', '{"n":2}']);
  });

  it("emits only newly appended complete lines on later polls", async () => {
    const path = await tmpFile("b.jsonl");
    await writeFile(path, '{"n":1}\n');
    const tailer = new FileTailer(path);
    await tailer.poll();
    await appendFile(path, '{"n":2}\n{"n":3}\n');
    await tailer.poll();
    const lines = await drain(tailer, 3);
    expect(lines).toEqual(['{"n":1}', '{"n":2}', '{"n":3}']);
  });

  it("buffers a partial line until its newline arrives", async () => {
    const path = await tmpFile("c.jsonl");
    await writeFile(path, '{"par');
    const tailer = new FileTailer(path);
    await tailer.poll(); // no complete line yet
    await appendFile(path, 'tial":true}\n');
    await tailer.poll();
    const lines = await drain(tailer, 1);
    expect(lines).toEqual(['{"partial":true}']);
  });

  it("does not throw when the file does not exist yet", async () => {
    const path = await tmpFile("missing.jsonl");
    const tailer = new FileTailer(path);
    await expect(tailer.poll()).resolves.toBeUndefined();
  });

  it("stop() closes the line stream so iteration terminates", async () => {
    const path = await tmpFile("d.jsonl");
    await writeFile(path, '{"n":1}\n');
    const tailer = new FileTailer(path);
    await tailer.poll();
    const collected: string[] = [];
    const done = (async () => { for await (const line of tailer.lines) collected.push(line); })();
    tailer.stop();
    await done; // resolves only if the queue was closed
    expect(collected).toEqual(['{"n":1}']);
  });
});
