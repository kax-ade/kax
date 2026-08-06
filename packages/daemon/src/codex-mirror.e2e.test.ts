import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";
import { codexSource } from "./testing/mirror-sources.js";
import { waitFor } from "./testing/wait-for.js";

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

    // The tailer is deferred until someone looks: discovery emits no session events.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.some((e) => e.type === "session.event")).toBe(false);

    // attach materialises the tailer, and the mirrored assistant_text then streams
    mgr.handle({ type: "session.attach", sessionId: ULID, fromSeq: 0 }, { connectionId: "first", reply: () => {} });
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
          e.type === "session.event" && e.event.kind === "assistant_text",
      ),
    );

    // a later attach replays it from the buffer
    const replays: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: ULID, fromSeq: 0 }, { connectionId: "test", reply: (e) => replays.push(e) });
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
