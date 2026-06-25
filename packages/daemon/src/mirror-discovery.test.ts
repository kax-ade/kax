import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, utimes, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AsyncEventQueue } from "@cadre/adapter";
import type { NormalizedEvent } from "@cadre/adapter";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";
import { claudeSource, codexSource } from "./testing/mirror-sources.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-disc-"));
  dirs.push(d);
  return d;
}
async function writeTranscript(root: string, sessionId: string, cwd: string): Promise<string> {
  const projDir = join(root, "encoded-cwd");
  await mkdir(projDir, { recursive: true });
  const path = join(projDir, `${sessionId}.jsonl`);
  await writeFile(path, JSON.stringify({ type: "user", cwd, sessionId }) + "\n");
  return path;
}

function makeManager() {
  const events: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
  mgr.onEvent((e) => events.push(e));
  return { mgr, events };
}

describe("MirrorDiscovery", () => {
  it("adopts a fresh transcript as a human-started session", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "abc-1", "/home/me/proj");
    const { mgr, events } = makeManager();
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", nowMs: () => 1000, pollMs: 5, sources: [claudeSource([root])] });
    await disc.scanOnce();
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary).toMatchObject({ class: "human-started", vendor: "claude", cwd: "/home/me/proj" });
    await disc.stop();
  });

  it("tags discovered mirrors to the configured binding", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "bound-1", "/home/me/proj");
    const { mgr } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr,
      machineId: "local",
      bindingId: "b1",
      nowMs: () => 1000,
      pollMs: 5,
      sources: [claudeSource([root])],
    });
    await disc.scanOnce();
    await flush();

    expect(mgr.listSessionSummariesFor("b1").map((s) => s.sessionId)).toEqual(["bound-1"]);
    expect(mgr.listSessionSummariesFor("b2")).toEqual([]);
    await disc.stop();
  });

  it("adopts the same transcript path only once", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "once-1", "/home/me/proj");
    const { mgr, events } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr,
      machineId: "local",
      bindingId: "b1",
      nowMs: () => 1000,
      pollMs: 5,
      sources: [claudeSource([root])],
    });
    await disc.scanOnce();
    await flush();
    await disc.scanOnce();
    await flush();

    const lifecycles = events.filter((e) => e.type === "session.lifecycle" && e.change === "created");
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["once-1"]);
    expect(lifecycles).toHaveLength(1);
    await disc.stop();
  });

  it("mirrors a human-started codex rollout via a codex source", async () => {
    const root = await tmpRoot();
    const day = join(root, "2026", "06", "08"); await mkdir(day, { recursive: true });
    const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea5698";
    await writeFile(join(day, `rollout-2026-06-08T10-00-00-${ULID}.jsonl`),
      JSON.stringify({ type: "session_meta", payload: { id: ULID, cwd: "/home/me/proj", originator: "codex-tui" } }) + "\n");
    const { mgr, events } = makeManager();
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5,
      sources: [codexSource([root])] });
    await disc.scanOnce(); await flush();
    const created = events.find((e): e is Extract<DaemonEventMsg,{type:"session.lifecycle"}> => e.type === "session.lifecycle" && e.change === "created");
    expect(created?.summary).toMatchObject({ sessionId: ULID, class: "human-started", vendor: "codex", cwd: "/home/me/proj" });
    await disc.stop();
  });

  it("ignores transcripts older than the freshness window", async () => {
    const root = await tmpRoot();
    const path = await writeTranscript(root, "old-1", "/x");
    const old = new Date(Date.now() - 1000 * 60 * 60 * 48);
    await utimes(path, old, old);
    const { mgr, events } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local",
      freshnessMs: 1000 * 60 * 60 * 24, nowMs: () => Date.now(), pollMs: 5,
      sources: [claudeSource([root])],
    });
    await disc.scanOnce();
    await flush();
    expect(events.some((e) => e.type === "session.lifecycle")).toBe(false);
    await disc.stop();
  });

  it("flips a mirror to ended after the idle window with no growth", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "idle-1", "/x");
    const { mgr, events } = makeManager();
    let clock = 1000;
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local",
      idleMs: 500, nowMs: () => clock, pollMs: 5,
      sources: [claudeSource([root])],
    });
    await disc.scanOnce();
    await flush();
    clock = 2000; // advance past idleMs since last activity
    disc.checkIdle();
    const ended = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "ended",
    );
    expect(ended).toBeTruthy();
    await disc.stop();
  });

  it("does not mirror a transcript whose stem is a claimed app-managed id", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "owned-1", "/x");
    // Register an app-managed claude session whose id == the transcript stem.
    const registry = new AdapterRegistry();
    registry.register({
      id: "claude", vendor: "claude", capabilities: { interactiveApprovals: true },
      async start() {
        const q = new AsyncEventQueue<NormalizedEvent>(); q.close();
        return { events: q, async send() {}, async respondPermission() {}, async stop() {} };
      },
    });
    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({ registry, newId: () => "owned-1", now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(mgr.isClaimed("owned-1")).toBe(true);

    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [claudeSource([root])] });
    events.length = 0;
    await disc.scanOnce();
    await flush();
    const humanCreated = events.some(
      (e) => e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "human-started",
    );
    expect(humanCreated).toBe(false);
  // Prove discovery short-circuited before tracking/starting a tailer (not just manager dedup).
  expect((disc as unknown as { tracked: Map<string, unknown> }).tracked.size).toBe(0);
    await disc.stop();
  });

  it("flips an ended mirror back to running when its file grows again", async () => {
    const root = await tmpRoot();
    const path = await writeTranscript(root, "regrow-1", "/x");
    const { mgr, events } = makeManager();
    let clock = 1000;
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local",
      idleMs: 500, nowMs: () => clock, pollMs: 5,
      sources: [claudeSource([root])],
    });
    await disc.scanOnce();   // adopt (created)
    await flush();
    clock = 2000;
    disc.checkIdle();        // -> ended
    await flush();
    // file grows
    await appendFile(path, JSON.stringify({ type: "user", cwd: "/x", sessionId: "regrow-1" }) + "\n");
    clock = 2500;
    await disc.scanOnce();   // detects growth -> running (re-emits created)
    await flush();

    const lifecycles = events.filter(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle",
    );
    // created (adopt), ended (idle), created (regrowth)
    expect(lifecycles.map((e) => e.change)).toEqual(["created", "ended", "created"]);
    await disc.stop();
  });
});
