import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateCodex } from "./locate.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function tmp(name: string, content: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-cxloc-")); dirs.push(d);
  const p = join(d, name); await writeFile(p, content); return p;
}
const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea5698";

describe("locateCodex", () => {
  it("extracts the ULID from the filename and cwd from session_meta", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`,
      JSON.stringify({ timestamp: "t", type: "session_meta", payload: { id: ULID, cwd: "/home/me/proj", originator: "codex-tui" } }) + "\n");
    expect(await locateCodex(p)).toEqual({ vendor: "codex", sessionId: ULID, resumeId: ULID, cwd: "/home/me/proj" });
  });

  it("returns null when the first line is not session_meta / has no cwd", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, JSON.stringify({ type: "event_msg", payload: {} }) + "\n");
    expect(await locateCodex(p)).toBeNull();
  });

  it("returns null for a non-rollout filename", async () => {
    const p = await tmp("history.jsonl", JSON.stringify({ type: "session_meta", payload: { id: ULID, cwd: "/x" } }) + "\n");
    expect(await locateCodex(p)).toBeNull();
  });

  it("returns null when the filename ULID is absent", async () => {
    const p = await tmp("rollout-2026-06-07T22-56-07-nope.jsonl",
      JSON.stringify({ type: "session_meta", payload: { id: ULID, cwd: "/x" } }) + "\n");
    expect(await locateCodex(p)).toBeNull();
  });

  it("returns null when session_meta has no cwd", async () => {
    const ULID2 = "019ea295-811a-7ec2-9e24-84a4b0ea5698";
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID2}.jsonl`,
      JSON.stringify({ type: "session_meta", payload: { id: ULID2 } }) + "\n");
    expect(await locateCodex(p)).toBeNull();
  });

  // `codex resume` hides these unless asked with --include-non-interactive.
  const meta = (extra: Record<string, unknown>) =>
    JSON.stringify({ timestamp: "t", type: "session_meta", payload: { id: ULID, cwd: "/home/me/proj", ...extra } }) + "\n";

  it.each([
    ["a subagent thread", { originator: "codex-tui", thread_source: "subagent" }],
    ["a codex exec run", { originator: "codex_exec", source: "exec", thread_source: "user" }],
    ["an mcp-driven run", { originator: "codex_cli_rs", source: "mcp" }],
  ])("returns null for %s", async (_label, extra) => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, meta(extra));
    expect(await locateCodex(p)).toBeNull();
  });

  it.each([
    ["an interactive cli session", { originator: "codex-tui", source: "cli", thread_source: "user" }],
    ["an app-server session", { originator: "cadre", source: "vscode" }],
    ["a rollout predating these fields", { originator: "codex-tui" }],
  ])("locates %s", async (_label, extra) => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, meta(extra));
    expect(await locateCodex(p)).toEqual({ vendor: "codex", sessionId: ULID, resumeId: ULID, cwd: "/home/me/proj" });
  });

  // CADRE's own sessions are never hidden, whatever transport a future adapter uses.
  it("locates a CADRE-spawned session even when it is exec-shaped", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, meta({ originator: "cadre", source: "exec" }));
    expect(await locateCodex(p)).not.toBeNull();
  });

  // The originator exception covers the *transport*, not the thread kind. A subagent thread
  // inherits its parent's originator (measured: every originator has subagent rows), so a CADRE
  // session that spawns one would otherwise put it straight back in the roster.
  it("returns null for a CADRE-originated subagent thread", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, meta({ originator: "cadre", thread_source: "subagent" }));
    expect(await locateCodex(p)).toBeNull();
  });

  it("returns null rather than throwing when the first line is a bare JSON null", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, "null\n");
    expect(await locateCodex(p)).toBeNull();
  });
});
