import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import type { BindingSpec, DaemonEventMsg, SessionErrorData, SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { SessionMode, SessionRebind } from "@cadre/protocol";
import { probeReporting } from "./liveness.testing.js";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import type { ConversationStore } from "./conversation/store.js";

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 10); });

interface Started {
  opts: SpawnOptions;
  session: AgentSession & { models: string[]; queue: AsyncEventQueue<NormalizedEvent> };
}

/** An adapter that records every start, and whose sessions may or may not support setModel. */
function recordingAdapter(options: {
  canSetModel?: boolean; vendor?: "claude" | "codex"; id?: string; mode?: "sdk" | "pty" | "acp";
  vendorSessionId?: string | undefined;
} = {}): {
  adapter: AgentAdapter;
  starts: Started[];
  /** How many agents this adapter ever had running at once — the direct statement of I1. */
  liveAgents: { now: number; peak: number };
  interrupts: () => number;
} {
  const starts: Started[] = [];
  const liveAgents = { now: 0, peak: 0 };
  let interrupts = 0;
  const adapter: AgentAdapter = {
    id: options.id ?? "rec",
    vendor: options.vendor ?? "claude",
    capabilities: { interactiveApprovals: true, ...(options.mode === undefined ? {} : { mode: options.mode }) },
    async start(opts) {
      const queue = new AsyncEventQueue<NormalizedEvent>();
      const models: string[] = [];
      liveAgents.now += 1;
      liveAgents.peak = Math.max(liveAgents.peak, liveAgents.now);
      let stopped = false;
      const session: Started["session"] = {
        events: queue,
        queue,
        models,
        vendorSessionId: "vendorSessionId" in options ? options.vendorSessionId : "native-1",
        async send() {},
        async interrupt() { interrupts += 1; },
        async respondPermission() {},
        async stop() {
          if (!stopped) { stopped = true; liveAgents.now -= 1; }
          queue.close();
        },
        ...(options.canSetModel === false
          ? {}
          : { setModel: async (model: string) => { models.push(model); } }),
      };
      starts.push({ opts, session });
      return session;
    },
  };
  return { adapter, starts, liveAgents, interrupts: () => interrupts };
}

function memoryStore(): ConversationStore & { bindings: Map<string, { spec: BindingSpec; endedAt: string | null }[]> } {
  const bindings = new Map<string, { spec: BindingSpec; endedAt: string | null }[]>();
  return {
    bindings,
    async createConversation() {},
    async getConversation() { return null; },
    async recordArtifact() {},
    async artifactsFor() { return []; },
    async conversationForNativeId() { return null; },
    async openBinding(conversationId, binding, at) {
      const rows = bindings.get(conversationId) ?? [];
      for (const row of rows) row.endedAt ??= at;
      rows.push({ spec: binding, endedAt: null });
      bindings.set(conversationId, rows);
    },
    async closeBinding(conversationId, at) {
      for (const row of bindings.get(conversationId) ?? []) row.endedAt ??= at;
    },
    async liveBinding(conversationId) {
      return bindings.get(conversationId)?.find((row) => row.endedAt === null)?.spec ?? null;
    },
    async bindingHistory() { return []; },
    async close() {},
  };
}

interface Harness {
  mgr: SessionManager;
  events: DaemonEventMsg[];
  errors: () => string[];
  /** The machine-readable half of every refusal so far — `SessionErrorData.denied`. */
  deniedReasons: () => (string | undefined)[];
  bindingEvents: () => { tier: string; restarted: boolean; from: BindingSpec; to: BindingSpec; conversationId: string }[];
  summary: () => SessionSummary;
  sessionEvents: () => SessionEventMsg[];
  /** Replies land in `events` too: `replyError` answers the requester only, never a broadcast. */
  ctx: { connectionId: string; identity: { userId: string; name: string }; reply: (e: DaemonEventMsg) => void };
}

