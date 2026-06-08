import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue, ClaudeTailAdapter, locateClaude } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";

const claudeSource = (roots: string[]) => ({ vendor: "claude" as const, roots, locate: locateClaude, adapter: new ClaudeTailAdapter() });

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function waitFor<T>(p: () => T | undefined, timeoutMs = 1000, tickMs = 10): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = p();
    if (v !== undefined) return v;
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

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
  it("forks a discovered claude mirror and stops re-mirroring it", async () => {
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
          e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "human-started",
      ),
    );

    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "sess-7", userId: "u", clientMsgId: "c" });
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "app-managed",
      ),
    );

    expect(
      events.some(
        (e) => e.type === "session.lifecycle" && e.change === "ended" && e.summary.class === "human-started",
      ),
    ).toBe(true);
    expect(starts.at(-1)).toMatchObject({ resume: "sess-7", forkSession: true, sessionId: "app-1" });
    expect(mgr.isClaimed("sess-7")).toBe(true);
    expect(mgr.listSessions()).not.toContain("sess-7");

    events.length = 0;
    await disc.scanOnce();
    expect(
      events.some(
        (e) => e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "human-started",
      ),
    ).toBe(false);

    await disc.stop();
  });
});
