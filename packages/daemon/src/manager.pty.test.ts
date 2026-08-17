import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent, PtyChannel, SpawnOptions } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import type {
  BinaryFrameHeaderMsg, DaemonEventMsg, PtyOutputMsg, PtySnapshotMsg, SessionEventMsg,
} from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import type { ConversationStore, LiveSessionRecord } from "./conversation/store.js";

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 10); });
const ESC = "\u001b";
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");
const fromB64 = (data: string): string => Buffer.from(data, "base64").toString("utf8");

interface FakePty {
  channel: PtyChannel;
  /** Bytes a client wrote to the terminal, decoded. */
  written: () => string;
  /** Push output as the PTY would. */
  emit: (text: string) => void;
  listeners: () => number;
}

function fakePtyChannel(cols: number, rows: number, pid: number): FakePty {
  const listeners: ((chunk: Uint8Array) => void)[] = [];
  const writes: string[] = [];
  // Mutable, and read through getters below, because a real agent PTY resizes now (`pty.resize`):
  // a channel whose `cols` were captured once would report the geometry the child was born at
  // forever, and every assertion about a resize would pass against a screen that never moved.
  let size = { cols, rows };
  return {
    written: () => writes.join(""),
    emit: (text) => { for (const listener of [...listeners]) listener(new Uint8Array(Buffer.from(text, "utf8"))); },
    listeners: () => listeners.length,
    channel: {
      get cols() { return size.cols; },
      get rows() { return size.rows; },
      pid,
      onData(listener) {
        listeners.push(listener);
        return () => { listeners.splice(listeners.indexOf(listener), 1); };
      },
      write(data) { writes.push(Buffer.from(data).toString("utf8")); },
      resize(nextCols, nextRows) { size = { cols: nextCols, rows: nextRows }; },
    },
  };
}

/** A channel with no `resize` — a fake, a replay, or any consumer that does not offer one. */
function unresizablePtyChannel(cols: number, rows: number, pid: number): FakePty {
  const fake = fakePtyChannel(cols, rows, pid);
  const { resize: _dropped, ...rest } = fake.channel;
  return { ...fake, channel: rest };
}

interface StartedPty {
  opts: SpawnOptions;
  pty: FakePty;
  session: AgentSession;
  sends: string[];
  /** Push a normalized event as the transcript tail would, which is the only writer of the log (I4). */
  tail: (event: NormalizedEvent) => void;
  /** End the agent's event stream, as a CLI exiting on its own does. */
  end: () => void;
}

/** A `pty`-mode adapter over a fake terminal: everything the daemon touches, no process. */
function ptyAdapter(options: { id?: string; pid?: number; resizable?: boolean } = {}): {
  adapter: AgentAdapter;
  starts: StartedPty[];
  latest: () => StartedPty;
} {
  const starts: StartedPty[] = [];
  const adapter: AgentAdapter = {
    id: options.id ?? "claude-pty",
    vendor: "claude",
    capabilities: { interactiveApprovals: false, mode: "pty" },
    async start(opts) {
      const queue = new AsyncEventQueue<NormalizedEvent>();
      const make = options.resizable === false ? unresizablePtyChannel : fakePtyChannel;
      const pty = make(opts.cols ?? 80, opts.rows ?? 24, options.pid ?? 1234);
      const sends: string[] = [];
      const session: AgentSession = {
        events: queue,
        pty: pty.channel,
        vendorSessionId: "native-1",
        async send(text) { sends.push(text); },
        async respondPermission() {},
        async stop() { queue.close(); },
      };
      starts.push({ opts, pty, session, sends, tail: (event) => queue.push(event), end: () => queue.close() });
      return session;
    },
  };
  return { adapter, starts, latest: () => starts[starts.length - 1] as StartedPty };
}

/** An `sdk`-mode adapter, for the rebind-into-pty path. */
function sdkAdapter(options: { id?: string } = {}): {
  adapter: AgentAdapter;
  sends: string[];
  /** Every `start` this adapter served — how a refusal is told from a session that ran. */
  starts: SpawnOptions[];
} {
  const sends: string[] = [];
  const starts: SpawnOptions[] = [];
  return {
    sends,
    starts,
    adapter: {
      id: options.id ?? "claude",
      vendor: "claude",
      capabilities: { interactiveApprovals: true },
      async start(opts) {
        starts.push(opts);
        const queue = new AsyncEventQueue<NormalizedEvent>();
        return {
          events: queue,
          vendorSessionId: "native-1",
          async send(text: string) { sends.push(text); },
          async respondPermission() {},
          async setModel() {},
          async stop() { queue.close(); },
        };
      },
    },
  };
}

function liveSessionStore(): ConversationStore & { live: Map<string, LiveSessionRecord> } {
  const live = new Map<string, LiveSessionRecord>();
  return {
    live,
    async createConversation() {},
    async getConversation() { return null; },
    async recordArtifact() {},
    async artifactsFor() { return []; },
    async conversationForNativeId() { return null; },
    async openBinding() {},
    async closeBinding() {},
    async liveBinding() { return null; },
    async bindingHistory() { return []; },
    async close() {},
    async recordLiveSession(record) { live.set(record.nativeSessionId, record); },
    async clearLiveSession(nativeSessionId) { live.delete(nativeSessionId); },
    async liveSessions() { return [...live.values()]; },
  };
}

interface Harness {
  mgr: SessionManager;
  events: DaemonEventMsg[];
  /** Frames delivered to a named connection (what `ctx.reply` would send it). */
  replies: (connectionId: string) => DaemonEventMsg[];
  ctxFor: (connectionId: string, userId?: string) => {
    connectionId: string;
    identity: { userId: string; name: string };
    reply: (e: DaemonEventMsg) => void;
  };
  errors: (connectionId?: string) => string[];
}

async function spawnPtySession(
  adapters: AgentAdapter[],
  args: Record<string, unknown>,
  deps: Partial<ConstructorParameters<typeof SessionManager>[0]> = {},
): Promise<Harness> {
  const registry = new AdapterRegistry();
  for (const adapter of adapters) registry.register(adapter);
  const events: DaemonEventMsg[] = [];
  const perConnection = new Map<string, DaemonEventMsg[]>();
  const mgr = new SessionManager({
    registry, newId: () => "s-1", newConversationId: () => "c-1", now: () => "T", ...deps,
  });
  mgr.onEvent((event) => events.push(event));
  const ctxFor = (connectionId: string, userId = "u"): Harness["ctxFor"] extends never ? never : {
    connectionId: string; identity: { userId: string; name: string }; reply: (e: DaemonEventMsg) => void;
  } => {
    const sink = perConnection.get(connectionId) ?? [];
    perConnection.set(connectionId, sink);
    return {
      connectionId,
      identity: { userId, name: userId.toUpperCase() },
      reply: (event) => { sink.push(event); },
    };
  };
  mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args }, ctxFor("conn"));
  await flush();
  return {
    mgr,
    events,
    replies: (connectionId) => perConnection.get(connectionId) ?? [],
    ctxFor,
    errors: (connectionId) => {
      const source = connectionId === undefined
        ? events
        : [...events, ...(perConnection.get(connectionId) ?? [])];
      return source
        .filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "error")
        .map((e) => JSON.stringify(e.event.data));
    },
  };
}

function ptyFrames(frames: DaemonEventMsg[]): (PtySnapshotMsg | PtyOutputMsg)[] {
  return frames.filter((f): f is PtySnapshotMsg | PtyOutputMsg => f.type === "pty.snapshot" || f.type === "pty.output");
}