async function spawn(
  adapter: AgentAdapter,
  args: Record<string, unknown> = {},
  deps: Partial<ConstructorParameters<typeof SessionManager>[0]> = {},
): Promise<Harness> {
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const events: DaemonEventMsg[] = [];
  const mgr = new SessionManager({
    registry,
    newId: () => "s-1",
    newConversationId: () => "c-1",
    now: () => "T",
    ...deps,
  });
  mgr.onEvent((event) => events.push(event));
  mgr.handle(
    { type: "session.spawn", machineId: "m", vendor: adapter.vendor, cwd: "/x", args: { adapterId: adapter.id, ...args } },
    { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: (e) => events.push(e) },
  );
  await flush();
  const sessionEvents = (): SessionEventMsg[] =>
    events.filter((e): e is SessionEventMsg => e.type === "session.event");
  return {
    mgr,
    events,
    ctx: { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: (e: DaemonEventMsg) => events.push(e) },
    errors: () => sessionEvents().filter((e) => e.event.kind === "error").map((e) => String((e.event.data as { message: string }).message)),
    deniedReasons: () => sessionEvents()
      .filter((e) => e.event.kind === "error")
      .map((e) => (e.event.data as SessionErrorData).denied),
    bindingEvents: () => sessionEvents().filter((e) => e.event.kind === "binding_changed").map((e) => e.event.data as never),
    summary: () => mgr.listSessionSummaries()[0]!,
    sessionEvents,
  };
}

describe("spawn splits typed binding args", () => {
  it("hands the adapter model, env and mcpServers as typed options rather than raw args", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter, {
      model: "opus",
      env: { MY_VAR: "1" },
      mcpServers: { fs: { command: "mcp-fs" } },
    });
    expect(starts[0]!.opts.model).toBe("opus");
    expect(starts[0]!.opts.env).toEqual({ MY_VAR: "1" });
    expect(starts[0]!.opts.mcpServers).toEqual({ fs: { command: "mcp-fs" } });
    // The typed keys are consumed, not forwarded twice.
    expect(starts[0]!.opts.args).not.toHaveProperty("model");
    expect(h.errors()).toEqual([]);
    await h.mgr.stopAll();
  });

  it("materializes endpoint into the variable the vendor reads, and records it on the binding", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter, { endpoint: "https://proxy.test" });
    expect(starts[0]!.opts.env).toEqual({ ANTHROPIC_BASE_URL: "https://proxy.test" });
    expect(h.mgr.bindingOf("s-1")).toEqual({ vendor: "claude", mode: "sdk", endpoint: "https://proxy.test" });
    expect(h.summary().endpoint).toBe("https://proxy.test");
    await h.mgr.stopAll();
  });

  it("lets the typed endpoint beat a hand-written env of the same name", async () => {
    // The recorded binding must not be able to disagree with the process actually running.
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter, { endpoint: "https://typed.test", env: { ANTHROPIC_BASE_URL: "https://raw.test" } });
    expect(starts[0]!.opts.env!.ANTHROPIC_BASE_URL).toBe("https://typed.test");
    await h.mgr.stopAll();
  });

  it("puts the conversation and its live binding on the summary", async () => {
    const { adapter } = recordingAdapter();
    const h = await spawn(adapter, { model: "opus" });
    expect(h.summary()).toMatchObject({ conversationId: "c-1", mode: "sdk", model: "opus" });
    await h.mgr.stopAll();
  });
});

