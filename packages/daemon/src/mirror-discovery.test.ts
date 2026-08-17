import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, utimes, appendFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AsyncEventQueue, locateClaude, locateCodex } from "./adapter/index.js";
import type { AgentAdapter, NormalizedEvent } from "./adapter/index.js";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery, type MirrorSource } from "./mirror-discovery.js";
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

async function writeRollout(root: string, id: string, cwd: string): Promise<string> {
  const day = join(root, "2026", "06", "08");
  await mkdir(day, { recursive: true });
  const path = join(day, `rollout-2026-06-08T10-00-00-${id}.jsonl`);
  await writeFile(path, JSON.stringify({ type: "session_meta", payload: { id, cwd, originator: "codex-tui" } }) + "\n");
  return path;
}

function makeManager(deps: { maxLiveMirrors?: number } = {}) {
  const events: DaemonEventMsg[] = [];
  const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T", ...deps });
  mgr.onEvent((e) => events.push(e));
  return { mgr, events };
}

interface FakeTail {
  args: Record<string, unknown> | undefined;
  queue: AsyncEventQueue<NormalizedEvent>;
  /** Byte offset the daemon reads back on eviction; tests set it explicitly. */
  offset: number;
}

/** A source whose adapter counts start() calls instead of tailing a real file. */
function countingSource(vendor: "claude" | "codex", roots: string[]): { source: MirrorSource; tails: FakeTail[] } {
  const tails: FakeTail[] = [];
  const adapter: AgentAdapter = {
    id: `${vendor}-tail-fake`, vendor, capabilities: { interactiveApprovals: false },
    async start(opts) {
      const tail: FakeTail = { args: opts.args, queue: new AsyncEventQueue<NormalizedEvent>(), offset: 0 };
      tails.push(tail);
      return {
        events: tail.queue,
        async send() {}, async respondPermission() {},
        async stop() { tail.queue.close(); },
        tailOffset: () => tail.offset,
      };
    },
  };
  return { source: { vendor, roots, locate: vendor === "claude" ? locateClaude : locateCodex, adapter }, tails };
}

const ctx = (connectionId: string) => ({ connectionId, reply: () => {} });
const attach = (mgr: SessionManager, sessionId: string, connectionId: string) =>
  mgr.handle({ type: "session.attach", sessionId, fromSeq: 0 }, ctx(connectionId));
const detach = (mgr: SessionManager, sessionId: string, connectionId: string) =>
  mgr.handle({ type: "session.detach", sessionId }, ctx(connectionId));

