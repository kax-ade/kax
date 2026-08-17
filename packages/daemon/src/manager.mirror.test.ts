import { describe, it, expect } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import type { DaemonEventMsg, SessionErrorData } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { mutableProbe, probeReporting } from "./liveness.testing.js";
import { SessionManager } from "./manager.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

function readOnlyAgent(): AgentSession {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  return {
    events: queue,
    async send() { throw new Error("read-only"); },
    async respondPermission() { throw new Error("read-only"); },
    async stop() { queue.close(); },
  };
}

/**
 * An adapter whose event queue stays **open**, so the session it starts is still running when the
 * test looks at it. `recordingAdapter` closes immediately, which is right for tests about the
 * arguments a spawn was given and wrong for every test about a *live* state.
 */
function livingAdapter(vendor: "claude" | "codex" = "claude") {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const queue = new AsyncEventQueue<NormalizedEvent>();
  const adapter: AgentAdapter = {
    id: vendor, vendor, capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      return { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } };
    },
  };
  return { adapter, starts, queue };
}

describe("SessionManager discovery + derived state", () => {
  /**
   * A discovered conversation with **no signal** reads `dead`, not `occupied`.
   *
   * This is the rule that reversed late in the design, and it is the one worth pinning: cautious
   * was costing a permanent refusal for any vendor whose signal never resolved, in exchange for
   * guarding a hazard §6's divergence detection already watches for. `dead` is a *default* — "I
   * cannot see anything running it" — never a claim that nothing is.
   */
  it("adopt() registers a discovered conversation as dead when nothing can be seen running it", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    const created = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
        e.type === "session.lifecycle" && e.change === "created",
    );
    expect(created?.summary.state).toBe("dead");
    // The second axis, independent of the first: found on disk, never managed here.
    expect(created?.summary.tracked).not.toBe(true);
  });

  it("registers it as occupied when a probe names a process running it", async () => {
    const mgr = new SessionManager({
      registry: new AdapterRegistry(), now: () => "T",
      liveness: probeReporting({ kind: "process", pid: 4821, cwd: "/x" }),
    });
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();
    const summary = mgr.listSessionSummaries()[0]!;
    expect(summary.state).toBe("occupied");
    // Named, so take-over can say which process it will stop rather than asking for trust.
    expect(summary.occupant).toMatchObject({ kind: "process", pid: 4821 });
  });

  /**
   * The transition the old model could not express in *either* direction: a conversation whose
   * occupying process exits stops being read-only, with nothing registered and nobody notified —
   * so the daemon has to notice and re-publish, or the roster keeps offering to stop a corpse.
   */
  it("moves occupied -> dead when the process goes, and says so unprompted", async () => {
    const probe = mutableProbe({ kind: "process", pid: 4821 });
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T", liveness: probe });
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();
    expect(mgr.listSessionSummaries()[0]!.state).toBe("occupied");

    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    probe.set(null);
    await mgr.refreshLiveness();

    expect(mgr.listSessionSummaries()[0]!.state).toBe("dead");
    const announced = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle",
    );
    expect(announced?.summary.state).toBe("dead");
  });

  /** And the other direction, which is the one the `app-managed` class got backwards. */
  it("moves alive -> dead when the session CADRE spawned ends", async () => {
    const { adapter } = livingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "a-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    await flush();
    expect(mgr.stateOf("a-1")).toBe("alive");

    // The process exits. Under `SessionClass` the summary still read `app-managed`, so a corpse
    // looked writable — the defect in the opposite direction from the read-only mirror.
    mgr.markStatus("a-1", "ended");
    expect(mgr.stateOf("a-1")).toBe("dead");
    await mgr.stopAll();
  });

  // A mirror's events are stamped when the tailer *reads* the line, so replaying a week-old
  // transcript on first attach must not re-date the session to "just now". Only the file's mtime,
  // which discovery feeds through markModified(), may move it.
  it("keeps a mirror's modifiedAt on the file mtime, not on the clock its replayed events carry", async () => {
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "2026-06-15T12:00:00.000Z" });
    const queue = new AsyncEventQueue<NormalizedEvent>();
    mgr.registerDeferredMirror({
      sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x",
      modifiedAt: "2026-06-08T09:00:00.000Z",
      factory: async () => ({
        events: queue,
        async send() { throw new Error("read-only"); },
        async respondPermission() { throw new Error("read-only"); },
        async stop() { queue.close(); },
      }),
    });
    const summary = () => mgr.listSessionSummaries().find((s) => s.sessionId === "m-1");
    expect(summary()?.modifiedAt).toBe("2026-06-08T09:00:00.000Z");

    mgr.handle({ type: "session.attach", sessionId: "m-1", fromSeq: 0 }, { connectionId: "c1", reply: () => {} });
    await flush();
    queue.push({ kind: "transcript_line", data: { line: "replayed" } });
    await flush();

    expect(summary()?.lastSeq).toBeGreaterThanOrEqual(0);
    expect(summary()?.modifiedAt).toBe("2026-06-08T09:00:00.000Z");

    // The file itself moving is the one thing that does re-date it.
    mgr.markModified("m-1", "2026-06-15T11:59:00.000Z");
    expect(summary()?.modifiedAt).toBe("2026-06-15T11:59:00.000Z");
    // ...and never backwards, so a stat racing a newer one cannot undo it.
    mgr.markModified("m-1", "2026-06-10T00:00:00.000Z");
    expect(summary()?.modifiedAt).toBe("2026-06-15T11:59:00.000Z");
    await mgr.stopAll();
  });

  /**
   * One awakening per message — the bound on a retry that can re-trigger the thing it retries.
   *
   * The action that triggers an awakening is the same one retried afterwards, so a conversation
   * that is *still* `dead` when the retry runs (the resumed agent exited at once, or a status change
   * raced it) would awaken again, and again. Not hypothetical: before the guard this exhausted a
   * test worker's heap in `turn.e2e.test.ts`. The `recordingAdapter` closes its queue immediately,
   * which is exactly that shape.
   */
  it("awakens at most once per message, and says so rather than retrying forever", async () => {
    /**
     * An agent that dies **just after** it is registered, not during. That timing is the whole
     * point: the retry finds the conversation `alive` (so it is allowed to run) and by the time it
     * reaches the state check it is `dead` again. A queue closed synchronously in `start()` cannot
     * reproduce it, because the awakening resolves already-dead and never retries at all.
     */
    const starts: Array<Record<string, unknown> | undefined> = [];
    const registry = new AdapterRegistry();
    registry.register({
      id: "claude", vendor: "claude", capabilities: { interactiveApprovals: true },
      async start(opts) {
        starts.push(opts.args);
        const queue = new AsyncEventQueue<NormalizedEvent>();
        setTimeout(() => queue.close(), 0);
        return { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } };
      },
    });
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({
      sessionId: "flaky-1", machineId: "local", vendor: "claude", cwd: "/x",
      agent: readOnlyAgent(), resumeId: "flaky-1",
    });
    await flush();

    mgr.handle({ type: "session.input", sessionId: "flaky-1", userId: "u", text: "hi", clientMsgId: "c1" });
    for (let i = 0; i < 5; i += 1) await flush();

    // Exactly one attempt to resume, however many times the retry finds it dead again. This is the
    // assertion that fails without the bound - unbounded, `starts` grows until the heap does.
    expect(starts.filter((a) => a && (a as Record<string, unknown>).resume === "flaky-1")).toHaveLength(1);
    // And whatever the outcome, nothing is silently dropped: either the message was delivered to
    // the resumed agent, or the sender was told it was not.
    const delivered = events.some((e) => e.type === "session.event" && e.event.kind === "user_message");
    const refused = events.some(
      (e) => e.type === "session.event" && e.event.kind === "error"
        && String((e.event.data as { message?: string }).message ?? "").includes("not delivered"),
    );
    expect(delivered || refused, "the message vanished without being delivered or refused").toBe(true);
    await mgr.stopAll();
  });

  /**
   * A **different** process taking the same conversation is a change, even though the state stays
   * `occupied` throughout. Without re-publishing, a client keeps the old pid and offers to stop a
   * process that no longer exists — naming one thing while take-over acts on another.
   */
  it("re-publishes when the process holding a conversation is replaced by another", async () => {
    const probe = mutableProbe({ kind: "process", pid: 4821 });
    const mgr = new SessionManager({ registry: new AdapterRegistry(), now: () => "T", liveness: probe });
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));

    probe.set({ kind: "process", pid: 5930 });
    await mgr.refreshLiveness();

    const announced = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle",
    );
    expect(announced?.summary.occupant).toMatchObject({ pid: 5930 });
  });

  /**
   * A conversation that is not `alive` has no binding, so it must not advertise a binding mode.
   * Leaving the last one on the row lets a client read a stale `pty` as "there is a terminal here"
   * for a process that is gone.
   */
  it("strips the binding mode from a conversation nothing is executing", async () => {
    const { adapter } = livingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "a-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    await flush();
    expect(mgr.listSessionSummaries()[0]!.mode).toBe("sdk");

    mgr.markStatus("a-1", "ended");
    expect(mgr.listSessionSummaries()[0]!.state).toBe("dead");
    expect(mgr.listSessionSummaries()[0]!.mode).toBeUndefined();
    await mgr.stopAll();
  });

  /**
   * A failed awakening must not cost the user the conversation.
   *
   * `stop()` retires the row before the resume is known to have worked, and the claim that stops
   * discovery re-listing it is never cleared by design — so a resume that fails would remove the
   * row from the roster *permanently*, with no way to try again.
   */
  it("releases its claim on the transcript when the awakening fails", async () => {
    const registry = new AdapterRegistry();
    registry.register({
      id: "claude", vendor: "claude", capabilities: { interactiveApprovals: true },
      async start() { throw new Error("resume refused"); },
    });
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.adopt({
      sessionId: "doomed-1", machineId: "local", vendor: "claude", cwd: "/x",
      agent: readOnlyAgent(), resumeId: "doomed-1",
    });
    await flush();

    mgr.handle({ type: "session.takeover", sessionId: "doomed-1", userId: "u", clientMsgId: "c", force: false });
    for (let i = 0; i < 4; i += 1) await flush();

    // Discovery may list it again, which is what lets the next sweep restore the row.
    expect(mgr.isClaimed("doomed-1"), "the failed awakening kept the transcript claimed forever").toBe(false);
  });

  /**
   * Codex names its rollout after a runtime thread id, so a conversation CADRE spawned carries a
   * CADRE id (`app-N`) that names nothing the vendor has heard of. Resuming on it would resume
   * nothing — and would enrol a conversation row under a native key that is not the thread's.
   */
  it("refuses to resume a dead codex conversation whose native thread id is unknown", async () => {
    const { adapter, starts } = recordingAdapter("codex-app-server", "codex", undefined);
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "app-1", now: () => "T" });
    const replies: DaemonEventMsg[] = [];
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    await flush();
    expect(mgr.stateOf("app-1")).toBe("dead"); // the recording adapter closes at once

    starts.length = 0;
    mgr.handle(
      { type: "session.input", sessionId: "app-1", userId: "u", text: "hi", clientMsgId: "c1" },
      { connectionId: "c", reply: (e) => replies.push(e) },
    );
    for (let i = 0; i < 4; i += 1) await flush();

    expect(starts, "it resumed a codex thread on an id codex has never heard of").toHaveLength(0);
    expect(JSON.stringify(replies)).toContain("native thread id is not known");
    await mgr.stopAll();
  });

  /**
   * Write intent against an **occupied** conversation is refused, and the refusal names the process.
   * Read-only is a consequence of `occupied` — it is never a category a session is born into.
   */
  it("refuses session.input while another process is running it, naming that process", async () => {
    const mgr = new SessionManager({
      registry: new AdapterRegistry(), now: () => "T",
      liveness: probeReporting({ kind: "process", pid: 4821, cwd: "/x" }),
    });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "m-1", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent() });
    await flush();

    mgr.handle({ type: "session.input", sessionId: "m-1", userId: "u", text: "hi", clientMsgId: "c1" });
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("pid 4821") });
  });

  /**
   * And the behaviour that replaces the ritual: typing into a `dead` conversation **awakens** it and
   * then delivers, in that order, with no prompt and no second entry.
   */
  it("awakens a dead conversation on the first message, in place, and then delivers it", async () => {
    const { adapter, starts } = livingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({
      sessionId: "found-1", machineId: "local", vendor: "claude", cwd: "/x",
      agent: readOnlyAgent(), resumeId: "found-1",
    });
    await flush();
    expect(mgr.stateOf("found-1")).toBe("dead");

    mgr.handle({ type: "session.input", sessionId: "found-1", userId: "u", text: "hi", clientMsgId: "c1" });
    await flush();
    await flush();

    // Resumed at the same id: no `forkSession`, no fresh session id, one roster entry.
    expect(starts.at(-1)).toEqual({ resume: "found-1" });
    expect(mgr.listSessionSummaries().map((x) => x.sessionId)).toEqual(["found-1"]);
    expect(mgr.stateOf("found-1")).toBe("alive");
    // And no refusal on the way: the user asked to talk to it, so they got to talk to it.
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err).toBeUndefined();
    await mgr.stopAll();
  });

  /**
   * A Codex conversation reports what it **cannot** become (design §9, last line; §7).
   *
   * Asking for the terminal view of a `dead` discovered conversation is an awakening *into a mode* —
   * `doRebind` routes it to `awaken({ mode })` rather than refusing, because the user asked for a
   * terminal and a dead conversation has no binding to rebind. For Codex there is no PTY adapter to
   * awaken into, and that is a boundary of CADRE rather than of this machine.
   *
   * Two things are asserted, and the second is the one that was missing. The refusal must **name the
   * vendor limitation** — the sentence it replaced said "on this daemon", which sends a reader to
   * retry somewhere identical — and it must carry a reason a *program* can read, because the client
   * has to decide whether to offer the terminal at all. Without that, the only statement of the
   * limitation arrives after the user has opened a terminal pane, in the chat tab they just left.
   *
   * And it stays a refusal of the *mode*: nothing is started, so the conversation is still dead and
   * still awakenable as a chat binding by typing into it.
   */
  it("refuses to awaken a codex conversation into a terminal, naming the vendor limitation", async () => {
    const { adapter, starts } = recordingAdapter("codex-app-server", "codex");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.adopt({
      sessionId: "codex-found-1", machineId: "local", vendor: "codex", cwd: "/x",
      agent: readOnlyAgent(), resumeId: "codex-found-1",
    });
    await flush();
    expect(mgr.stateOf("codex-found-1")).toBe("dead");

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.rebind", sessionId: "codex-found-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: (e) => replies.push(e) },
    );
    await flush();
    await flush();

    const refusal = replies.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    const data = refusal?.event.data as SessionErrorData | undefined;
    expect(data?.message).toMatch(/no terminal adapter for codex/i);
    expect(data?.message).not.toMatch(/on this daemon/);
    expect(data?.denied).toBe("vendor-has-no-adapter");
    // Refused the *mode*, not the conversation: nothing was started, and it is still awakenable.
    expect(starts).toEqual([]);
    expect(mgr.stateOf("codex-found-1")).toBe("dead");
    await mgr.stopAll();
  });
});

