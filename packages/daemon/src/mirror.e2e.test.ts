import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";
import { probeReporting } from "./liveness.testing.js";
import { claudeSource } from "./testing/mirror-sources.js";
import { waitFor } from "./testing/wait-for.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

describe("human-started mirror e2e", () => {
  it("discovers, tails, replays, and refuses writes while a process holds it", async () => {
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
    const mgr = new SessionManager({
      registry: new AdapterRegistry(), now: () => "T",
      liveness: probeReporting({ kind: "process", pid: 4821, cwd: "/home/me/proj" }),
    });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 10, sources: [claudeSource([root])] });
    // Occupancy has to be *established*, not assumed: without a probe reporting a process, the
    // conversation reads `dead` and typing into it would awaken it instead of being refused.
    await disc.scanOnce();
    const created = await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created",
      ),
    );
    expect(created.summary).toMatchObject({ sessionId: "sess-9", state: "occupied" as const, cwd: "/home/me/proj" });
    expect(created.summary.occupant).toMatchObject({ kind: "process", pid: 4821 });

    // The tailer is deferred until someone looks: discovery emits no session events.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(events.some((e) => e.type === "session.event")).toBe(false);

    // attach materialises the tailer, and the mirrored assistant_text then streams
    mgr.handle({ type: "session.attach", sessionId: "sess-9", fromSeq: 0 }, { connectionId: "first", reply: () => {} });
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
          e.type === "session.event" && e.event.kind === "assistant_text",
      ),
    );

    // a later attach replays it from the buffer
    const replays: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "sess-9", fromSeq: 0 }, { connectionId: "test", reply: (e) => replays.push(e) });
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
    // Refused because something else is running it, and the refusal names the process rather than
    // citing a category the session was born into.
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("pid 4821") });

    await disc.stop();
  });
});
