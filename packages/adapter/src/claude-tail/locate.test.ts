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

  // Claude Code 2.1.x writes Task-tool subagent transcripts to
  // <session>/subagents/agent-*.jsonl. They carry a cwd, so nothing else here refuses them.
  it("returns null for a subagent transcript", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "agent-a1d1f8561a527f516.jsonl");
    await writeFile(path, JSON.stringify({
      parentUuid: null, isSidechain: true, agentId: "a1d1f8561a527f516",
      type: "user", cwd: "/home/me/proj", sessionId: "abc-123",
    }) + "\n");
    expect(await locateClaude(path)).toBeNull();
  });

  // `JSON.parse("null")` succeeds, so a bare null reaches the field access. Before the sidechain
  // check the access sat inside the try and was caught; a throw here would reject the whole sweep.
  it("returns null rather than throwing when the first line is a bare JSON null", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "weird.jsonl");
    await writeFile(path, "null\n");
    expect(await locateClaude(path)).toBeNull();
  });

  it("locates a transcript whose first line says it is not a sidechain", async () => {
    const d = await mkdtemp(join(tmpdir(), "cadre-loc-"));
    dirs.push(d);
    const path = join(d, "abc-123.jsonl");
    await writeFile(path, JSON.stringify({
      parentUuid: null, isSidechain: false, type: "user", cwd: "/home/me/proj",
    }) + "\n");
    expect(await locateClaude(path)).toEqual({
      vendor: "claude", sessionId: "abc-123", resumeId: "abc-123", cwd: "/home/me/proj",
    });
  });
});
