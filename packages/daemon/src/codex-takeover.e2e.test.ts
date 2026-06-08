import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";
import { codexSource } from "./testing/mirror-sources.js";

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

/** Fake codex app-server adapter: records start args and reports the resumed
 * thread id as the new session's vendorSessionId (thread/resume returns the
 * same thread id). */
function recordingCodex(vendorSessionId: string) {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id: "codex-app-server", vendor: "codex", capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const q = new AsyncEventQueue<NormalizedEvent>();
      q.close();
      const s: AgentSession = { events: q, async send() {}, async respondPermission() {}, async stop() {}, vendorSessionId };
      return s;
    },
  };
  return { adapter, starts };
}

const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea5698";

describe("codex take-over e2e", () => {
  it("resumes a discovered codex mirror via resumeThreadId and stops re-mirroring it", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-codex-takeover-"));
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
    const { adapter, starts } = recordingCodex(ULID);
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `app-${++n}`, now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 10, sources: [codexSource([root])] });

    await disc.scanOnce();
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "human-started",
      ),
    );

    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: ULID, userId: "u", clientMsgId: "c" });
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
    // Codex resumes the same thread: resumeThreadId only, no fork/resume/sessionId.
    expect(starts.at(-1)).toEqual({ resumeThreadId: ULID });
    expect(mgr.isClaimed(ULID)).toBe(true);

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