describe("a pty binding is a real destination (§3.1, §4.1)", () => {
  it("spawns in pty mode and records the size the PTY allocated (§7.3)", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty", cols: 120, rows: 40 });
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ mode: "pty", cols: 120, rows: 40 });
    expect([latest().opts.cols, latest().opts.rows]).toEqual([120, 40]);
    await h.mgr.stopAll();
  });

  it("records the PTY's actual size when the caller named none, so a later resize is priced right", async () => {
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    // The adapter allocated 80x24; recording "unspecified" would make `{ cols: 80 }` look like a change.
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ cols: 80, rows: 24 });
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { cols: 80, rows: 24 }, acceptTier: "T0", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("refuses a spawn in a mode no adapter can execute, rather than lying about the mode", async () => {
    // P1 read `mode` into the recorded binding while resolving the adapter by vendor alone, so this
    // spawn started the sdk adapter and reported `pty`.
    const { adapter } = sdkAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    expect(h.mgr.bindingOf("s-1")).toBeUndefined();
    expect(h.errors().join()).toMatch(/no adapter for vendor claude in mode pty/);
    await h.mgr.stopAll();
  });

  it("rebinds sdk -> pty as a T1 destination, with no adapterId pinned", async () => {
    // The seam P1 left: a conversation bound in `sdk` mode names no adapter, so resolution has to be
    // by (vendor, mode) or the daemon refuses a mode it can in fact execute.
    const sdk = sdkAdapter();
    const pty = ptyAdapter();
    const h = await spawnPtySession([sdk.adapter, pty.adapter], {});
    expect(h.mgr.bindingOf("s-1")?.mode).toBe("sdk");
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "pty", cols: 100, rows: 30 }, acceptTier: "T1", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn")).toEqual([]);
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ mode: "pty", cols: 100, rows: 30 });
    expect(pty.starts).toHaveLength(1);
    // Resume in place, never a fork (§3.3).
    expect(pty.latest().opts.args).toMatchObject({ resume: "native-1" });
    expect(pty.latest().opts.args?.forkSession).toBeUndefined();
    await h.mgr.stopAll();
  });

  it("announces the restart, because entering PTY mode can never be silent (§4.2)", async () => {
    const sdk = sdkAdapter();
    const pty = ptyAdapter();
    const h = await spawnPtySession([sdk.adapter, pty.adapter], {});
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    const changed = h.events
      .filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "binding_changed")
      .map((e) => e.event.data as { tier: string; restarted: boolean; to: { mode: string } });
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ tier: "T1", restarted: true, to: { mode: "pty" } });
    await h.mgr.stopAll();
  });

  it("refuses to enter PTY mode on a T0 budget", async () => {
    const sdk = sdkAdapter();
    const pty = ptyAdapter();
    const h = await spawnPtySession([sdk.adapter, pty.adapter], {});
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T0", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn").join()).toMatch(/costs T1 \(restarts the agent process\)/);
    expect(pty.starts).toHaveLength(0);
    await h.mgr.stopAll();
  });

  it("hands the pty adapter the transcript to tail, which is its structure channel (§3.1)", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, {
      vendorTranscriptPath: (vendor, nativeId, cwd) => `/vendor/${vendor}/${cwd}/${nativeId}.jsonl`,
    });
    expect(latest().opts.args?.transcriptPath).toBe("/vendor/claude//work/s-1.jsonl");
    await h.mgr.stopAll();
  });

  it("records the PTY process it owns, and forgets it when the session ends (§2.2)", async () => {
    const store = liveSessionStore();
    const { adapter } = ptyAdapter({ pid: 4242 });
    const h = await spawnPtySession([adapter], { mode: "pty" }, { conversations: store });
    expect([...store.live.values()]).toEqual([
      { nativeSessionId: "native-1", pid: 4242, cwd: "/work", startedAt: "T" },
    ]);
    await h.mgr.stop("s-1");
    await flush();
    expect([...store.live.values()]).toEqual([]);
    await h.mgr.stopAll();
  });

  it("forgets the PTY process when a rebind leaves PTY mode", async () => {
    // The rebind path replaces the bridge inside `register`, so it never goes through the retire path
    // that `stop` uses. Without an explicit clear, the row outlives the process it describes and no
    // later `stop` will remove it, because by then there is no bridge to notice.
    const store = liveSessionStore();
    const pty = ptyAdapter({ pid: 4242 });
    const sdk = sdkAdapter();
    const h = await spawnPtySession([pty.adapter, sdk.adapter], { mode: "pty" }, { conversations: store });
    expect([...store.live.keys()]).toEqual(["native-1"]);
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "sdk" }, acceptTier: "T1", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn")).toEqual([]);
    expect([...store.live.keys()]).toEqual([]);
    await h.mgr.stopAll();
  });

  it("forgets the PTY process when the CLI exits on its own", async () => {
    // A human typing `/exit` ends the session without anyone calling `stop`. A row left behind then
    // claims a live PTY for a dead pid — and the bridge would keep its subscribers for a gone process.
    const store = liveSessionStore();
    const { adapter, latest } = ptyAdapter({ pid: 4242 });
    const h = await spawnPtySession([adapter], { mode: "pty" }, { conversations: store });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    expect([...store.live.keys()]).toEqual(["native-1"]);
    latest().end();
    await flush();
    expect([...store.live.keys()]).toEqual([]);
    // And the terminal is gone: a fresh attach is refused rather than answered with a dead screen.
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("later"));
    await flush();
    expect(h.errors("later").join()).toMatch(/has no terminal/);
    await h.mgr.stopAll();
  });

  it("takes the mode from the adapter when the caller pins one and names no mode", async () => {
    // `adapterId: "claude-pty"` with no `mode` resolves the pty adapter. Defaulting the binding to
    // `sdk` there recorded — and persisted — a binding that disagreed with the running process.
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { adapterId: "claude-pty" });
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ mode: "pty", cols: 80, rows: 24 });
    await h.mgr.stopAll();
  });
});

describe("a rebind that names a size is still a restart, and is priced as one", () => {
  it("refuses a size change that was not paid for", async () => {
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty", cols: 80, rows: 24 });
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { cols: 200 }, acceptTier: "T0", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn").join()).toMatch(/costs T1/);
    // Unchanged: *this* message restarts the process, so it cannot happen on T0 consent. The cheap
    // path to the same screen is `pty.resize`, which is not a rebind at all.
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ cols: 80, rows: 24 });
    await h.mgr.stopAll();
  });

  it("performs one when the caller accepts the restart", async () => {
    const { adapter, starts } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty", cols: 80, rows: 24 });
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { cols: 200, rows: 60 }, acceptTier: "T1", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn")).toEqual([]);
    expect(starts).toHaveLength(2);
    expect([starts[1]?.opts.cols, starts[1]?.opts.rows]).toEqual([200, 60]);
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ cols: 200, rows: 60 });
    await h.mgr.stopAll();
  });

  it("ignores a size offered to a binding that has no terminal", async () => {
    const sdk = sdkAdapter();
    // Recorded at spawn, a size on an `sdk` binding would be persisted as the shape of a screen that
    // does not exist — and the roster and the `binding` row are supposed to describe the process.
    const h = await spawnPtySession([sdk.adapter], { cols: 120, rows: 40 });
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ mode: "sdk" });
    expect(h.mgr.bindingOf("s-1")?.cols).toBeUndefined();
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { cols: 200, rows: 60 }, acceptTier: "T0", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    // Not an error and not a restart: a client volunteering its pane size must not relaunch an agent
    // that has no screen.
    expect(h.errors("conn")).toEqual([]);
    expect(h.mgr.bindingOf("s-1")?.cols).toBeUndefined();
    await h.mgr.stopAll();
  });

  it("drops the size when a conversation leaves PTY mode", async () => {
    // The reachable direction of the same rule: a summary that kept `cols` after the terminal was
    // gone would describe a screen that does not exist, and would price the next rebind against it.
    const sdk = sdkAdapter();
    const pty = ptyAdapter();
    const h = await spawnPtySession([pty.adapter, sdk.adapter], { mode: "pty", cols: 120, rows: 40 });
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ cols: 120, rows: 40 });
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "sdk" }, acceptTier: "T1", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    expect(h.errors("conn")).toEqual([]);
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ mode: "sdk" });
    expect(h.mgr.bindingOf("s-1")?.cols).toBeUndefined();
    expect(h.mgr.bindingOf("s-1")?.rows).toBeUndefined();
    await h.mgr.stopAll();
  });
});