describe("T0 rebind — model in place", () => {
  it("changes the model without restarting and records it in the normalized log", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    const seqBefore = h.summary().lastSeq;

    h.mgr.handle({ type: "session.setModel", sessionId: "s-1", model: "opus" }, h.ctx);
    await flush();

    expect(starts).toHaveLength(1); // no restart
    expect(starts[0]!.session.models).toEqual(["opus"]);
    expect(h.bindingEvents()).toEqual([{
      conversationId: "c-1", tier: "T0",
      from: { vendor: "claude", mode: "sdk" },
      to: { vendor: "claude", mode: "sdk", model: "opus" },
      restarted: false, lost: [],
    }]);
    // Continuous seq: the event lands on the same stream, one after the last.
    expect(h.summary().lastSeq).toBe(seqBefore + 1);
    expect(h.summary().model).toBe("opus");
    await h.mgr.stopAll();
  });

  it("refuses rather than restarting when the agent cannot change model in place", async () => {
    // The portability ledger's degradation, made visible: a T0 that cannot happen is a *reported*
    // T1, never a silent process restart.
    const { adapter, starts } = recordingAdapter({ canSetModel: false });
    const h = await spawn(adapter);

    h.mgr.handle({ type: "session.setModel", sessionId: "s-1", model: "opus" }, h.ctx);
    await flush();

    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/costs T1 \(restarts the agent process\)/);
    expect(h.mgr.bindingOf("s-1")?.model).toBeUndefined();
    await h.mgr.stopAll();
  });

  it("treats a rebind that changes nothing as a no-op, not an error", async () => {
    const { adapter } = recordingAdapter();
    const h = await spawn(adapter, { model: "opus" });
    h.mgr.handle({ type: "session.setModel", sessionId: "s-1", model: "opus" }, h.ctx);
    await flush();
    expect(h.errors()).toEqual([]);
    expect(h.bindingEvents()).toEqual([]);
    await h.mgr.stopAll();
  });
});