describe("MirrorDiscovery", () => {
  it("adopts a fresh transcript as a dead conversation with no binding", async () => {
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
    // `dead`, not read-only: discovery registers a *conversation*, and what may be done with it
    // follows from whether anything can be seen running it - which nothing here can.
    expect(created?.summary).toMatchObject({ state: "dead" as const, vendor: "claude", cwd: "/home/me/proj" });
    // And no binding mode, because nothing of CADRE's is executing it.
    expect(created?.summary.mode).toBeUndefined();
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

  it("discovers a codex rollout via a codex source", async () => {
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
    expect(created?.summary).toMatchObject({ sessionId: ULID, state: "dead" as const, vendor: "codex", cwd: "/home/me/proj" });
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

  // The roster's answer to "when was this last worked on". `startedAt` is only when this daemon
  // first saw the file, which for a session a human has been in for hours is off by hours.
  it("dates a mirror from its transcript mtime, and advances it as the file grows", async () => {
    // Whole seconds, not `Date.now() - n`. `utimes` hands the timestamp to the kernel as a float
    // number of seconds, and most millisecond values are not exactly representable there: ask for
    // .100 and ext4 stores 33.099999997, so `stat().mtimeMs` comes back a hair short and
    // `new Date(mtimeMs)` truncates it to .099. That reds this assertion on Linux while passing on
    // Windows, whose 100 ns filetimes happen to round the other way. Whole seconds are exact
    // everywhere, and what this test is about is ordering, not sub-second fidelity.
    const secondsAgo = (n: number) => new Date(Math.floor(Date.now() / 1000) * 1000 - n * 1000);
    const root = await tmpRoot();
    const path = await writeTranscript(root, "mtime-1", "/x");
    const anHourAgo = secondsAgo(60 * 60);
    await utimes(path, anHourAgo, anHourAgo);
    const { mgr } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local", nowMs: () => Date.now(), pollMs: 5,
      sources: [claudeSource([root])],
    });
    await disc.scanOnce();
    await flush();

    const summary = () => mgr.listSessionSummaries().find((s) => s.sessionId === "mtime-1");
    // Not the manager's clock, which these tests pin to the string "T".
    expect(summary()?.startedAt).toBe("T");
    expect(summary()?.modifiedAt).toBe(anHourAgo.toISOString());

    const aMinuteAgo = secondsAgo(60);
    await appendFile(path, JSON.stringify({ type: "user", cwd: "/x", sessionId: "mtime-1" }) + "\n");
    await utimes(path, aMinuteAgo, aMinuteAgo);
    await disc.scanOnce();
    await flush();

    expect(summary()?.modifiedAt).toBe(aMinuteAgo.toISOString());

    // A rewrite that does not grow the file is still work; and a timestamp that goes backwards
    // (a restore, a clock correction) must not walk the row back.
    const halfAMinuteAgo = secondsAgo(30);
    await utimes(path, halfAMinuteAgo, halfAMinuteAgo);
    await disc.scanOnce();
    await flush();
    expect(summary()?.modifiedAt).toBe(halfAMinuteAgo.toISOString());

    const longAgo = secondsAgo(60 * 10);
    await utimes(path, longAgo, longAgo);
    await disc.scanOnce();
    await flush();
    expect(summary()?.modifiedAt).toBe(halfAMinuteAgo.toISOString());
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
      (e) => e.type === "session.lifecycle" && e.change === "created" && e.summary.state === "occupied",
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

describe("MirrorDiscovery deferred adoption", () => {
  it("registers a fresh transcript without starting a tailer", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "defer-1", "/home/me/proj");
    const { mgr, events } = makeManager();
    const { source, tails } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });
    await disc.scanOnce();
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary).toMatchObject({ sessionId: "defer-1", state: "dead" as const, cwd: "/home/me/proj", lastSeq: -1 });
    expect(tails).toHaveLength(0);
    expect(mgr.isDeferredMirror("defer-1")).toBe(true);
    await disc.stop();
  });

  it("materialises one tailer for concurrent attaches and streams its events", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "mat-1", "/x");
    const { mgr, events } = makeManager();
    const { source, tails } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });
    await disc.scanOnce();
    await flush();

    attach(mgr, "mat-1", "c-1");
    attach(mgr, "mat-1", "c-2");
    await flush();
    expect(tails).toHaveLength(1);
    expect(tails[0]?.args).toMatchObject({ transcriptPath: expect.stringContaining("mat-1.jsonl"), pollMs: 5 });
    expect(tails[0]?.args).not.toHaveProperty("startOffset");

    tails[0]?.queue.push({ kind: "assistant_text", data: { text: "hi" } });
    await flush();
    expect(events.some((e) => e.type === "session.event" && e.event.kind === "assistant_text")).toBe(true);
    await disc.stop();
  });

  it("caps live tailers across sources, not per source", async () => {
    const claudeRoot = await tmpRoot();
    const codexRoot = await tmpRoot();
    for (const id of ["c-a", "c-b", "c-c"]) await writeTranscript(claudeRoot, id, "/x");
    const codexIds = ["019ea295-811a-7ec2-9e24-84a4b0ea0001", "019ea295-811a-7ec2-9e24-84a4b0ea0002", "019ea295-811a-7ec2-9e24-84a4b0ea0003"];
    for (const id of codexIds) await writeRollout(codexRoot, id, "/y");
    const { mgr } = makeManager({ maxLiveMirrors: 2 });
    const claude = countingSource("claude", [claudeRoot]);
    const codex = countingSource("codex", [codexRoot]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [claude.source, codex.source] });
    await disc.scanOnce();
    await flush();
    expect(mgr.listSessionSummaries()).toHaveLength(6);

    // Attach to both vendors alternately, releasing each so it becomes evictable.
    for (const [i, id] of ["c-a", codexIds[0], "c-b", codexIds[1], "c-c", codexIds[2]].entries()) {
      attach(mgr, id as string, `conn-${i}`);
      await flush();
      detach(mgr, id as string, `conn-${i}`);
    }
    // 2 live in total, not 2 per vendor, and every summary is still listed.
    expect(mgr.listSessions()).toHaveLength(2);
    expect(mgr.listSessionSummaries()).toHaveLength(6);
    expect(claude.tails.length + codex.tails.length).toBe(6);
    await disc.stop();
  });

  it("never evicts an attached mirror, exceeding the cap instead", async () => {
    const root = await tmpRoot();
    for (const id of ["a-1", "a-2", "a-3"]) await writeTranscript(root, id, "/x");
    const { mgr } = makeManager({ maxLiveMirrors: 2 });
    const { source } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });
    await disc.scanOnce();
    await flush();
    for (const [i, id] of ["a-1", "a-2", "a-3"].entries()) {
      attach(mgr, id, `conn-${i}`); // stays attached
      await flush();
    }
    expect(mgr.listSessions()).toHaveLength(3);
    await disc.stop();
  });

  it("evicts silently and resumes from the stored offset, continuing the seq counter", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "ev-1", "/x");
    await writeTranscript(root, "ev-2", "/x");
    const { mgr, events } = makeManager({ maxLiveMirrors: 1 });
    const { source, tails } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });
    await disc.scanOnce();
    await flush();

    attach(mgr, "ev-1", "c-1");
    await flush();
    tails[0]?.queue.push({ kind: "assistant_text", data: { text: "one" } }); // seq 1 (0 = spawned)
    await flush();
    if (tails[0]) tails[0].offset = 4242;
    detach(mgr, "ev-1", "c-1");

    events.length = 0;
    attach(mgr, "ev-2", "c-2"); // forces ev-1 out
    await flush();
    expect(mgr.listSessions()).toEqual(["ev-2"]);
    // Eviction is an internal cache decision: no lifecycle change, summary retained.
    expect(events.some((e) => e.type === "session.lifecycle" && e.sessionId === "ev-1")).toBe(false);
    expect(mgr.listSessionSummaries().map((s) => s.sessionId).sort()).toEqual(["ev-1", "ev-2"]);
    detach(mgr, "ev-2", "c-2");

    events.length = 0;
    attach(mgr, "ev-1", "c-3"); // back again: resumes where the tailer stopped
    await flush();
    expect(tails.at(-1)?.args).toMatchObject({ startOffset: 4242 });
    tails.at(-1)?.queue.push({ kind: "assistant_text", data: { text: "two" } });
    await flush();
    const seqs = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event" && e.sessionId === "ev-1")
      .map((e) => `${e.seq}:${e.event.kind}`);
    expect(seqs).toEqual(["2:assistant_text"]); // no replayed spawned, no seq rewind
    await disc.stop();
  });

  it("drops the least recently active summary at maxListedMirrors, ended first", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "old-list", "/x");
    const { mgr, events } = makeManager();
    let clock = 1000;
    const { source } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local", pollMs: 5, maxListedMirrors: 1,
      nowMs: () => clock, sources: [source],
    });
    await disc.scanOnce();
    await flush();
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["old-list"]);

    clock = 2000;
    await writeTranscript(root, "new-list", "/x");
    events.length = 0;
    await disc.scanOnce();
    await flush();

    const lifecycles = events.filter(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle",
    );
    expect(lifecycles.map((e) => `${e.change}:${e.sessionId}`)).toEqual(["ended:old-list", "created:new-list"]);
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["new-list"]);
    await disc.stop();
  });

  it("keeps the listed cap global across sources", async () => {
    const claudeRoot = await tmpRoot();
    const codexRoot = await tmpRoot();
    await writeTranscript(claudeRoot, "g-1", "/x");
    await writeTranscript(claudeRoot, "g-2", "/x");
    await writeRollout(codexRoot, "019ea295-811a-7ec2-9e24-84a4b0ea1111", "/y");
    await writeRollout(codexRoot, "019ea295-811a-7ec2-9e24-84a4b0ea2222", "/y");
    const { mgr } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local", pollMs: 5, maxListedMirrors: 2,
      sources: [countingSource("claude", [claudeRoot]).source, countingSource("codex", [codexRoot]).source],
    });
    await disc.scanOnce();
    await flush();
    expect(mgr.listSessionSummaries()).toHaveLength(2); // 2 in total, not 2 per source
    await disc.stop();
  });

  it("assigns no duplicate seq when eviction drains queued lines, and lets a racing attach through", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "race-1", "/x");
    await writeTranscript(root, "race-2", "/x");
    const { mgr, events } = makeManager({ maxLiveMirrors: 1 });
    const { source, tails } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });
    await disc.scanOnce();
    await flush();

    attach(mgr, "race-1", "c-1");
    await flush();
    detach(mgr, "race-1", "c-1");
    // Queued but not yet pumped: eviction must account for it before snapshotting seq.
    tails[0]?.queue.push({ kind: "assistant_text", data: { text: "queued" } });
    attach(mgr, "race-2", "c-2"); // evicts race-1
    attach(mgr, "race-1", "c-3"); // races that eviction
    await flush();
    await flush();

    const seqs = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.event" }> => e.type === "session.event" && e.sessionId === "race-1")
      .map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length); // no seq reused across evict/resume
    expect([...seqs]).toEqual([...seqs].sort((a, b) => a - b));
    expect(events.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(false);
    expect(mgr.listSessions()).toContain("race-1"); // the racing attach materialised it
    await disc.stop();
  });

  it("keeps a mirror attachable after its factory throws once", async () => {
    const { mgr, events } = makeManager();
    let attempts = 0;
    mgr.registerDeferredMirror({
      sessionId: "flaky-1", machineId: "local", vendor: "claude", cwd: "/x",
      factory: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transcript busy");
        const queue = new AsyncEventQueue<NormalizedEvent>();
        return { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } };
      },
    });
    const replies: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.attach", sessionId: "flaky-1", fromSeq: 0 }, { connectionId: "c-1", reply: (e) => replies.push(e) });
    await flush();
    expect(replies.some((e) => e.type === "session.event" && e.event.kind === "error")).toBe(true);
    expect(mgr.isDeferredMirror("flaky-1")).toBe(true);

    attach(mgr, "flaky-1", "c-2");
    await flush();
    expect(attempts).toBe(2);
    expect(mgr.listSessions()).toEqual(["flaky-1"]);
    expect(events.filter((e) => e.type === "session.lifecycle")).toHaveLength(1); // created, once
    await mgr.stopAll();
  });

  it("scanPaths handles only the reported paths, not the whole root", async () => {
    const root = await tmpRoot();
    const changed = await writeTranscript(root, "seen-1", "/x");
    await writeTranscript(root, "unseen-1", "/x");
    const { mgr } = makeManager();
    const { source } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });

    await disc.scanPaths([changed, join(root, "not-a-source-of-ours.jsonl")]);
    await flush();
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["seen-1"]);
    await disc.stop();
  });

  /**
   * Regression, issue #149 C8: `sourceFor` matched with `path.startsWith(root)`, which is a string
   * test, not a path test. `~/.claude/projects-old/x.jsonl` starts with `~/.claude/projects`, so a
   * sibling directory was claimed by whichever source came first and the transcript was parsed with
   * the wrong vendor's locator — adopted under the wrong vendor and adapter, or (as here) silently
   * dropped when that locator could not read it. Roots are documented as disjoint; string prefixes
   * are not what makes two directories disjoint.
   */
  it("does not let a source claim a sibling directory that shares its root's prefix", async () => {
    const base = await tmpRoot();
    const claudeRoot = join(base, "projects");
    const codexRoot = join(base, "projects-old");
    await mkdir(claudeRoot, { recursive: true });
    const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea7777";
    const rollout = await writeRollout(codexRoot, ULID, "/home/me/proj");
    const { mgr } = makeManager();
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local", pollMs: 5,
      sources: [claudeSource([claudeRoot]), codexSource([codexRoot])],
    });

    await disc.scanPaths([rollout]);
    await flush();
    expect(mgr.listSessionSummaries().map((s) => [s.sessionId, s.vendor])).toEqual([[ULID, "codex"]]);
    await disc.stop();
  });

  /**
   * Codex review of the C8 fix: `relative()` answers `..archive/x.jsonl` for a *child* directory
   * whose name happens to begin with two dots, and a bare `startsWith("..")` reads that as an
   * escape. Closing a false positive by opening a false negative is not a fix — this source would
   * silently stop discovering a real subdirectory of its own root.
   */
  it("still claims a subdirectory whose name begins with dots", async () => {
    const root = await tmpRoot();
    const nested = join(root, "..archive");
    await mkdir(nested, { recursive: true });
    const path = await writeTranscript(nested, "dotted-1", "/x");
    const { mgr } = makeManager();
    const { source } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });

    await disc.scanPaths([path]);
    await flush();
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["dotted-1"]);
    await disc.stop();
  });

  it("start() still resolves and scans when a root cannot be watched recursively", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "watch-1", "/x");
    const { mgr, events } = makeManager();
    const { source } = countingSource("claude", [join(root, "missing-root")]);
    const disc = new MirrorDiscovery({
      manager: mgr, machineId: "local", pollMs: 5, rescanMs: 20,
      sources: [source, countingSource("claude", [root]).source],
    });
    await expect(disc.start()).resolves.toBeUndefined();
    await flush();
    expect(events.some((e) => e.type === "session.lifecycle" && e.sessionId === "watch-1")).toBe(true);
    await disc.stop();
  });

  // The roster, not just the locator. These are the tests that would have caught #192:
  // `countingSource` wires up the *real* locate functions, so they exercise the rules.
  it("lists a transcript but not the subagent transcript beside it", async () => {
    const root = await tmpRoot();
    await writeTranscript(root, "real-1", "/home/me/proj");
    const subagents = join(root, "encoded-cwd", "real-1", "subagents");
    await mkdir(subagents, { recursive: true });
    await writeFile(join(subagents, "agent-a1d1f8561a527f516.jsonl"),
      JSON.stringify({ isSidechain: true, agentId: "a1d1f8561a527f516", type: "user", cwd: "/home/me/proj" }) + "\n");
    const { mgr } = makeManager();
    const { source } = countingSource("claude", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });

    await disc.scanOnce();
    await flush();
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["real-1"]);
    await disc.stop();
  });

  it("lists an interactive rollout but not the non-interactive one beside it", async () => {
    const root = await tmpRoot();
    const day = join(root, "2026", "06", "08");
    await mkdir(day, { recursive: true });
    const A = "019ea295-811a-7ec2-9e24-84a4b0ea5698";
    const B = "019ea295-811a-7ec2-9e24-84a4b0ea5699";
    const meta = (id: string, extra: Record<string, unknown>) =>
      JSON.stringify({ type: "session_meta", payload: { id, cwd: "/home/me/proj", ...extra } }) + "\n";
    await writeFile(join(day, `rollout-2026-06-08T10-00-00-${A}.jsonl`), meta(A, { originator: "codex-tui", source: "cli" }));
    await writeFile(join(day, `rollout-2026-06-08T10-00-01-${B}.jsonl`), meta(B, { originator: "codex_exec", source: "exec" }));
    const { mgr } = makeManager();
    const { source } = countingSource("codex", [root]);
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [source] });

    await disc.scanOnce();
    await flush();
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual([A]);
    await disc.stop();
  });

  /**
   * `adopt()` records nothing when `locate()` refuses, so without a memo every refused file is
   * re-opened and re-parsed on each 15s sweep — and refused files outnumber adopted ones on a
   * machine that uses subagents.
   */
  it("does not re-locate a refused path until its mtime moves", async () => {
    const root = await tmpRoot();
    const path = join(root, "refused.jsonl");
    await writeFile(path, JSON.stringify({ isSidechain: true, cwd: "/home/me/proj" }) + "\n");
    const { mgr } = makeManager();
    const { source } = countingSource("claude", [root]);
    let calls = 0;
    const counted: MirrorSource = { ...source, locate: async (p) => { calls += 1; return source.locate(p); } };
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [counted] });

    await disc.scanOnce();
    await disc.scanOnce();
    expect(calls).toBe(1);

    const later = new Date(Date.now() + 1000);
    await utimes(path, later, later);
    await disc.scanOnce();
    expect(calls).toBe(2);
    await disc.stop();
  });

  /**
   * A half-written first line parses to nothing, so locate() refuses it. If the rest of that line
   * lands inside the same millisecond the mtime does not move — and keyed on mtime alone the file
   * would stay invisible for as long as it then sat still. Size is the second half of the key.
   */
  it("reconsiders a refused path that grew without its mtime moving", async () => {
    const root = await tmpRoot();
    const path = join(root, "growing.jsonl");
    // A whole second, so utimes reproduces it exactly: mtimeMs can carry sub-millisecond
    // precision that a Date round-trip loses, and this test is meaningless unless both scans
    // observe the *identical* mtime.
    const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);
    await writeFile(path, '{"cwd":"/home/me/pr');       // truncated: unparseable
    await utimes(path, pinned, pinned);
    const { mgr } = makeManager();
    const { source } = countingSource("claude", [root]);
    let calls = 0;
    const counted: MirrorSource = { ...source, locate: async (p) => { calls += 1; return source.locate(p); } };
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [counted] });

    await disc.scanOnce();
    expect(calls).toBe(1);
    expect(mgr.listSessionSummaries()).toEqual([]);
    const refusedAt = await stat(path);

    await writeFile(path, JSON.stringify({ type: "user", cwd: "/home/me/proj" }) + "\n");
    await utimes(path, pinned, pinned); // the completing write, with the mtime pinned back
    const now = await stat(path);
    expect(now.mtimeMs).toBe(refusedAt.mtimeMs);        // the premise: only the size moved
    expect(now.size).not.toBe(refusedAt.size);

    await disc.scanOnce();
    await flush();
    expect(calls).toBe(2);
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["growing"]);
    await disc.stop();
  });

  it("forgets a refusal once a full sweep no longer sees the path", async () => {
    const root = await tmpRoot();
    const path = join(root, "refused.jsonl");
    await writeFile(path, JSON.stringify({ isSidechain: true, cwd: "/home/me/proj" }) + "\n");
    const { mgr } = makeManager();
    const { source } = countingSource("claude", [root]);
    let calls = 0;
    const counted: MirrorSource = { ...source, locate: async (p) => { calls += 1; return source.locate(p); } };
    const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5, sources: [counted] });

    await disc.scanOnce();
    expect(calls).toBe(1);
    await rm(path);
    await disc.scanOnce(); // path gone: the memo entry is pruned
    await writeFile(path, JSON.stringify({ isSidechain: true, cwd: "/home/me/proj" }) + "\n");
    await disc.scanOnce();
    expect(calls).toBe(2);
    await disc.stop();
  });
});