describe("pty.resize: the terminal follows the pane of whoever may write to it", () => {
  const snapshots = (frames: DaemonEventMsg[]): PtySnapshotMsg[] =>
    frames.filter((f): f is PtySnapshotMsg => f.type === "pty.snapshot");

  it("resizes the child and records the size it actually took", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 160, rows: 48 }, h.ctxFor("a", "alice"));
    await flush();
    expect([latest().pty.channel.cols, latest().pty.channel.rows]).toEqual([160, 48]);
    // Read back from the channel, so `bindingOf` describes the process rather than its birth size -
    // otherwise a later `{ cols: 160 }` rebind would be charged a restart to change nothing.
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ cols: 160, rows: 48 });
    await h.mgr.stopAll();
  });

  it("tells everyone watching, so a viewer stops letterboxing against the old grid", async () => {
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("b", "bob"));
    await flush();
    expect(snapshots(h.replies("b")).at(-1)).toMatchObject({ cols: 80, rows: 24 });
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 120, rows: 36 }, h.ctxFor("a", "alice"));
    await flush();
    // The geometry lives in the snapshot and nowhere else on this channel, so a second one is the
    // only way a viewer who did not resize learns the screen changed shape.
    expect(snapshots(h.replies("b")).at(-1)).toMatchObject({ cols: 120, rows: 36 });
    await h.mgr.stopAll();
  });

  it("refuses a viewer who is not the one typing, so nobody reflows a TUI mid-sentence", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    // Typing is what claims the lease, so this is Alice at the keyboard.
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("ls") }, h.ctxFor("a", "alice"));
    await flush();
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 200, rows: 60 }, h.ctxFor("b", "bob"));
    await flush();
    expect([latest().pty.channel.cols, latest().pty.channel.rows]).toEqual([80, 24]);
    // No *error*, unlike a refused keystroke: a client only sends this when it believes the rule
    // holds, so the refusal means it lost a race, and a notice per `ResizeObserver` tick during
    // somebody else's turn would bury the pane in sentences about nothing the reader did.
    expect(h.errors("b")).toEqual([]);
    await h.mgr.stopAll();
  });

  /**
   * **Silence would not be enough, and this is why.**
   *
   * A client resizes its *own* renderer before asking - that is what makes a drag feel like a drag -
   * so a refused resize leaves that renderer on a grid the child never adopted, and every byte after
   * it is drawn into the wrong shape until something else re-snapshots. The refusal therefore
   * answers with the screen as it actually is: no error, no broadcast, one frame to the caller that
   * says "it did not move" in the language this channel already speaks.
   */
  it("hands a refused caller the screen as it is, so it cannot be left on a grid nothing has", async () => {
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("ls") }, h.ctxFor("a", "alice"));
    await flush();
    const before = snapshots(h.replies("b")).length;

    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 200, rows: 60 }, h.ctxFor("b", "bob"));
    await flush();

    expect(snapshots(h.replies("b")).at(-1)).toMatchObject({ cols: 80, rows: 24 });
    expect(snapshots(h.replies("b")).length).toBe(before + 1);
    // Only the caller. Everybody else's screen did not change, so telling them would be a rebuild
    // of every terminal in the session for one client's race.
    expect(snapshots(h.replies("a"))).toEqual([]);
    await h.mgr.stopAll();
  });

  it("corrects an observer the same way", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "obs", role: "observer" }, h.ctxFor("conn", "u"));
    await flush();

    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 200, rows: 60 }, h.ctxFor("o", "obs"));
    await flush();

    expect([latest().pty.channel.cols, latest().pty.channel.rows]).toEqual([80, 24]);
    expect(snapshots(h.replies("o")).at(-1)).toMatchObject({ cols: 80, rows: 24 });
    await h.mgr.stopAll();
  });

  it("lets the lease holder resize while they hold it", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("ls") }, h.ctxFor("a", "alice"));
    await flush();
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 200, rows: 60 }, h.ctxFor("a", "alice"));
    await flush();
    expect([latest().pty.channel.cols, latest().pty.channel.rows]).toEqual([200, 60]);
    await h.mgr.stopAll();
  });

  it("lets anyone who may write resize while the lease is free", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    // Nobody has typed, so nobody holds the keyboard. A session nobody is working in is shaped by
    // whoever is looking at it - otherwise a solo reader's terminal would sit at its birth size
    // until they typed, which is exactly the "why is this 80 columns" the picker used to cause.
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 132, rows: 43 }, h.ctxFor("b", "bob"));
    await flush();
    expect([latest().pty.channel.cols, latest().pty.channel.rows]).toEqual([132, 43]);
    await h.mgr.stopAll();
  });

  it("does not claim the lease, so opening a pane never takes the keyboard", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 132, rows: 43 }, h.ctxFor("b", "bob"));
    await flush();
    // Alice can still take the keyboard by typing. Had the resize claimed it, merely *fitting* a
    // terminal would lock every other participant out for the life of the lease - the same defect
    // `isTerminalReportOnly` exists to prevent, arriving by another door.
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("mine") }, h.ctxFor("a", "alice"));
    await flush();
    expect(latest().pty.written()).toBe("mine");
    expect(h.errors("a")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("refuses an observer, because reflowing a TUI is writing to it", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "obs", role: "observer" }, h.ctxFor("conn", "u"));
    await flush();
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 200, rows: 60 }, h.ctxFor("o", "obs"));
    await flush();
    expect([latest().pty.channel.cols, latest().pty.channel.rows]).toEqual([80, 24]);
    await h.mgr.stopAll();
  });

  it("moves nothing, and broadcasts nothing, when the channel had no size to change", async () => {
    const { adapter } = ptyAdapter({ resizable: false });
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("b", "bob"));
    await flush();
    const before = snapshots(h.replies("b")).length;
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 120, rows: 36 }, h.ctxFor("b", "bob"));
    await flush();
    // The caller is corrected - it resized its own renderer for a change that did not happen - and
    // the snapshot it gets names the size the terminal is still on rather than the one it asked for.
    expect(snapshots(h.replies("b"))).toHaveLength(before + 1);
    expect(snapshots(h.replies("b")).at(-1)).toMatchObject({ cols: 80, rows: 24 });
    expect(h.mgr.bindingOf("s-1")).toMatchObject({ cols: 80, rows: 24 });
    await h.mgr.stopAll();
  });

  it("ignores a resize for a session with no terminal", async () => {
    const sdk = sdkAdapter();
    const h = await spawnPtySession([sdk.adapter], {});
    h.mgr.handle({ type: "pty.resize", sessionId: "s-1", cols: 120, rows: 36 }, h.ctxFor("a", "alice"));
    await flush();
    expect(h.errors("a")).toEqual([]);
    await h.mgr.stopAll();
  });
});

describe("the terminal channel (§7.4)", () => {
  it("answers pty.attach with a snapshot carrying the binding's size", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty", cols: 100, rows: 30 });
    latest().pty.emit(`${ESC}[2Jhello`);
    await flush();
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    const [snapshot] = ptyFrames(h.replies("viewer"));
    expect(snapshot?.type).toBe("pty.snapshot");
    expect(snapshot).toMatchObject({ cols: 100, rows: 30, seq: 0, truncated: false });
    expect(fromB64((snapshot as PtySnapshotMsg).dataB64)).toBe(`${ESC}[2Jhello`);
    await h.mgr.stopAll();
  });

  it("streams later output only to connections that attached", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    h.mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, h.ctxFor("chat-only"));
    latest().pty.emit("output");
    await flush();
    const toViewer = ptyFrames(h.replies("viewer"));
    expect(toViewer.map((f) => f.type)).toEqual(["pty.snapshot", "pty.output"]);
    expect(fromB64(toViewer[1]?.dataB64 as string)).toBe("output");
    // A chat view would otherwise receive escape sequences at the rate a TUI redraws.
    expect(ptyFrames(h.replies("chat-only"))).toEqual([]);
    // And terminal bytes never enter the normalized log (I4), in *any* encoding: plaintext, base64,
    // or the numeric-array form a serialized Uint8Array takes. A leak into an existing event kind is
    // just as much a leak as a new `pty_output` one.
    const log = h.events.filter((e) => e.type === "session.event").map((e) => JSON.stringify(e.event));
    for (const form of ["output", b64("output"), JSON.stringify([...Buffer.from("output")]).slice(1, -1)]) {
      expect(log.filter((entry) => entry.includes(form))).toEqual([]);
    }
    await h.mgr.stopAll();
  });

  it("stops streaming after pty.detach, and after the connection drops", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("a"));
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("b"));
    h.mgr.handle({ type: "pty.detach", sessionId: "s-1" }, h.ctxFor("a"));
    latest().pty.emit("one");
    h.mgr.onDisconnect("b");
    latest().pty.emit("two");
    await flush();
    expect(ptyFrames(h.replies("a")).filter((f) => f.type === "pty.output")).toEqual([]);
    const toB = ptyFrames(h.replies("b")).filter((f) => f.type === "pty.output");
    expect(toB.map((f) => fromB64(f.dataB64))).toEqual(["one"]);
    await h.mgr.stopAll();
  });

  it("ignores an empty write instead of spending a sequence number on it", async () => {
    // An empty write is not output. Emitting it would put a payload-free frame on every subscriber's
    // wire, consume a seq a client uses for gap detection, and cost a ring entry no byte cap reclaims.
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    latest().pty.emit("");
    latest().pty.emit("real");
    await flush();
    const frames = ptyFrames(h.replies("viewer"));
    expect(frames.map((f) => f.type)).toEqual(["pty.snapshot", "pty.output"]);
    expect(frames[1]?.seq).toBe(0);
    await h.mgr.stopAll();
  });

  it("numbers output frames so a client can see it missed one", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    latest().pty.emit("a");
    latest().pty.emit("b");
    await flush();
    const frames = ptyFrames(h.replies("viewer"));
    expect(frames.map((f) => f.seq)).toEqual([-1, 0, 1]);
    await h.mgr.stopAll();
  });

  it("refuses a terminal on a session that has none", async () => {
    const sdk = sdkAdapter();
    const h = await spawnPtySession([sdk.adapter], {});
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("x") }, h.ctxFor("viewer"));
    await flush();
    expect(h.errors("viewer").filter((e) => e.includes("has no terminal"))).toHaveLength(2);
    await h.mgr.stopAll();
  });

  it("replaces the terminal on a rebind rather than keeping a screen that is gone", async () => {
    const first = ptyAdapter({ id: "pty-a" });
    const h = await spawnPtySession([first.adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer"));
    first.latest().pty.emit("from the first process");
    await flush();
    h.mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { cols: 90 }, acceptTier: "T1", interrupt: false },
      h.ctxFor("conn"),
    );
    await flush();
    // The old PTY's listener is gone, so its bytes reach nobody...
    first.starts[0]?.pty.emit("stale bytes");
    await flush();
    expect(h.replies("viewer").some((e) => e.type === "pty.output" && fromB64(e.dataB64) === "stale bytes")).toBe(false);
    // ...and a re-attach snapshots the new terminal, which starts empty.
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("viewer2"));
    const [snapshot] = ptyFrames(h.replies("viewer2"));
    expect(snapshot).toMatchObject({ type: "pty.snapshot", cols: 90, seq: -1 });
    expect(fromB64((snapshot as PtySnapshotMsg).dataB64)).toBe("");
    await h.mgr.stopAll();
  });
});

