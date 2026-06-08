import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";
import { codexSource } from "./testing/mirror-sources.js";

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

const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea5698";

describe("codex human-started mirror e2e", () => {
  it("discovers, mirrors, replays, and rejects writes for a codex rollout", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-codex-mirror-"));
    dirs.push(root);
    const dateDir = join(root, "2026", "06", "08");
    await mkdir(dateDir, { recursive: true });
    const path = join(dateDir, `rollout-2026-06-08T10-00-00-${ULID}.jsonl`);
    await writeFile(
      path,
      JSON.stringify({ type: "session_meta", payload: { id: ULID, cwd: "/home/me/codex-proj", originator: "codex-tui" } }) + "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "hello" } }) + "\n",
    );

    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 10, sources: [codexSource([root])] });
    await disc.scanOnce();

    const created = await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created",
      ),
    );
    expect(created.summary).toMatchObject({ sessionId: ULID, class: "human-started", vendor: "codex", cwd: "/home/me/codex-proj" });

    // wait until the mirrored assistant_text has been buffered
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
          e.type === "session.event" && e.event.kind === "assistant_text",
      ),
    );

    // attach replays the mirrored assistant_text
    const replays: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: ULID, fromSeq: 0 }, { reply: (e) => replays.push(e) });
    const kinds = replays
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event")
      .map((e) => e.event.kind);
    expect(kinds).toContain("assistant_text");

    // writes rejected
    events.length = 0;
    mgr.handle({ type: "session.input", sessionId: ULID, userId: "u", text: "hi", clientMsgId: "c" });
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("read-only") });

    await disc.stop();
  });
});
