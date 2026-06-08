import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateClaude } from "./locate.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

describe("locateClaude", () => {
  it("reads sessionId from the filename and cwd from the first line", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "abc-123.jsonl");
    await writeFile(path, JSON.stringify({ type: "user", cwd: "/home/me/proj", sessionId: "abc-123" }) + "\n");
    const meta = await locateClaude(path);
    expect(meta).toEqual({ vendor: "claude", sessionId: "abc-123", resumeId: "abc-123", cwd: "/home/me/proj" });
  });

  it("returns null when the file has no parseable first line", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "empty.jsonl");
    await writeFile(path, "");
    expect(await locateClaude(path)).toBeNull();
  });
});