describe("the encoding of pty.output is negotiated, never assumed", () => {
  /**
   * A reply channel that can carry raw bytes, as `TransportServer` builds one on the direct
   * WebSocket. `rawBinary` is the field that distinguishes it from the relay, whose `replyBinary`
   * re-encodes the payload as base64 inside the sealed envelope.
   */
  const byteCapableCtx = (connectionId: string, options: { rawBinary?: boolean } = {}): {
    connectionId: string;
    identity: { userId: string; name: string };
    reply: (e: DaemonEventMsg) => void;
    replyBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) => void;
    rawBinary?: boolean;
    text: DaemonEventMsg[];
    binary: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[];
  } => {
    const text: DaemonEventMsg[] = [];
    const binary: { header: BinaryFrameHeaderMsg; payload: Uint8Array }[] = [];
    return {
      connectionId,
      identity: { userId: "u", name: "U" },
      reply: (event) => { text.push(event); },
      replyBinary: (header, payload) => { binary.push({ header, payload: Uint8Array.from(payload) }); },
      ...(options.rawBinary === false ? {} : { rawBinary: true }),
      text,
      binary,
    };
  };

  it("sends bytes when the client asked and the channel carries them raw", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyCoalesceMs: 0 });
    const ctx = byteCapableCtx("viewer");
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1", binary: true }, ctx);
    latest().pty.emit("bytes on the wire");
    await flush();
    // Two frames, and the first is the screen: an attach answers with a snapshot before any delta,
    // and it now rides the same byte path (it is the largest frame in the channel).
    expect(ctx.binary.map((f) => f.header.type)).toEqual(["pty.snapshot", "pty.output"]);
    expect(ctx.binary[1]?.header).toEqual({
      type: "pty.output", requestId: "pty:s-1", sessionId: "s-1", seq: 0,
    });
    expect(Buffer.from(ctx.binary[1]?.payload as Uint8Array).toString("utf8")).toBe("bytes on the wire");
    // No base64 copy alongside either: paying for both would defeat the point.
    expect(ctx.text.filter((e) => e.type === "pty.output")).toEqual([]);
    expect(ctx.text.filter((e) => e.type === "pty.snapshot")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("stays on base64 for a client that did not ask, even on a channel that could", async () => {
    // Negotiated, not sniffed: every client shipped so far omits the flag and must keep working.
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyCoalesceMs: 0 });
    const ctx = byteCapableCtx("viewer");
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, ctx);
    latest().pty.emit("base64 please");
    await flush();
    expect(ctx.binary).toEqual([]);
    const output = ctx.text.filter((e): e is PtyOutputMsg => e.type === "pty.output");
    expect(output.map((e) => fromB64(e.dataB64))).toEqual(["base64 please"]);
    await h.mgr.stopAll();
  });

  it("stays on base64 when the channel's binary path is itself base64 (the relay)", async () => {
    // Over the relay a binary frame becomes a `BinaryEnvelope` text frame with a base64 payload, so
    // choosing bytes there buys a second wrapper around the same encoding and saves nothing.
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyCoalesceMs: 0 });
    const ctx = byteCapableCtx("relay-viewer", { rawBinary: false });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1", binary: true }, ctx);
    latest().pty.emit("through the relay");
    await flush();
    expect(ctx.binary).toEqual([]);
    expect(ctx.text.filter((e) => e.type === "pty.output")).toHaveLength(1);
    await h.mgr.stopAll();
  });

  it("sends the snapshot as bytes to a byte-capable client, geometry in the header", async () => {
    // One negotiation covers both: a connection that can receive a `pty.output` frame can receive a
    // `pty.snapshot` one, and asking twice would let a client subscribe to deltas it cannot anchor.
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyCoalesceMs: 0 });
    latest().pty.emit("a screen");
    await flush();
    const ctx = byteCapableCtx("viewer");
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1", binary: true }, ctx);
    expect(ctx.text.some((e) => e.type === "pty.snapshot")).toBe(false);
    expect(ctx.binary[0]?.header).toMatchObject({
      type: "pty.snapshot", requestId: "pty:s-1", sessionId: "s-1", cols: 80, rows: 24,
    });
    expect(Buffer.from(ctx.binary[0]?.payload as Uint8Array).toString("utf8")).toBe("a screen");
    await h.mgr.stopAll();
  });

  it("keeps the snapshot on the text path over the relay, where bytes buy nothing", async () => {
    // The negotiation is unchanged: a relay reply channel re-encodes base64 inside the sealed
    // envelope, so the snapshot stays exactly where it was for every relay-attached viewer.
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyCoalesceMs: 0 });
    latest().pty.emit("a screen");
    await flush();
    const ctx = byteCapableCtx("relay-viewer", { rawBinary: false });
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1", binary: true }, ctx);
    expect(ctx.binary).toEqual([]);
    const snapshot = ctx.text.find((e): e is PtySnapshotMsg => e.type === "pty.snapshot");
    expect(fromB64(snapshot?.dataB64 ?? "")).toBe("a screen");
    await h.mgr.stopAll();
  });
});

describe("pty.activity reaches a view that never asked for bytes (§7.2 R1)", () => {
  it("broadcasts the edges, so a chat-only connection sees them without subscribing", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyIdleDebounceMs: 5 });
    h.mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, h.ctxFor("chat-only"));
    latest().pty.emit("the agent is working");
    await flush();
    await flush();
    expect(h.events.filter((e) => e.type === "pty.activity")).toEqual([
      { type: "pty.activity", sessionId: "s-1", idle: false },
      { type: "pty.activity", sessionId: "s-1", idle: true },
    ]);
    // And the chat view still received no terminal bytes — which is the whole point.
    expect(ptyFrames(h.replies("chat-only"))).toEqual([]);
    await h.mgr.stopAll();
  });

  it("replays the current state to a connection that attaches mid-burst", async () => {
    // The signal is an edge, so a client that connects while the terminal is already working would
    // otherwise render "idle" until the next transition contradicted it.
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyIdleDebounceMs: 10_000 });
    latest().pty.emit("already working");
    await flush();
    h.mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, h.ctxFor("late"));
    expect(h.replies("late").filter((e) => e.type === "pty.activity")).toEqual([
      { type: "pty.activity", sessionId: "s-1", idle: false },
    ]);
    await h.mgr.stopAll();
  });

  it("says nothing on attach for a session that has no terminal", async () => {
    const sdk = sdkAdapter();
    const h = await spawnPtySession([sdk.adapter], {});
    h.mgr.handle({ type: "session.attach", sessionId: "s-1", fromSeq: 0 }, h.ctxFor("chat"));
    expect(h.replies("chat").filter((e) => e.type === "pty.activity")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("reports idle when the CLI exits, so nothing animates a dead session", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { ptyIdleDebounceMs: 10_000 });
    latest().pty.emit("working");
    await flush();
    latest().end();
    await flush();
    expect(h.events.filter((e) => e.type === "pty.activity").map((e) => e.idle)).toEqual([false, true]);
    await h.mgr.stopAll();
  });
});

