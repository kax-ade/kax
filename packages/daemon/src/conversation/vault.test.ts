import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CaptureLoop, DEFAULT_CLEANUP_PERIOD_DAYS, TranscriptVault, cleanupThreat, readCleanupPeriodDays } from "./vault.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-vault-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;

describe("readCleanupPeriodDays", () => {
  it("reads a usable retention setting and rejects everything else", () => {
    expect(readCleanupPeriodDays({ cleanupPeriodDays: 45 })).toBe(45);
    expect(readCleanupPeriodDays({})).toBeUndefined();
    expect(readCleanupPeriodDays({ cleanupPeriodDays: 0 })).toBeUndefined();
    expect(readCleanupPeriodDays({ cleanupPeriodDays: "45" })).toBeUndefined();
    expect(readCleanupPeriodDays(null)).toBeUndefined();
  });
});

describe("cleanupThreat", () => {
  it("counts down to the vendor's own sweep", () => {
    const now = 100 * DAY;
    expect(cleanupThreat({ cleanupPeriodDays: 30, modifiedAt: now - 25 * DAY, now }))
      .toEqual({ daysLeft: 5, threatened: true });
    expect(cleanupThreat({ cleanupPeriodDays: 30, modifiedAt: now - 1 * DAY, now }))
      .toEqual({ daysLeft: 29, threatened: false });
  });

  it("never reports a negative countdown for a transcript already past the window", () => {
    const now = 100 * DAY;
    expect(cleanupThreat({ cleanupPeriodDays: 30, modifiedAt: now - 90 * DAY, now }).daysLeft).toBe(0);
  });

  it("falls back to the vendor's default when settings say nothing", () => {
    const now = 100 * DAY;
    expect(cleanupThreat({ modifiedAt: now, now }).daysLeft).toBe(DEFAULT_CLEANUP_PERIOD_DAYS);
  });
});

describe("TranscriptVault capture", () => {
  it("appends only what is new, using the copy's own size as the offset", async () => {
    const dir = tempDir();
    const source = join(dir, "src.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    writeFileSync(source, `{"a":1}\n`);

    const first = await vault.capture("claude", "n-1", source);
    expect(first.copied).toBe(8);
    writeFileSync(source, `{"a":1}\n{"b":2}\n`);
    const second = await vault.capture("claude", "n-1", source);
    expect(second.copied).toBe(8);
    expect(readFileSync(vault.copyPath("claude", "n-1"), "utf8")).toBe(`{"a":1}\n{"b":2}\n`);
  });

  it("copies nothing when the vendor has written nothing new", async () => {
    const dir = tempDir();
    const source = join(dir, "src.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    writeFileSync(source, `{"a":1}\n`);
    await vault.capture("claude", "n-1", source);
    expect((await vault.capture("claude", "n-1", source)).copied).toBe(0);
  });

  it("never truncates the copy when the vendor file shrank", async () => {
    // A source shorter than the copy was swept and recreated, not rewritten. The copy is the
    // durable one — following it backwards would destroy the very history it exists to keep.
    const dir = tempDir();
    const source = join(dir, "src.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    writeFileSync(source, `{"a":1}\n{"b":2}\n`);
    await vault.capture("claude", "n-1", source);
    writeFileSync(source, `{"c":3}\n`);

    const result = await vault.capture("claude", "n-1", source);
    expect(result).toMatchObject({ copied: 0, sourceShrank: true });
    expect(readFileSync(vault.copyPath("claude", "n-1"), "utf8")).toBe(`{"a":1}\n{"b":2}\n`);
  });

  it("refuses to splice a recreated transcript onto the copy", async () => {
    // A source that was swept and recreated grows past the copy's size again. Appending its tail
    // from the stale offset would join two unrelated histories in one file, which no size check can
    // notice — so the bytes at the boundary are compared.
    const dir = tempDir();
    const source = join(dir, "src.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    writeFileSync(source, `{"a":1}\n{"b":2}\n`);
    await vault.capture("claude", "n-1", source);
    writeFileSync(source, `{"x":9}\n{"y":9}\n{"z":9}\n`);

    const result = await vault.capture("claude", "n-1", source);
    expect(result).toMatchObject({ copied: 0, sourceShrank: true });
    expect(readFileSync(vault.copyPath("claude", "n-1"), "utf8")).toBe(`{"a":1}\n{"b":2}\n`);
  });

  it("copies a delta larger than one read chunk in a single pass", async () => {
    // The final pass at teardown gets one chance; a chunked copy that stopped after one read would
    // lose the tail it was supposed to save.
    const dir = tempDir();
    const source = join(dir, "src.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    const line = `${"x".repeat(4095)}\n`;
    writeFileSync(source, line.repeat(600)); // ~2.4 MiB, over the 1 MiB chunk
    const result = await vault.capture("claude", "n-1", source);
    expect(result.copied).toBe(line.length * 600);
    expect(result.size).toBe(line.length * 600);
  });

  it("keeps vendors in separate directories, matching their own naming", async () => {
    const vault = new TranscriptVault(join(tempDir(), "vault"));
    expect(vault.copyPath("claude", "n-1").endsWith(join("claude", "n-1.jsonl"))).toBe(true);
    expect(vault.copyPath("codex", "n-1").endsWith(join("codex", "n-1.jsonl"))).toBe(true);
  });
});

describe("TranscriptVault restore", () => {
  it("materializes a swept transcript back into the vendor directory", async () => {
    // Durability layer 3: plain `claude --resume` then works on a conversation older than the
    // vendor's own retention window.
    const dir = tempDir();
    const source = join(dir, "vendor", "n-1.jsonl");
    mkdirSync(join(dir, "vendor"));
    writeFileSync(source, `{"a":1}\n`);
    const vault = new TranscriptVault(join(dir, "vault"));
    await vault.capture("claude", "n-1", source);

    rmSync(source);
    expect(await vault.restore("claude", "n-1", source)).toBe(true);
    expect(readFileSync(source, "utf8")).toBe(`{"a":1}\n`);
  });

  it("never overwrites a transcript the vendor still has", async () => {
    const dir = tempDir();
    const source = join(dir, "n-1.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    writeFileSync(source, `{"a":1}\n`);
    await vault.capture("claude", "n-1", source);
    writeFileSync(source, `{"a":1}\n{"newer":true}\n`);

    expect(await vault.restore("claude", "n-1", source)).toBe(false);
    expect(readFileSync(source, "utf8")).toContain("newer");
  });

  it("does nothing when there is no copy to restore from", async () => {
    const dir = tempDir();
    const vault = new TranscriptVault(join(dir, "vault"));
    expect(await vault.restore("claude", "missing", join(dir, "dest.jsonl"))).toBe(false);
    expect(existsSync(join(dir, "dest.jsonl"))).toBe(false);
  });
});

describe("CaptureLoop", () => {
  it("runs one final pass on stop, so the last turn is not lost to teardown", async () => {
    let passes = 0;
    // Never-firing timer: this isolates the final pass from the periodic one.
    const loop = new CaptureLoop(async () => { passes += 1; }, 1_000_000);
    loop.start();
    expect(passes).toBe(0);
    await loop.stop();
    expect(passes).toBe(1);
  });

  it("survives a failing pass rather than taking the session down", async () => {
    const loop = new CaptureLoop(async () => { throw new Error("disk full"); }, 1_000_000);
    loop.start();
    await expect(loop.stop()).resolves.toBeUndefined();
  });
});
