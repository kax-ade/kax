import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";
import { claudeSource } from "./testing/mirror-sources.js";
import { waitFor } from "./testing/wait-for.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

function recordingClaude() {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id: "claude", vendor: "claude", capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const q = new AsyncEventQueue<NormalizedEvent>();
      q.close();
      const s: AgentSession = { events: q, async send() {}, async respondPermission() {}, async stop() {} };
      return s;
    },
  };
  return { adapter, starts };
}

describe("take-over e2e", () => {
  it("awakens a discovered claude conversation in place and stops re-discovering it", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-takeover-"));
    dirs.push(root);
    const projDir = join(root, "proj");
    await mkdir(projDir, { recursive: true });
    const path = join(projDir, "sess-7.jsonl");
    await writeFile(path, JSON.stringify({ type: "user", cwd: "/home/me/proj", sessionId: "sess-7" }) + "\n");

    const events: DaemonEventMsg[] = [];
    const { adapter, starts } = recordingClaude();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `app-${++n}`, now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 10, sources: [claudeSource([root])] });

    await disc.scanOnce();
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created" && e.summary.state === "dead",
      ),
    );

    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "sess-7", userId: "u", clientMsgId: "c", force: false });
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created" && e.summary.state === "alive",
      ),
    );

    // **In place.** No `forkSession`, no new session id, and the roster keeps the one entry it
    // had - which is the whole difference between awakening a conversation and copying it.
    expect(starts.at(-1)).toEqual({ resume: "sess-7" });
    expect(mgr.isClaimed("sess-7")).toBe(true);
    expect(mgr.listSessions()).toContain("sess-7");
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["sess-7"]);

    // And discovery does not re-adopt the transcript CADRE is now writing.
    events.length = 0;
    await disc.scanOnce();
    expect(
      events.some(
        (e) => e.type === "session.lifecycle" && e.change === "created" && e.summary.state === "dead",
      ),
    ).toBe(false);

    await disc.stop();
  });
});