describe("every byte write is lease-gated, server-side (§7.2 R3)", () => {
  it("lets the first writer take the lease and keeps writing", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("ls") }, h.ctxFor("a", "alice"));
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("\r") }, h.ctxFor("a", "alice"));
    await flush();
    expect(latest().pty.written()).toBe("ls\r");
    expect(h.errors("a")).toEqual([]);
    await h.mgr.stopAll();
  });

  it("rejects a hostile second writer's keystrokes, in the daemon", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("mine") }, h.ctxFor("a", "alice"));
    // A client that never acquired the turn, and would not be asking permission if it were hostile.
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("rm -rf /") }, h.ctxFor("b", "bob"));
    await flush();
    expect(latest().pty.written()).toBe("mine");
    expect(h.errors("b").join()).toMatch(/ALICE holds the turn/);
    await h.mgr.stopAll();
  });

  it("lets the lease pass to the other writer once it is released", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("a") }, h.ctxFor("a", "alice"));
    h.mgr.handle({ type: "turn.release", sessionId: "s-1" }, h.ctxFor("a", "alice"));
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("b") }, h.ctxFor("b", "bob"));
    await flush();
    expect(latest().pty.written()).toBe("ab");
    await h.mgr.stopAll();
  });

  it("refuses an observer's keystrokes, which is what makes the role enforceable here", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "obs", role: "observer" }, h.ctxFor("conn", "u"));
    await flush();
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("nope") }, h.ctxFor("o", "obs"));
    await flush();
    expect(latest().pty.written()).toBe("");
    expect(h.errors("o").join()).toMatch(/observer role is read-only/);
    await h.mgr.stopAll();
  });

  it("lets an observer watch the terminal — read-only is exactly watching", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "obs", role: "observer" }, h.ctxFor("conn", "u"));
    await flush();
    h.mgr.handle({ type: "pty.attach", sessionId: "s-1" }, h.ctxFor("o", "obs"));
    latest().pty.emit("visible");
    await flush();
    expect(ptyFrames(h.replies("o")).some((f) => f.type === "pty.output")).toBe(true);
    await h.mgr.stopAll();
  });

  /**
   * Regression, issue #148 C7: `session.input` role-checked one person and leased for another.
   *
   * The gate read `identityOf(ctx, command.userId)` while `claimTurn` read `identityOf(ctx)`, so a
   * local socket that never sent `client.hello` was authorised as the `userId` it asserted and then
   * took the keyboard as `anon-<conn>`. Everyone watching saw a turn typed by "anonymous" while the
   * message itself was stamped with the asserted name — one keystroke attributed to two people,
   * and a lease nobody could release because it belongs to an id no client knows it has.
   *
   * The mirror image of the take-over defect (S4), and the reason the fix is "one identity per
   * command" rather than a correction at either call site.
   */
  it("leases session.input to the same person it authorised", async () => {
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    const turns: { holder: { userId: string; name: string } | null }[] = [];
    h.mgr.onEvent((e) => { if (e.type === "turn") turns.push(e); });

    // No `identity`: a local socket that never sent `client.hello`, asserting who it is.
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "alice", text: "hello", clientMsgId: "m-1" },
      { connectionId: "c-nohello", reply: () => {} },
    );
    await flush();
    expect(turns.at(-1)?.holder?.userId).toBe("alice");
    await h.mgr.stopAll();
  });

  it("gates session.input through the same lease in pty mode", async () => {
    const { adapter, starts } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("typing") }, h.ctxFor("a", "alice"));
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "bob", text: "a turn from a GUI", clientMsgId: "m-1" },
      h.ctxFor("b", "bob"),
    );
    await flush();
    // `send()` in pty mode is a byte write; a second writer must go through the same arbiter.
    expect(starts[0]?.sends).toEqual([]);
    expect(h.errors("b").join()).toMatch(/holds the turn/);
    /**
     * ...and the refusal **names the message it refused**.
     *
     * Without this the reader was told "Alice holds the turn" and their own words were gone:
     * assistant-ui clears the composer on send, the client's `failure` callback only fires when the
     * *transport* could not carry the command, and a daemon-side refusal arrives as an ordinary
     * error event that nothing could tie back to a particular send. `SessionEvent.requestId` already
     * exists to correlate an out-of-band event with the command that caused it.
     */
    const refusal = h.replies("b")
      .find((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "error");
    expect(refusal?.requestId).toBe("m-1");
    await h.mgr.stopAll();
  });

  /**
   * **A terminal answering the program is not a person typing.**
   *
   * Measured against a real `claude` 2.1.218 through the shipping client: opening a terminal view
   * sends two `ESC [ I` focus reports and no other unsolicited `pty.input`. Both used to take the
   * turn lease, so opening a terminal *to read* locked every other participant out for 70 seconds
   * and the status bar claimed "You hold the keyboard" about an act nobody performed.
   */
  it("does not hand the keyboard to a reader whose terminal merely answered the program", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64(`${ESC}[I`) }, h.ctxFor("a", "alice"));
    await flush();
    // Delivered - the program asked for it, and a viewer that swallowed the answer would be a
    // broken terminal rather than a careful one.
    expect(latest().pty.written()).toBe(`${ESC}[I`);
    // ...and nobody was announced as holding anything.
    expect(h.events.filter((e) => e.type === "turn")).toEqual([]);
    // ...so the next person to actually type is not refused.
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64("x") }, h.ctxFor("b", "bob"));
    await flush();
    expect(h.errors("b")).toEqual([]);
    expect(latest().pty.written()).toBe(`${ESC}[Ix`);
    await h.mgr.stopAll();
  });

  it("still gates a keystroke that arrives in the same chunk as a report", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    // The forgery the whole-chunk rule closes: a genuine report with a Return appended to it.
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64(`${ESC}[I\r`) }, h.ctxFor("a", "alice"));
    await flush();
    expect(h.events.filter((e) => e.type === "turn")).toHaveLength(1);
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64(`${ESC}[I\r`) }, h.ctxFor("b", "bob"));
    await flush();
    expect(h.errors("b").join()).toMatch(/holds the turn/);
    expect(latest().pty.written()).toBe(`${ESC}[I\r`);
    await h.mgr.stopAll();
  });

  it("keeps an observer read-only, reports included - that rule is about who may write", async () => {
    const { adapter, latest } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle({ type: "role.grant", sessionId: "s-1", userId: "obs", role: "observer" }, h.ctxFor("conn", "u"));
    await flush();
    h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64(`${ESC}[I`) }, h.ctxFor("o", "obs"));
    await flush();
    expect(latest().pty.written()).toBe("");
    expect(h.errors("o").join()).toMatch(/observer role is read-only/);
    await h.mgr.stopAll();
  });

  it("announces the holder once, not once per keystroke", async () => {
    const { adapter } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    for (const key of ["h", "e", "l", "l", "o"]) {
      h.mgr.handle({ type: "pty.input", sessionId: "s-1", dataB64: b64(key) }, h.ctxFor("a", "alice"));
    }
    await flush();
    // A `turn` broadcast per keystroke would put the roster on the wire at typing speed.
    expect(h.events.filter((e) => e.type === "turn")).toHaveLength(1);
    await h.mgr.stopAll();
  });
});