describe("T1 rebind — native resume", () => {
  // An endpoint change is P1's real T1: it needs a restart and the sdk adapter can execute it.
  // (A `mode` change is refused until P2 registers an adapter for that mode — see "rebind rules".)
  const toProxy = {
    type: "session.rebind", sessionId: "s-1", to: { endpoint: "https://proxy.test" },
    acceptTier: "T1", interrupt: false,
  } as const;

  it("refuses a restart the caller has not accepted", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);

    h.mgr.handle({ ...toProxy, acceptTier: "T0" }, h.ctx);
    await flush();

    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/above the accepted T0; resend session\.rebind with acceptTier "T1"/);
    expect(h.mgr.bindingOf("s-1")?.endpoint).toBeUndefined();
    await h.mgr.stopAll();
  });

  it("restarts the agent, resumes in place, and keeps the conversation continuous", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    const seqBefore = h.summary().lastSeq;

    h.mgr.handle(toProxy, h.ctx);
    await flush();

    expect(starts).toHaveLength(2);
    // Resume in place, never forkSession: §3.3 measured that forking discards undo history.
    expect(starts[1]!.opts.args).toMatchObject({ resume: "native-1" });
    expect(starts[1]!.opts.args).not.toHaveProperty("forkSession");
    expect(h.mgr.conversationIdOf("s-1")).toBe("c-1");
    expect(h.summary().endpoint).toBe("https://proxy.test");
    // Seq continues across the restart rather than resetting — the binding_changed event is the
    // next one on the same stream.
    expect(h.summary().lastSeq).toBeGreaterThan(seqBefore);
    expect(h.bindingEvents()).toEqual([{
      conversationId: "c-1", tier: "T1",
      from: { vendor: "claude", mode: "sdk" },
      to: { vendor: "claude", mode: "sdk", endpoint: "https://proxy.test" },
      restarted: true, lost: [],
    }]);
    // No two events may share a seq. The announcement is the *new* session's first event, so
    // computing its startSeq before emitting it on the old one would collide here.
    const seqs = h.sessionEvents().map((e) => e.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    await h.mgr.stopAll();
  });

  /**
   * **A rebind kills the process holding every open question, and no client could tell.**
   *
   * A `tool_use_id` belongs to the CLI invocation that minted it, so the replacement process has
   * never heard of one — a decision made after the restart can reach nothing at all. Before this,
   * `pendingRequests` kept the id, so the click was accepted, an attributed `approval_resolved` was
   * written, and the retraction arrived only once the new agent rejected it.
   */
  it("withdraws every open permission request when the conversation is rebound", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    // The agent asks, and nobody has answered when the rebind arrives.
    starts[0]!.session.queue.push({ kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } });
    await flush();

    h.mgr.handle(toProxy, h.ctx);
    await flush();

    const withdrawn = h.sessionEvents().filter((e) => e.event.kind === "permission_withdrawn");
    expect(withdrawn.map((e) => e.event.data)).toEqual([{
      requestId: "r-1",
      cause: "rebound",
      reason: "the conversation was rebound, so the process holding this call was replaced",
    }]);
    // On the outgoing session's stream, before the announcement of the binding that replaced it —
    // a withdrawal stamped after `binding_changed` would read as the *new* binding's business.
    const changed = h.sessionEvents().find((e) => e.event.kind === "binding_changed")!;
    expect(withdrawn[0]!.seq).toBeLessThan(changed.seq);

    // ...and the ledger went with it: a click that arrives now is refused rather than recorded.
    const replies: DaemonEventMsg[] = [];
    h.mgr.handle(
      { type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u", decision: "allow", scope: "once" },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("no permission request r-1 is awaiting a decision");
    expect(h.sessionEvents().filter((e) => e.event.kind === "approval_resolved")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("carries the replay buffer across the restart, announcement included", async () => {
    // §4.2 requires a rebind to survive replay-on-attach, not merely reach whoever was watching.
    const { adapter } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle(toProxy, h.ctx);
    await flush();

    const replayed: DaemonEventMsg[] = [];
    h.mgr.handle(
      { type: "session.attach", sessionId: "s-1", fromSeq: 0 },
      { connectionId: "late", identity: { userId: "late", name: "Late" }, reply: (e) => replayed.push(e) },
    );
    await flush();
    const kinds = replayed
      .filter((e): e is SessionEventMsg => e.type === "session.event")
      .map((e) => e.event.kind);
    expect(kinds).toContain("status");          // from before the rebind
    expect(kinds).toContain("binding_changed"); // and the rebind itself
    await h.mgr.stopAll();
  });

  it("does not announce the conversation as ended while its process is being replaced", async () => {
    const { adapter } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle(toProxy, h.ctx);
    await flush();
    expect(h.events.filter((e) => e.type === "session.lifecycle" && e.change === "ended")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("carries the new endpoint into the restarted process", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);

    h.mgr.handle(toProxy, h.ctx);
    await flush();

    expect(starts[1]!.opts.env).toEqual({ ANTHROPIC_BASE_URL: "https://proxy.test" });
    expect(h.mgr.bindingOf("s-1")?.endpoint).toBe("https://proxy.test");
    await h.mgr.stopAll();
  });

  it("gives the agent the endpoint's credentials but never the roster", async () => {
    // An endpoint is a URL a user typed. SessionSummary reaches every viewer of a shared machine
    // and binding_changed is archived, so neither may carry what the subprocess needs.
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);

    h.mgr.handle(
      {
        type: "session.rebind", sessionId: "s-1",
        to: { endpoint: "https://key:secret@proxy.test/v1?token=abc" },
        acceptTier: "T1", interrupt: false,
      },
      h.ctx,
    );
    await flush();

    expect(starts[1]!.opts.env!.ANTHROPIC_BASE_URL).toBe("https://key:secret@proxy.test/v1?token=abc");
    expect(h.summary().endpoint).toBe("https://proxy.test/v1");
    expect(JSON.stringify(h.bindingEvents())).not.toContain("secret");
    expect(JSON.stringify(h.bindingEvents())).not.toContain("token=abc");
    await h.mgr.stopAll();
  });

  it("closes the old binding row and opens the new one (I1 in the durable store)", async () => {
    const { adapter } = recordingAdapter();
    const store = memoryStore();
    const h = await spawn(adapter, {}, { conversations: store });

    h.mgr.handle(toProxy, h.ctx);
    await flush();

    const rows = store.bindings.get("c-1")!;
    expect(rows.map((row) => [row.spec.endpoint, row.endedAt !== null]))
      .toEqual([[undefined, true], ["https://proxy.test", false]]);
    await h.mgr.stopAll();
  });

  it("serializes concurrent rebinds so only one binding is ever live (I1)", async () => {
    const { adapter, starts, liveAgents } = recordingAdapter();
    const store = memoryStore();
    const h = await spawn(adapter, {}, { conversations: store });

    h.mgr.handle(toProxy, h.ctx);
    h.mgr.handle({ ...toProxy, to: { endpoint: "https://other.test" } }, h.ctx);
    h.mgr.handle(toProxy, h.ctx);
    await flush();
    await flush();

    // Two live agents for one conversation is the corruption §2.1 calls I1 — two processes with the
    // same --session-id writing the same transcript in the same cwd.
    expect(liveAgents.peak).toBe(1);
    // Each request recomputed its tier against the binding the previous one produced, rather than
    // all three racing off the binding they happened to observe first. Without serialization every
    // `from` would read `sdk`.
    expect(h.bindingEvents().map((e) => [e.from.endpoint, e.to.endpoint])).toEqual([
      [undefined, "https://proxy.test"],
      ["https://proxy.test", "https://other.test"],
      ["https://other.test", "https://proxy.test"],
    ]);
    expect(store.bindings.get("c-1")!.filter((row) => row.endedAt === null)).toHaveLength(1);
    expect(h.mgr.bindingOf("s-1")?.endpoint).toBe("https://proxy.test");
    expect(starts).toHaveLength(4);
    expect(h.errors()).toEqual([]);
    await h.mgr.stopAll();
  });

  it("reports the conversation as errored when the new binding will not start", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    const original = adapter.start.bind(adapter);
    adapter.start = async () => { throw new Error("no such model"); };

    h.mgr.handle(toProxy, h.ctx);
    await flush();

    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/rebind failed: no such model/);
    // Retired through the normal path rather than left as a ghost: a conversation with no binding
    // and no Session used to be unreachable by stop() forever.
    expect(h.mgr.listSessionSummaries()).toEqual([]);
    expect(h.mgr.conversationIdOf("s-1")).toBeUndefined();
    adapter.start = original;
    await h.mgr.stopAll();
  });
});

