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

/** Lines of exactly `bytes` including the trailing newline, so byte offsets in the
 * assertions below are arithmetic rather than guesses. */
function paddedLine(n: number, bytes: number): string {
  const head = `{"n":${n},"pad":"`;
  const tail = '"}\n';
  return head + "a".repeat(bytes - head.length - tail.length) + tail;
}

describe("FileTailer bounded backfill", () => {
  it("starts the first poll near EOF instead of reading the whole file", async () => {
    const path = await tmpFile("big.jsonl");
    const body = Array.from({ length: 100 }, (_v, i) => paddedLine(i, 1024)).join("");
    await writeFile(path, body);
    const tailer = new FileTailer(path, { backfillBytes: 2048 });
    await tailer.poll();
    // The window opens at size-2048 (the start of line 98) minus one byte, so the
    // dropped fragment is only the previous line's newline: lines 98 and 99 survive.
    const lines = await drain(tailer, 2);
    expect(lines.map((l) => (JSON.parse(l) as { n: number }).n)).toEqual([98, 99]);
    expect(tailer.offset).toBe(body.length);
  });

  it("never emits a truncated fragment when the window opens mid-line", async () => {
    const path = await tmpFile("mid.jsonl");
    await writeFile(path, Array.from({ length: 20 }, (_v, i) => paddedLine(i, 1000)).join(""));
    // 3500 bytes back from EOF lands inside line 16, so its head must be discarded.
    const tailer = new FileTailer(path, { backfillBytes: 3500 });
    await tailer.poll();
    const lines = await drain(tailer, 3);
    expect(lines.map((l) => (JSON.parse(l) as { n: number }).n)).toEqual([17, 18, 19]);
  });

  it("emits the most recent backfillLines when the window holds more", async () => {
    const path = await tmpFile("cap.jsonl");
    await writeFile(path, Array.from({ length: 50 }, (_v, i) => paddedLine(i, 100)).join(""));
    const tailer = new FileTailer(path, { backfillLines: 5 });
    await tailer.poll();
    const lines = await drain(tailer, 5);
    expect(lines.map((l) => (JSON.parse(l) as { n: number }).n)).toEqual([45, 46, 47, 48, 49]);
  });

  it("resumes exactly from an explicit startOffset", async () => {
    const path = await tmpFile("resume.jsonl");
    const seen = '{"n":1}\n{"n":2}\n';
    await writeFile(path, seen);
    await appendFile(path, '{"n":3}\n');
    const tailer = new FileTailer(path, { startOffset: seen.length });
    await tailer.poll();
    const lines = await drain(tailer, 1);
    expect(lines).toEqual(['{"n":3}']);
  });

  it("chunks reads larger than maxChunkBytes and emits a spanning line once", async () => {
    const path = await tmpFile("chunk.jsonl");
    const long = `{"pad":"${"b".repeat(500)}"}`;
    await writeFile(path, `${long}\n{"n":2}\n`);
    const tailer = new FileTailer(path, { maxChunkBytes: 64 });
    await tailer.poll();
    const lines = await drain(tailer, 2);
    expect(lines).toEqual([long, '{"n":2}']);
  });

  it("does not corrupt a multi-byte character split across a chunk boundary", async () => {
    const path = await tmpFile("utf8.jsonl");
    // "é" is two bytes; place it so the 16-byte chunk boundary falls between them.
    const line = `{"t":"${"x".repeat(9)}é"}`;
    await writeFile(path, `${line}\n`);
    // "é" occupies bytes 15..16, so the first 16-byte chunk ends inside it.
    expect(Buffer.from(line, "utf8").subarray(15, 17)).toEqual(Buffer.from("é", "utf8"));
    const tailer = new FileTailer(path, { maxChunkBytes: 16 });
    await tailer.poll();
    const lines = await drain(tailer, 1);
    expect(lines).toEqual([line]);
    expect(lines[0]).not.toContain("�");
  });

  it("re-reads from zero when the file is truncated after a non-zero start", async () => {
    const path = await tmpFile("rotate.jsonl");
    await writeFile(path, Array.from({ length: 20 }, (_v, i) => paddedLine(i, 200)).join(""));
    const tailer = new FileTailer(path, { backfillBytes: 400 });
    await tailer.poll();
    expect(tailer.offset).toBe(4000);
    await writeFile(path, '{"n":0}\n'); // rotation: smaller than the current offset
    await tailer.poll();
    const lines = await drain(tailer, 3);
    expect(lines.map((l) => (JSON.parse(l) as { n: number }).n)).toEqual([18, 19, 0]);
    expect(tailer.offset).toBe(8);
  });

  it("emits each line exactly once when two polls overlap", async () => {
    const path = await tmpFile("concurrent.jsonl");
    await writeFile(path, Array.from({ length: 10 }, (_v, i) => paddedLine(i, 40)).join(""));
    const tailer = new FileTailer(path, { maxChunkBytes: 8 });
    await Promise.all([tailer.poll(), tailer.poll()]);
    tailer.stop(); // close the queue so the drain below terminates
    const seen: string[] = [];
    for await (const line of tailer.lines) seen.push(line);
    expect(seen.map((l) => (JSON.parse(l) as { n: number }).n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("resuming inside a discarded fragment does not emit its tail as a line", async () => {
    const path = await tmpFile("frag-resume.jsonl");
    await writeFile(path, "x".repeat(200)); // one long line, no newline yet
    const first = new FileTailer(path, { backfillBytes: 50 });
    await first.poll(); // window opens mid-line: nothing is emitted
    const resumeAt = first.offset;
    await appendFile(path, 'yy\n{"n":2}\n');

    const second = new FileTailer(path, { startOffset: resumeAt });
    await second.poll();
    const lines = await drain(second, 1);
    expect(lines).toEqual(['{"n":2}']); // never "yy"
  });

  it("offset excludes a buffered partial line so a resume re-reads it", async () => {
    const path = await tmpFile("partial-offset.jsonl");
    await writeFile(path, '{"n":1}\n{"par');
    const tailer = new FileTailer(path, { backfillBytes: 1024 });
    await tailer.poll();
    expect(tailer.offset).toBe(8); // 8 bytes consumed, the 5-byte fragment is not
  });
});