describe("no optimistic rendering in pty mode (§7.2 R2)", () => {
  it("logs exactly one user turn for a GUI send — the one the tail will write", async () => {
    const { adapter, starts } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u", text: "hello agent", clientMsgId: "m-1" },
      h.ctxFor("conn", "u"),
    );
    await flush();
    // Typed into the CLI...
    expect(starts[0]?.sends).toEqual(["hello agent"]);
    // ...and *not* echoed into the log: the transcript tail is its sole writer (I4), and clientMsgId
    // cannot reconcile the two because the transcript does not carry it.
    const userTurns = h.events.filter((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(userTurns).toEqual([]);
    await h.mgr.stopAll();
  });

  /**
   * R2 forbids *emitting* a turn on send. It does not forbid remembering who sent one.
   *
   * The vendor transcript records no identity, so the `user_message` the tail produces carries text
   * and nothing else - and every reader, the sender included, saw their own turn rendered as
   * somebody else's. The sender is parked on send and stamped onto the tail's own event as it goes
   * past: still one turn, still written by the tail (I4), now with a name on it.
   */
  it("stamps the sender onto the turn the tail reports back", async () => {
    const { adapter, starts } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "alice", text: "hello agent", clientMsgId: "m-1" },
      h.ctxFor("conn", "alice"),
    );
    await flush();
    // Nothing yet - the log still has exactly one writer.
    expect(h.events.filter((e) => e.type === "session.event" && e.event.kind === "user_message")).toEqual([]);
    starts[0]!.tail({ kind: "user_message", data: { text: "hello agent" } });
    await flush();
    const turns = h.events.filter((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(turns).toHaveLength(1);
    expect((turns[0] as SessionEventMsg).event.data)
      .toEqual({ text: "hello agent", userId: "alice", name: "ALICE" });
    await h.mgr.stopAll();
  });

  it("attributes each sender's own turn, and only theirs", async () => {
    const { adapter, starts } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" });
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "alice", text: "from alice", clientMsgId: "m-1" },
      h.ctxFor("a", "alice"),
    );
    await flush();
    h.mgr.handle({ type: "turn.release", sessionId: "s-1" }, h.ctxFor("a", "alice"));
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "bob", text: "from bob", clientMsgId: "m-2" },
      h.ctxFor("b", "bob"),
    );
    await flush();
    // Reported by the tail in the other order, which is what makes this a match rather than a queue.
    starts[0]!.tail({ kind: "user_message", data: { text: "from bob" } });
    starts[0]!.tail({ kind: "user_message", data: { text: "from alice" } });
    // ...and a turn typed in the TUI itself, which nobody can attribute and which must not be given
    // a name that happens to be waiting.
    starts[0]!.tail({ kind: "user_message", data: { text: "typed at the terminal" } });
    await flush();
    const turns = h.events
      .filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "user_message")
      .map((e) => e.event.data);
    expect(turns).toEqual([
      { text: "from bob", userId: "bob", name: "BOB" },
      { text: "from alice", userId: "alice", name: "ALICE" },
      { text: "typed at the terminal" },
    ]);
    await h.mgr.stopAll();
  });

  it("forgets a sender whose turn never came back, rather than spending it later", async () => {
    // The mis-attribution an unbounded park would allow: a message the CLI swallowed (a trust dialog
    // took the keystrokes, the send failed after the text was typed) leaves a name against a string,
    // and somebody typing the same words at the terminal an hour later would be handed that name.
    let clock = Date.parse("2026-08-11T00:00:00.000Z");
    const { adapter, starts } = ptyAdapter();
    const h = await spawnPtySession([adapter], { mode: "pty" }, { now: () => new Date(clock).toISOString() });
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "alice", text: "the same words", clientMsgId: "m-1" },
      h.ctxFor("a", "alice"),
    );
    await flush();
    clock += 10 * 60_000;
    starts[0]!.tail({ kind: "user_message", data: { text: "the same words" } });
    await flush();
    const turns = h.events
      .filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "user_message")
      .map((e) => e.event.data);
    expect(turns).toEqual([{ text: "the same words" }]);
    await h.mgr.stopAll();
  });

  it("still attributes a turn in sdk mode, where nothing echoes it back", async () => {
    const sdk = sdkAdapter();
    const h = await spawnPtySession([sdk.adapter], {});
    h.mgr.handle(
      { type: "session.input", sessionId: "s-1", userId: "u", text: "hello agent", clientMsgId: "m-1" },
      h.ctxFor("conn", "u"),
    );
    await flush();
    const userTurns = h.events.filter((e) => e.type === "session.event" && e.event.kind === "user_message");
    expect(userTurns).toHaveLength(1);
    await h.mgr.stopAll();
  });
});

/**
 * `live_session`, read back (§2.2, §3.4's lifetime rule).
 *
 * P2 wrote this table and nothing read it, which made every row an unverified claim. A row can only
 * survive a daemon that *died* — `retirePty` and `stopAll` clear the rest — so at startup each one is
 * either a PTY whose process went with its daemon, or one that is somehow still running and which no
 * new daemon can drive.
 */