function recordingAdapter(
  id: string,
  vendor: "claude" | "codex" = "claude",
  vendorSessionId?: string,
) {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id, vendor, capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const queue = new AsyncEventQueue<NormalizedEvent>();
      queue.close();
      return { events: queue, async send() {}, async respondPermission() {}, async stop() {}, vendorSessionId };
    },
  };
  return { adapter, starts };
}

describe("SessionManager claimed ids", () => {
  it("injects its own sessionId into args when spawning a claude session", async () => {
    const { adapter, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(starts[0]).toMatchObject({ sessionId: "gen-1" });
  });

  it("isClaimed is true for an app-managed session id and false otherwise", async () => {
    const { adapter } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "app-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(mgr.isClaimed("app-1")).toBe(true);
    expect(mgr.isClaimed("nope")).toBe(false);
  });

  it("does not inject sessionId for a codex session", async () => {
    const { adapter, starts } = recordingAdapter("codex-app-server", "codex");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    expect(starts[0] ?? {}).not.toHaveProperty("sessionId");
  });
});

describe("SessionManager claims vendor-native ids", () => {
  it("claims an app-managed session's vendorSessionId so discovery can skip it", async () => {
    const { adapter } = recordingAdapter("codex-app-server", "codex", "ULID-1");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "app-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    expect(mgr.isClaimed("ULID-1")).toBe(true);   // the codex thread id, not our sessionId
    expect(mgr.isClaimed("app-1")).toBe(true);     // our app-managed id (existing behavior)
  });

  it("evicts a bogus mirror when an app-managed session claims its native id", async () => {
    const { adapter } = recordingAdapter("codex-app-server", "codex", "ULID-RACE"); // app-managed reports this vendorSessionId
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `app-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    // discovery adopted our own fresh session as a human-started mirror under the ULID (race lost)
    mgr.adopt({ sessionId: "ULID-RACE", machineId: "local", vendor: "codex", cwd: "/x", agent: readOnlyAgent() });
    await flush();
    expect(mgr.listSessions()).toContain("ULID-RACE");
    events.length = 0;
    // now the app-managed spawn completes and claims the same native id
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/x", args: {} });
    await flush();
    // bogus mirror evicted
    expect(mgr.listSessions()).not.toContain("ULID-RACE");
    expect(events.some((e) => e.type === "session.lifecycle" && e.change === "ended" && e.sessionId === "ULID-RACE")).toBe(true);
    expect(mgr.isClaimed("ULID-RACE")).toBe(true);
  });
});

describe("SessionManager takeover", () => {
  it("forks a human-started mirror into a writable app-managed session", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));

    mgr.adopt({ sessionId: "human-9", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(), resumeId: "human-9" });
    await flush();
    events.length = 0;

    mgr.handle({ type: "session.takeover", sessionId: "human-9", userId: "u", clientMsgId: "c", force: false });
    await flush();

    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.state}`);
    expect(changes).toContain("ended:dead");
    expect(changes).toContain("created:alive");
    // **In place, at the same id.** `forkSession` and a fresh `sessionId` are what made take-over
    // leave two roster entries and split one conversation across two transcripts.
    expect(starts.at(-1)).toEqual({ resume: "human-9" });
    expect(mgr.isClaimed("human-9")).toBe(true);
    // One entry, one history: the awakened conversation keeps the id it was discovered under.
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["human-9"]);
  });

  it("awakens a discovered conversation whose tailer was never materialised", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));

    mgr.registerDeferredMirror({
      sessionId: "human-lazy", machineId: "local", vendor: "claude", cwd: "/x", resumeId: "human-lazy",
      factory: async () => { throw new Error("takeover must not materialise the mirror"); },
    });
    await flush();
    events.length = 0;

    mgr.handle({ type: "session.takeover", sessionId: "human-lazy", userId: "u", clientMsgId: "c", force: false });
    await flush();

    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.state}`);
    expect(changes).toContain("ended:dead");
    expect(changes).toContain("created:alive");
    expect(starts.at(-1)).toEqual({ resume: "human-lazy" });
    expect(mgr.isClaimed("human-lazy")).toBe(true);
    // No phantom, and no second entry: the same id, awakened.
    expect(mgr.listSessionSummaries().map((s) => s.sessionId)).toEqual(["human-lazy"]);
  });

  it("ignores a concurrent duplicate takeover (awakens once)", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    mgr.adopt({ sessionId: "human-2", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(), resumeId: "human-2" });
    await flush();
    // fire two takeovers back-to-back (synchronous dispatch, before awaits resolve)
    mgr.handle({ type: "session.takeover", sessionId: "human-2", userId: "u", clientMsgId: "c1", force: false });
    mgr.handle({ type: "session.takeover", sessionId: "human-2", userId: "u", clientMsgId: "c2", force: false });
    await flush();
    // Invariant I1 at an entry that can now be triggered by typing: two agents must never be
    // started against one transcript.
    const resumes = starts.filter((a) => a && (a as Record<string, unknown>).resume === "human-2");
    expect(resumes).toHaveLength(1);
  });

  it("takes the keyboard rather than a process when the session is already alive", async () => {
    const { adapter } = livingAdapter();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "a-1", now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "a-1", userId: "u", clientMsgId: "c", force: false });
    await flush();
    // §5(a): nothing is stopped and nothing restarts. The write lease is what moves, and with the
    // lease free there is nobody to take it from - so this is an acquire, not an interruption.
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err).toBeUndefined();
    const turn = events.find((e): e is Extract<DaemonEventMsg, { type: "turn" }> => e.type === "turn");
    expect(turn?.holder?.userId).toBe("u");
    expect(turn?.takenFrom).toBeUndefined();
    await mgr.stopAll();
  });
});

describe("SessionManager codex takeover", () => {
  it("resumes a discovered codex conversation via resumeThreadId (no fork)", async () => {
    const { adapter, starts } = recordingAdapter("codex-app-server", "codex", "ULID-9");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.adopt({ sessionId: "ULID-9", machineId: "local", vendor: "codex", cwd: "/x", agent: readOnlyAgent(), resumeId: "ULID-9" });
    await flush();
    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "ULID-9", userId: "u", clientMsgId: "c", force: false });
    await flush();
    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.state}`);
    expect(changes).toContain("ended:dead");
    expect(changes).toContain("created:alive");
    expect(starts.at(-1)).toEqual({ resumeThreadId: "ULID-9" });   // NO forkSession/resume/sessionId
    expect(mgr.isClaimed("ULID-9")).toBe(true);
  });
});