describe("rebind rules", () => {
  it("blocks a rebind while someone holds the turn, and proceeds when told to interrupt", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, h.ctx);
    await flush();

    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { endpoint: "https://proxy.test" }, acceptTier: "T1", interrupt: false },
      h.ctx,
    );
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/requires an idle conversation; U holds the turn/);

    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { endpoint: "https://proxy.test" }, acceptTier: "T1", interrupt: true },
      h.ctx,
    );
    await flush();
    expect(starts).toHaveLength(2);
    await h.mgr.stopAll();
  });

  it("interrupts the turn in flight on a T0, which leaves the process running", async () => {
    // T1 gets this free — session.stop() interrupts on its way out. Without it here, `interrupt`
    // would release the lease and change the model under a turn nobody stopped.
    const { adapter, interrupts } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle({ type: "turn.acquire", sessionId: "s-1" }, h.ctx);
    await flush();

    h.mgr.handle({ type: "session.rebind", sessionId: "s-1", to: { model: "opus" }, acceptTier: "T0", interrupt: true }, h.ctx);
    await flush();
    expect(interrupts()).toBe(1);
    expect(h.mgr.bindingOf("s-1")?.model).toBe("opus");
    await h.mgr.stopAll();
  });

  /**
   * A discovered conversation carries **no mode at all**, which is what the deleted `mirror` member
   * was standing in for: nothing of CADRE's is executing it, so there is no binding, so there is
   * nothing to name. `mode` is meaningful only while `state === "alive"`.
   */
  it("gives a discovered conversation no binding mode", async () => {
    const registry = new AdapterRegistry();
    const mgr = new SessionManager({ registry, now: () => "T" });
    const queue = new AsyncEventQueue<NormalizedEvent>();
    mgr.adopt({
      sessionId: "found-1", machineId: "m", vendor: "claude", cwd: "/x",
      agent: { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } },
    });
    await flush();
    expect(mgr.listSessionSummaries()[0]!.mode).toBeUndefined();
    expect(mgr.listSessionSummaries()[0]!.state).toBe("dead");
    await mgr.stopAll();
  });

  /**
   * Rebinding an **occupied** conversation is refused, and the refusal names the process — because
   * the escape from one is a take-over that stops it, not a rebind that would put a second writer
   * on the transcript.
   */
  it("refuses to rebind a conversation another process is running", async () => {
    const registry = new AdapterRegistry();
    const mgr = new SessionManager({
      registry, now: () => "T",
      liveness: probeReporting({ kind: "process", pid: 4821, cwd: "/x" }),
    });
    const queue = new AsyncEventQueue<NormalizedEvent>();
    mgr.adopt({
      sessionId: "held-1", machineId: "m", vendor: "claude", cwd: "/x",
      agent: { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } },
    });
    await flush();
    expect(mgr.listSessionSummaries()[0]!.state).toBe("occupied");

    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.rebind", sessionId: "held-1", to: { mode: "sdk" }, acceptTier: "T1", interrupt: false },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("pid 4821");
    await mgr.stopAll();
  });

  it("refuses an observer, whose role is read-only", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "obs", role: "observer" }, h.ctx);
    await flush();

    const replies: DaemonEventMsg[] = [];
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false },
      { connectionId: "c2", identity: { userId: "obs", name: "Obs" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(starts).toHaveLength(1);
    expect(JSON.stringify(replies)).toContain("observer role is read-only");
    await h.mgr.stopAll();
  });

  it("refuses a mode no adapter on this daemon can execute", async () => {
    // Restarting the sdk adapter while recording `pty` would make the summary and the durable
    // binding row disagree with the process actually running. P2 registers a pty adapter.
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle({ type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false }, h.ctx);
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/mode pty has no adapter on this daemon/);
    // Claude *can* run in a terminal, so this daemon's silence is a property of this install and
    // another machine may well differ. The refusal says which kind of no it is, so the two cases
    // below cannot be read as the same problem.
    expect(h.deniedReasons()).toEqual(["not-registered-here"]);
    expect(h.mgr.bindingOf("s-1")?.mode).toBe("sdk");
    await h.mgr.stopAll();
  });

  /**
   * The per-vendor gap the liveness design §7 says "must be reported, not hidden".
   *
   * There is no Codex PTY adapter and there is not going to be one on some other machine, so the
   * refusal a Codex conversation gets has to be a *different statement* from the one above. It was
   * the same sentence: `mode pty has no adapter on this daemon` — which names the daemon, and so
   * tells a reader to retry somewhere else, restart, or file a bug. Three things that cannot work.
   *
   * `denied` is the half a program reads. A client that must decide whether to *offer* a terminal at
   * all cannot do it by matching on English, and that decision is the difference between stating a
   * limitation up front and letting the user discover it as a pane that never fills in.
   */
  it("refuses a codex terminal as a boundary of CADRE, not as a missing adapter", async () => {
    const { adapter, starts } = recordingAdapter({ vendor: "codex", id: "codex-app-server" });
    const h = await spawn(adapter);
    h.mgr.handle({ type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false }, h.ctx);
    await flush();

    expect(starts).toHaveLength(1);
    const message = h.errors().join();
    expect(message).toMatch(/no terminal adapter for codex/i);
    // Says what it *can* be instead, so the answer is not only a wall.
    expect(message).toMatch(/chat \(sdk\) binding/);
    // And does not blame the daemon for something no daemon has.
    expect(message).not.toMatch(/on this daemon/);
    expect(h.deniedReasons()).toEqual(["vendor-has-no-adapter"]);
    expect(h.mgr.bindingOf("s-1")?.mode).toBe("sdk");
    await h.mgr.stopAll();
  });

  it("takes its mode from the adapter that is actually running", async () => {
    // P1 defaulted the binding to `sdk` whatever the resolved adapter was, so pinning an adapter that
    // advertises `pty` produced a session running one thing and recording another. The mode a summary
    // reports has to be the mode of the process, so the rebind here is a *no-op*: the conversation is
    // already in the mode it is being asked to move to.
    //
    // The sdk -> pty transition itself is covered in `manager.pty.test.ts`, where two adapters are
    // registered and resolution has a real choice to make.
    const { adapter, starts } = recordingAdapter({ mode: "pty" });
    const h = await spawn(adapter);
    expect(h.mgr.bindingOf("s-1")?.mode).toBe("pty");
    expect(h.summary().mode).toBe("pty");
    h.mgr.handle({ type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false }, h.ctx);
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors()).toEqual([]);
    await h.mgr.stopAll();
  });

  /**
   * `mirror` used to be a `SessionMode` the daemon had to refuse by hand, with a message that gave
   * the game away: "a staging state, not a rebind destination" is a mode saying it is not one. It
   * is gone from the enum, so it is now rejected as *not a mode at all* - which is both the truth
   * and one fewer hand-written refusal to keep in step.
   */
  it("no longer knows mirror as a mode at all", () => {
    expect(SessionMode.safeParse("mirror").success).toBe(false);
    expect(SessionMode.options).toEqual(["sdk", "pty", "acp"]);
    expect(SessionRebind.safeParse({
      type: "session.rebind", sessionId: "s-1", to: { mode: "mirror" }, acceptTier: "T1", interrupt: false,
    }).success).toBe(false);
  });

  it("refuses to resume a codex thread whose native id is not known yet", async () => {
    // Claude's transcript stem is the CADRE session id by construction, so the fallback is exact.
    // Codex names its rollout after a runtime thread id; guessing would resume nothing, or
    // something else — after the old process has already been stopped.
    const { adapter, starts } = recordingAdapter({ vendor: "codex", vendorSessionId: undefined });
    const h = await spawn(adapter);
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { endpoint: "https://proxy.test" }, acceptTier: "T1", interrupt: false },
      h.ctx,
    );
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/cannot resume: no codex session id is known yet/);
    await h.mgr.stopAll();
  });

  it("refuses a second live binding for a conversation it is already executing (I1)", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", conversationId: "c-1", args: { adapterId: adapter.id } },
      h.ctx,
    );
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/conversation c-1 already has a live binding \(session s-1\)/);
    await h.mgr.stopAll();
  });

  it("charges T1 for an MCP server whose config changed under an unchanged name", async () => {
    // Name comparison alone would call this unchanged and run nothing — a rewritten command or
    // credential needs the restart just as much as a renamed server does.
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter, { mcpServers: { fs: { command: "mcp-fs", args: ["--root", "/a"] } } });
    const to = { mcpServers: { fs: { command: "mcp-fs", args: ["--root", "/b"] } } };

    h.mgr.handle({ type: "session.rebind", sessionId: "s-1", to, acceptTier: "T0", interrupt: false }, h.ctx);
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/costs T1/);

    h.mgr.handle({ type: "session.rebind", sessionId: "s-1", to, acceptTier: "T1", interrupt: false }, h.ctx);
    await flush();
    expect(starts).toHaveLength(2);
    expect(starts[1]!.opts.mcpServers).toEqual({ fs: { command: "mcp-fs", args: ["--root", "/b"] } });
    await h.mgr.stopAll();
  });

  it("charges nothing for resending the MCP servers already running", async () => {
    // The daemon holds the live configs, so it can tell "same servers, same configs" from "same
    // names, different configs". Without handing them to the tier calculation, both would be T1 and
    // a UI that re-sends its state would restart the agent for nothing.
    const { adapter, starts } = recordingAdapter();
    const servers = { fs: { command: "mcp-fs", args: ["--root", "/a"] } };
    const h = await spawn(adapter, { mcpServers: servers });

    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mcpServers: servers }, acceptTier: "T0", interrupt: false },
      h.ctx,
    );
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors()).toEqual([]);
    await h.mgr.stopAll();
  });

  it("refuses a cross-vendor rebind, which is T2 and not implemented yet", async () => {
    const { adapter, starts } = recordingAdapter();
    const h = await spawn(adapter);
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { vendor: "codex" }, acceptTier: "T3", interrupt: false },
      h.ctx,
    );
    await flush();
    expect(starts).toHaveLength(1);
    expect(h.errors().join()).toMatch(/tier T2 \(vendor change\) is not implemented/);
    await h.mgr.stopAll();
  });

  it("answers an unknown session on the requesting connection only", async () => {
    const { adapter } = recordingAdapter();
    const h = await spawn(adapter);
    const replies: DaemonEventMsg[] = [];
    h.mgr.handle(
      { type: "session.rebind", sessionId: "nope", to: { mode: "pty" }, acceptTier: "T1", interrupt: false },
      { connectionId: "c2", identity: { userId: "u", name: "U" }, reply: (e) => replies.push(e) },
    );
    await flush();
    expect(JSON.stringify(replies)).toContain("unknown session nope");
    await h.mgr.stopAll();
  });
});