describe("reading live_session back (§2.2)", () => {
  /** A row timestamp after the injected boot time below, so the pid decides on its own. */
  const NOW = "2026-08-11T00:00:00.000Z";
  const BOOTED_AT = Date.parse("2026-08-10T00:00:00.000Z");

  function seeded(rows: LiveSessionRecord[]): ConversationStore & { live: Map<string, LiveSessionRecord> } {
    const store = liveSessionStore();
    for (const row of rows) store.live.set(row.nativeSessionId, row);
    return store;
  }

  function managerWith(
    store: ConversationStore,
    alive: (pid: number) => boolean,
    adapters: AgentAdapter[] = [],
  ): { mgr: SessionManager; events: DaemonEventMsg[] } {
    const registry = new AdapterRegistry();
    for (const adapter of adapters) registry.register(adapter);
    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({
      registry, newId: () => "s-1", newConversationId: () => "c-1", now: () => "T",
      conversations: store, isProcessAlive: alive, bootedAt: () => BOOTED_AT,
    });
    mgr.onEvent((event) => events.push(event));
    return { mgr, events };
  }

  const ctx = { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: () => {} };
  const errorsIn = (events: DaemonEventMsg[]): string =>
    events
      .filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "error")
      .map((e) => JSON.stringify(e.event.data)).join();

  it("reaps the rows whose process is gone, and keeps the ones still running", async () => {
    const store = seeded([
      { nativeSessionId: "dead-1", pid: 111, cwd: "/a", startedAt: "T0" },
      { nativeSessionId: "alive-1", pid: 222, cwd: "/b", startedAt: "T0" },
    ]);
    const { mgr } = managerWith(store, (pid) => pid === 222);
    const foreign = await mgr.reconcileLiveSessions();
    expect(foreign).toEqual([{ nativeSessionId: "alive-1", pid: 222, cwd: "/b", startedAt: "T0" }]);
    // The reaped row is gone from the table, not merely from memory: left there it accumulates and
    // every later reader believes it.
    expect([...store.live.keys()]).toEqual(["alive-1"]);
    await mgr.stopAll();
  });

  it("refuses to resume a transcript a surviving terminal is still writing (I1 across a restart)", async () => {
    const store = seeded([{ nativeSessionId: "native-1", pid: 222, cwd: "/b", startedAt: "T0" }]);
    const { adapter, starts } = ptyAdapter();
    const { mgr, events } = managerWith(store, () => true, [adapter]);
    await mgr.reconcileLiveSessions();
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty", resume: "native-1" } },
      ctx,
    );
    await flush();
    // `conversationOf` cannot catch this: the conversation belongs to a daemon that no longer exists.
    expect(starts).toHaveLength(0);
    expect(errorsIn(events)).toMatch(/still being run by pid 222/);
    await mgr.stopAll();
  });

  it("lets the resume through once that process is gone, without waiting for another restart", async () => {
    const store = seeded([{ nativeSessionId: "native-1", pid: 222, cwd: "/b", startedAt: NOW }]);
    const cleared: string[] = [];
    store.clearLiveSession = async (id) => { cleared.push(id); store.live.delete(id); };
    const { adapter, starts } = ptyAdapter();
    let running = true;
    const { mgr, events } = managerWith(store, () => running, [adapter]);
    await mgr.reconcileLiveSessions();
    running = false;
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty", resume: "native-1" } },
      ctx,
    );
    await flush();
    expect(errorsIn(events)).not.toMatch(/still being run/);
    expect(starts).toHaveLength(1);
    // The stale row was *cleared*, not merely overwritten by the new PTY's own record: asserting the
    // key still exists proves nothing, because `recordLivePty` rewrites that same key a moment later.
    expect(cleared).toContain("native-1");
    await mgr.stopAll();
  });

  it("treats a row from before this machine booted as dead, whoever holds the pid now", async () => {
    // The pid-reuse case §3.3 warns about, bounded. Without this a long-lived unrelated process that
    // inherited the number keeps the row alive across every future restart, and the user is told to
    // end a process that has nothing to do with them — with no way out.
    const store = seeded([
      { nativeSessionId: "before-boot", pid: 222, cwd: "/b", startedAt: "2020-01-01T00:00:00.000Z" },
      { nativeSessionId: "after-boot", pid: 222, cwd: "/b", startedAt: NOW },
      // An unparseable timestamp is not evidence of anything, so the pid alone decides.
      { nativeSessionId: "unparseable", pid: 222, cwd: "/b", startedAt: "T0" },
    ]);
    const { mgr } = managerWith(store, () => true);
    const foreign = await mgr.reconcileLiveSessions();
    expect(foreign.map((row) => row.nativeSessionId).sort()).toEqual(["after-boot", "unparseable"]);
    expect([...store.live.keys()].sort()).toEqual(["after-boot", "unparseable"]);
    await mgr.stopAll();
  });

  it("retries a busy database rather than leaving the guard empty for the daemon's whole life", async () => {
    // The realistic failure is SQLITE_BUSY from another process touching cadre.db. Giving up on the
    // first one disables the guard silently — the failure mode with no symptom until two CLIs are
    // writing one transcript.
    const store = seeded([{ nativeSessionId: "native-1", pid: 222, cwd: "/b", startedAt: NOW }]);
    const rows = [...store.live.values()];
    let calls = 0;
    store.liveSessions = async () => {
      calls += 1;
      if (calls < 3) throw new Error("SQLITE_BUSY: database is locked");
      return rows;
    };
    const { mgr } = managerWith(store, () => true);
    expect((await mgr.reconcileLiveSessions()).map((r) => r.nativeSessionId)).toEqual(["native-1"]);
    expect(calls).toBe(3);
    await mgr.stopAll();
  });

  it("never refuses a fresh wrapper launch, which pins no native id of its own", async () => {
    const store = seeded([{ nativeSessionId: "native-1", pid: 222, cwd: "/b", startedAt: "T0" }]);
    const { adapter, starts } = ptyAdapter();
    const { mgr, events } = managerWith(store, () => true, [adapter]);
    await mgr.reconcileLiveSessions();
    // `cadre run` names no session: the daemon mints the id, so a collision is impossible and the
    // guard must not fire on the common case.
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty" } },
      ctx,
    );
    await flush();
    expect(errorsIn(events)).toBe("");
    expect(starts).toHaveLength(1);
    await mgr.stopAll();
  });

  it("is a no-op for a store that cannot answer, rather than a boot failure", async () => {
    const bare: ConversationStore = {
      async createConversation() {}, async getConversation() { return null; },
      async recordArtifact() {}, async artifactsFor() { return []; },
      async conversationForNativeId() { return null; },
      async openBinding() {}, async closeBinding() {}, async liveBinding() { return null; },
      async bindingHistory() { return []; }, async close() {},
    };
    const { mgr } = managerWith(bare, () => true);
    expect(await mgr.reconcileLiveSessions()).toEqual([]);
    await mgr.stopAll();

    const broken = liveSessionStore();
    broken.liveSessions = async () => { throw new Error("database is locked"); };
    const second = managerWith(broken, () => true);
    expect(await second.mgr.reconcileLiveSessions()).toEqual([]);
    await second.mgr.stopAll();
  });
});

/**
 * The reserved vendor-flag namespace, enforced by the **daemon** rather than by one client (§3.1).
 *
 * `cadre run` already refused these in its own `--` passthrough, which binds `cadre run` and nothing
 * else: `args.cliArgs` reaches the vendor command line from any caller — the desktop app, a script, a
 * relay peer — and the pty adapter appends it *after* the identity the daemon minted, so the last
 * `--resume` on the line wins. Every test here spawns through `SessionManager.handle`, which is the
 * surface those other callers use; a CLI-only test passing is exactly the hole being closed.
 */
describe("the daemon owns the identity-flag namespace, not one client (§3.1)", () => {
  const ctx = { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: () => {} };

  function managerFor(adapters: AgentAdapter[]): { mgr: SessionManager; events: DaemonEventMsg[] } {
    const registry = new AdapterRegistry();
    for (const adapter of adapters) registry.register(adapter);
    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({
      registry, newId: () => "s-1", newConversationId: () => "c-1", now: () => "T",
    });
    mgr.onEvent((event) => events.push(event));
    return { mgr, events };
  }

  const errorsIn = (events: DaemonEventMsg[]): string =>
    events
      .filter((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "error")
      .map((e) => JSON.stringify(e.event.data)).join();

  it("refuses every reserved claude flag in cliArgs, whichever spelling a caller uses", async () => {
    // `--from-pr` is here because a *measured* probe found it: under a PTY, `claude --session-id
    // <uuid> --from-pr 999999` ignored the pinned id and opened the interactive Resume picker. The
    // hand-written CLI list never had it, which is what a client-side allowlist costs.
    for (const cliArgs of [
      ["--session-id", "x"], ["--resume", "x"], ["-r", "x"], ["--continue"], ["-c"],
      ["--fork-session"], ["--from-pr", "42"], ["--resume=x"], ["--verbose", "--resume", "x"],
      // The two forms whole-token matching missed, both measured against the real CLI: a short
      // option with its value attached, and one inside a cluster.
      ["-r11111111-2222-4333-8444-555555555555"], ["-pc"],
    ]) {
      const { adapter, starts } = ptyAdapter();
      const { mgr, events } = managerFor([adapter]);
      mgr.handle(
        { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty", cliArgs } },
        ctx,
      );
      await flush();
      expect(starts, cliArgs.join(" ")).toHaveLength(0);
      expect(errorsIn(events), cliArgs.join(" ")).toMatch(/is reserved by the daemon/);
      await mgr.stopAll();
    }
  });

  it("refuses before the adapter is even resolved, because the request is wrong either way", async () => {
    // No pty adapter registered at all: the answer must still be about the flag, not about the mode.
    const { mgr, events } = managerFor([sdkAdapter().adapter]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty", cliArgs: ["--resume", "x"] } },
      ctx,
    );
    await flush();
    expect(errorsIn(events)).toMatch(/--resume is reserved by the daemon/);
    expect(errorsIn(events)).not.toMatch(/no adapter/);
    await mgr.stopAll();
  });

  it("lets everything else through untouched — the escape hatch is still an escape hatch", async () => {
    const { adapter, latest } = ptyAdapter();
    const { mgr, events } = managerFor([adapter]);
    const cliArgs = ["--verbose", "--add-dir", "/x", "--dangerously-skip-permissions"];
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty", cliArgs } },
      ctx,
    );
    await flush();
    expect(errorsIn(events)).toBe("");
    expect(latest().opts.args?.cliArgs).toEqual(cliArgs);
    await mgr.stopAll();
  });

  it("is per vendor: `-c` is --continue for claude and --config for codex", async () => {
    // The reason the table is not one flat set. Refusing `codex -c model=o3` as an identity smuggle
    // would break an ordinary config override to guard a flag codex does not have.
    const codex: AgentAdapter = {
      id: "codex-app-server", vendor: "codex", capabilities: { interactiveApprovals: true },
      async start() {
        const queue = new AsyncEventQueue<NormalizedEvent>();
        return {
          events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); },
        };
      },
    };
    const { mgr, events } = managerFor([codex]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "codex", cwd: "/work", args: { cliArgs: ["-c", "model=o3"] } },
      ctx,
    );
    await flush();
    expect(errorsIn(events)).toBe("");
    await mgr.stopAll();
  });

  it("refuses a T1 rebind whose stored args carry one, before it stops the running agent", async () => {
    // `session.rebind` sends no args: a T1 relaunches `live.args` with the daemon's own `resume`
    // added, so a smuggled `--resume` would land *after* it on the same command line. The check is
    // at the rebind too because the rule is about launching a process, not about one command.
    const sdk = sdkAdapter();
    const pty = ptyAdapter();
    const { mgr, events } = managerFor([sdk.adapter, pty.adapter]);
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: {} }, ctx);
    await flush();
    // Planted directly: a spawn can no longer carry one, which is the point — this is a conversation
    // whose args predate the reservation, or that reached `conversationOf` another way.
    plantCliArgs(mgr, "s-1", ["--resume", "someone-else"]);
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false },
      { ...ctx, reply: (e: DaemonEventMsg) => { replies.push(e); } },
    );
    await flush();
    expect(errorsIn(replies)).toMatch(/--resume is reserved by the daemon/);
    // The running agent survived: a refusal must cost the conversation nothing.
    expect(pty.starts).toHaveLength(0);
    expect(mgr.bindingOf("s-1")?.mode).toBe("sdk");
    expect(errorsIn(events)).toBe("");
    await mgr.stopAll();
  });

  it("does not charge a T0 for it: changing a model builds no command line", async () => {
    const sdk = sdkAdapter();
    const { mgr } = managerFor([sdk.adapter]);
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { model: "a" } }, ctx);
    await flush();
    plantCliArgs(mgr, "s-1", ["--resume", "someone-else"]);
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { model: "b" }, acceptTier: "T0", interrupt: false },
      { ...ctx, reply: (e: DaemonEventMsg) => { replies.push(e); } },
    );
    await flush();
    expect(errorsIn(replies)).toBe("");
    expect(mgr.bindingOf("s-1")?.model).toBe("b");
    await mgr.stopAll();
  });

  /**
   * The *other* escape hatch. `cliArgs` is raw argv; `args` itself is a passthrough record that the
   * Claude adapter spreads straight into the SDK's option intake — so `persistSession: false` reaches
   * the vendor exactly as a flag would, and switches off the file durability layers 2 and 3 are built
   * on. Unlike the `--no-session-persistence` spelling, which the CLI refuses outright, this one is
   * silent: the session runs and the loss surfaces only when somebody tries to resume it.
   */
  it("refuses args.persistSession: false, which the flag scanner structurally cannot see", async () => {
    const sdk = sdkAdapter();
    const { mgr, events } = managerFor([sdk.adapter]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { persistSession: false } },
      ctx,
    );
    await flush();
    expect(sdk.starts).toHaveLength(0);
    expect(errorsIn(events)).toMatch(/args\.persistSession is reserved by the daemon/);
    await mgr.stopAll();
  });

  it("lets persistSession: true through, because that is the SDK's own default", async () => {
    const sdk = sdkAdapter();
    const { mgr, events } = managerFor([sdk.adapter]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { persistSession: true } },
      ctx,
    );
    await flush();
    expect(errorsIn(events)).toBe("");
    expect(sdk.starts).toHaveLength(1);
    await mgr.stopAll();
  });

  it("refuses a T1 rebind whose stored args carry it, before it stops the running agent", async () => {
    // A rebind is the operation that most needs the transcript to exist: `restoreTranscript` puts the
    // vault's copy back and the vendor is then asked to resume from it.
    const sdk = sdkAdapter();
    const pty = ptyAdapter();
    const { mgr, events } = managerFor([sdk.adapter, pty.adapter]);
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: {} }, ctx);
    await flush();
    plantArg(mgr, "s-1", "persistSession", false);
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "pty" }, acceptTier: "T1", interrupt: false },
      { ...ctx, reply: (e: DaemonEventMsg) => { replies.push(e); } },
    );
    await flush();
    expect(errorsIn(replies)).toMatch(/args\.persistSession is reserved by the daemon/);
    expect(pty.starts).toHaveLength(0);
    expect(mgr.bindingOf("s-1")?.mode).toBe("sdk");
    expect(errorsIn(events)).toBe("");
    await mgr.stopAll();
  });
});

