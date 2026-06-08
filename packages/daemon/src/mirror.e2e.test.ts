import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { ClaudeTailAdapter, locateClaude } from "@cadre/adapter";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";

const claudeSource = (roots: string[]) => ({ vendor: "claude" as const, roots, locate: locateClaude, adapter: new ClaudeTailAdapter() });

async function waitFor<T>(predicate: () => T | undefined, timeoutMs = 1000, tickMs = 10): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = predicate();
    if (v !== undefined) return v;
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

describe("human-started mirror e2e", () => {
  it("discovers, mirrors, replays, and rejects writes", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-e2e-"));
    dirs.push(root);
    const projDir = join(root, "proj");
    await mkdir(projDir, { recursive: true });
    const path = join(projDir, "sess-9.jsonl");
    await writeFile(
      path,
      JSON.stringify({ type: "user", cwd: "/home/me/proj", sessionId: "sess-9" }) + "\n" +
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } }) + "\n",
    );

    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 10, sources: [claudeSource([root])] });
    await disc.scanOnce();
    const created = await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created",
      ),
    );
    expect(created.summary).toMatchObject({ sessionId: "sess-9", class: "human-started", cwd: "/home/me/proj" });

    // wait until the mirrored assistant_text has been buffered
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
          e.type === "session.event" && e.event.kind === "assistant_text",
      ),
    );

    // attach replays the mirrored assistant_text
    const replays: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "sess-9", fromSeq: 0 }, { reply: (e) => replays.push(e) });
    const kinds = replays
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event")
      .map((e) => e.event.kind);
    expect(kinds).toContain("assistant_text");

    // writes rejected
    events.length = 0;
    mgr.handle({ type: "session.input", sessionId: "sess-9", userId: "u", text: "hi", clientMsgId: "c" });
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("read-only") });

    await disc.stop();
  });
});