/** Reach into a live conversation's stored adapter args, which no command can write any more. */
function plantCliArgs(mgr: SessionManager, sessionId: string, cliArgs: string[]): void {
  plantArg(mgr, sessionId, "cliArgs", cliArgs);
}

function plantArg(mgr: SessionManager, sessionId: string, key: string, value: unknown): void {
  const live = (mgr as unknown as { conversationOf: Map<string, { args: Record<string, unknown> }> })
    .conversationOf.get(sessionId);
  if (live === undefined) throw new Error(`no live conversation for ${sessionId}`);
  live.args[key] = value;
}

/**
 * `session.spawn` correlation (`requestId`), the thing that makes an answer attributable.
 *
 * A refusal raised before the session exists is stamped with an id `cadred` mints for the refusal
 * and never registers, so the session id names nothing any caller has heard of — and every daemon
 * event is broadcast, so two callers spawning at the same instant cannot tell their answers apart.
 */
describe("a spawn's answer names the spawn it answers", () => {
  const ctx = { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: () => {} };

  function managerFor(adapters: AgentAdapter[], ids: string[]): { mgr: SessionManager; events: DaemonEventMsg[] } {
    const registry = new AdapterRegistry();
    for (const adapter of adapters) registry.register(adapter);
    const events: DaemonEventMsg[] = [];
    let next = 0;
    const mgr = new SessionManager({
      registry, newId: () => ids[next++] ?? `s-${next}`, newConversationId: () => "c-1", now: () => "T",
    });
    mgr.onEvent((event) => events.push(event));
    return { mgr, events };
  }

  const refusalIn = (events: DaemonEventMsg[]): SessionEventMsg | undefined =>
    events.find((e): e is SessionEventMsg => e.type === "session.event" && e.event.kind === "error");

  it("echoes the requestId on a refusal raised before any session exists", async () => {
    // The unattributable case: no adapter, so nothing was ever registered under this id.
    const { mgr, events } = managerFor([], ["s-1"]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: {}, requestId: "req-A" },
      ctx,
    );
    await flush();
    expect(refusalIn(events)?.requestId).toBe("req-A");
    await mgr.stopAll();
  });

  it("keeps two concurrent spawns' answers apart, which cwd and vendor cannot", async () => {
    // Same vendor, same cwd, same instant: the pair the old heuristic could not separate. One is
    // refused (a reserved flag), one succeeds; each answer names its own request.
    const { adapter } = ptyAdapter();
    const { mgr, events } = managerFor([adapter], ["s-good", "s-bad"]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty" }, requestId: "req-good" },
      ctx,
    );
    mgr.handle(
      {
        type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work",
        args: { mode: "pty", cliArgs: ["--resume", "x"] }, requestId: "req-bad",
      },
      ctx,
    );
    await flush();
    expect(refusalIn(events)?.requestId).toBe("req-bad");
    const created = events.find((e) => e.type === "session.lifecycle" && e.change === "created");
    expect(created).toMatchObject({ sessionId: "s-good", requestId: "req-good" });
    await mgr.stopAll();
  });

  it("retires the request with its first answer, so nothing later claims to answer it", async () => {
    // A session that started has already been answered by its `created`. A refusal on it a minute
    // later is not the spawn's answer, and stamping it as one would revive a banner the user
    // dismissed — attributing a live-session error to a dialog long since closed.
    const { adapter } = ptyAdapter();
    const { mgr, events } = managerFor([adapter], ["s-1"]);
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty" }, requestId: "req-A" },
      ctx,
    );
    await flush();
    expect(events.find((e) => e.type === "session.lifecycle")).toMatchObject({ requestId: "req-A" });
    // Any later refusal will do; this one asks for a mode no adapter here implements. It used to
    // ask for `mirror`, which is no longer a mode at all and so is now rejected by the schema
    // before the daemon can refuse it - and a refusal the daemon never issues cannot test that the
    // daemon stops attributing refusals to a spawn already answered.
    const replies: DaemonEventMsg[] = [];
    mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { mode: "acp" }, acceptTier: "T1", interrupt: false },
      { ...ctx, reply: (e: DaemonEventMsg) => { replies.push(e); } },
    );
    await flush();
    expect(refusalIn(replies)?.event.data).toMatchObject({ message: expect.stringContaining("acp") });
    expect(refusalIn(replies)?.requestId).toBeUndefined();
    await mgr.stopAll();
  });

  it("carries nothing when the caller sent no requestId, so an older client is unaffected", async () => {
    const { adapter } = ptyAdapter();
    const { mgr, events } = managerFor([adapter], ["s-1"]);
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/work", args: { mode: "pty" } }, ctx);
    await flush();
    expect(events.find((e) => e.type === "session.lifecycle")).not.toHaveProperty("requestId");
    await mgr.stopAll();
  });
});
