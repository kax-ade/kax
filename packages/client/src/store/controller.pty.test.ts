/**
 * The terminal channel, on the client side of design §7.2.
 *
 * Two subscriptions carry one conversation: `session.attach` carries the normalized log and
 * `pty.attach` carries bytes, and the daemon sends bytes only to connections that asked - so a
 * chat-only view is never made to carry a TUI's redraws. Keeping those two apart, and keeping the
 * bytes out of the store, is what this file guards.
 */
import { describe, expect, it } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";

type TestEngine = Engine & {
  sent: ClientCommandMsg[];
  fire(event: DaemonEventMsg): void;
  /** Set false to make `send` report that nothing reached the wire, as a closed socket does. */
  deliverable: boolean;
};

function fakeEngine(): TestEngine {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  const engine = {
    sent,
    deliverable: true,
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send: (command: ClientCommandMsg) => {
      if (!engine.deliverable) return false;
      sent.push(command);
      return true;
    },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (handler: (event: DaemonEventMsg) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    status: () => "connected" as const,
    transportInfo: () => undefined,
    fire: (event: DaemonEventMsg) => { for (const handler of [...handlers]) handler(event); },
  };
  return engine;
}

async function connected() {
  const store = createSessionStore();
  const engine = fakeEngine();
  const controller = createController(store, engine, { reconnect: { enabled: false } });
  await controller.connect();
  return { store, engine, controller };
}

const snapshot: DaemonEventMsg = {
  type: "pty.snapshot", sessionId: "s-1", cols: 80, rows: 24, seq: -1, dataB64: "", truncated: false,
};
const chunk = (sessionId: string, seq: number): DaemonEventMsg => ({
  type: "pty.output", sessionId, seq, dataB64: "aGk=",
});

describe("controller pty channel", () => {
  it("subscribes, and delivers only this session's terminal frames", async () => {
    const { engine, controller } = await connected();
    const frames: string[] = [];

    controller.ptyAttach("s-1", (frame) => frames.push(`${frame.type}:${frame.sessionId}`));

    expect(engine.sent).toContainEqual({ type: "pty.attach", sessionId: "s-1" });
    engine.fire(snapshot);
    engine.fire(chunk("s-1", 0));
    // Another session's terminal, and a non-terminal event: neither is this listener's business.
    engine.fire(chunk("s-2", 0));
    engine.fire({ type: "session.event", sessionId: "s-1", seq: 1, ts: "t", event: { kind: "assistant_text", data: {} } });

    expect(frames).toEqual(["pty.snapshot:s-1", "pty.output:s-1"]);
  });

  /**
   * Invariant I4: PTY bytes are a display channel and never enter the normalized log. The cost this
   * also buys is a render budget - a zustand write per output chunk would put a React render on every
   * redraw of the agent's screen.
   *
   * **A snapshot is the one exception, and it is a size rather than bytes.** `pty.snapshot` carries the
   * binding's `cols`/`rows`, which `SessionSummary` does not, and the size picker has to be able to
   * name the size already in effect. One write per *attach* is not one per redraw, the payload is two
   * integers rather than a screen, and it is value-equal so a re-attach at the same size publishes
   * nothing. The `pty.output` half - the unbounded one - still writes nothing at all, which is what
   * this asserts separately.
   */
  it("keeps the bytes out of the store, and writes nothing at all for a delta (I4)", async () => {
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });

    engine.fire(snapshot);
    const afterSnapshot = notifications;
    engine.fire(chunk("s-1", 0));
    engine.fire(chunk("s-1", 1));

    expect(store.getState().transcripts.get("s-1")).toBeUndefined();
    // One write for the snapshot's size, and none for the deltas. The count is the assertion that
    // can fail: any store write carrying bytes - under any key, existing or added later - shows up
    // here as an extra notification. (A previous version scanned `ptySize` for the payload, which
    // could not fail: it holds two integers.)
    expect(afterSnapshot).toBe(1);
    expect(notifications).toBe(afterSnapshot);
    expect(store.getState().ptySize.get("s-1")).toEqual({ cols: 80, rows: 24 });
  });

  it("does not republish the size a re-attach reports again", async () => {
    // Every re-attach answers with a snapshot, and the ordinary case is the same size - a fresh object
    // per snapshot would re-render every reader of the size for no change.
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    engine.fire(snapshot);
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });

    engine.fire(snapshot);

    expect(notifications).toBe(0);
    expect(store.getState().ptySize.get("s-1")).toEqual({ cols: 80, rows: 24 });
  });

  it("follows a size-changing rebind, which is the size the picker must show", async () => {
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    engine.fire(snapshot);

    engine.fire({ ...snapshot, cols: 120, rows: 36, seq: 4 });

    expect(store.getState().ptySize.get("s-1")).toEqual({ cols: 120, rows: 36 });
  });

  it("stops delivering, and detaches, when the last pane releases", async () => {
    const { engine, controller } = await connected();
    const frames: string[] = [];
    const release = controller.ptyAttach("s-1", (frame) => frames.push(frame.type));

    release();
    engine.fire(chunk("s-1", 0));

    expect(engine.sent).toContainEqual({ type: "pty.detach", sessionId: "s-1" });
    expect(frames).toEqual([]);
  });

  it("does not detach while a second terminal pane is still reading", async () => {
    // `pty.detach` is per *connection*, so sending it for one pane stops the bytes reaching the other.
    // Two panes on one session are legitimate; `workbench/panes.tsx` says so for the same reason.
    const { engine, controller } = await connected();
    const frames: string[] = [];
    const first = controller.ptyAttach("s-1", () => {});
    controller.ptyAttach("s-1", (frame) => frames.push(frame.type));

    first();

    expect(engine.sent.some((command) => command.type === "pty.detach")).toBe(false);
    engine.fire(chunk("s-1", 0));
    expect(frames).toEqual(["pty.output"]);
  });

  it("survives a release being called twice", async () => {
    // React calls an effect's cleanup twice under StrictMode. A second decrement would take the count
    // below the panes still open, and detach a session somebody is watching.
    const { engine, controller } = await connected();
    const release = controller.ptyAttach("s-1", () => {});
    const frames: string[] = [];
    controller.ptyAttach("s-1", (frame) => frames.push(frame.type));

    release();
    release();

    expect(engine.sent.some((command) => command.type === "pty.detach")).toBe(false);
    engine.fire(chunk("s-1", 0));
    expect(frames).toEqual(["pty.output"]);
  });

  it("resyncs by re-attaching, which is all a gap can do about itself", async () => {
    const { engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    engine.sent.length = 0;

    controller.ptyResync("s-1");

    expect(engine.sent).toEqual([{ type: "pty.attach", sessionId: "s-1" }]);
  });

  it("sends keystrokes as the protocol wants them", async () => {
    const { engine, controller } = await connected();

    controller.sendPtyInput("s-1", "AQI=");

    expect(engine.sent).toContainEqual({ type: "pty.input", sessionId: "s-1", dataB64: "AQI=" });
  });

  it("asks for pty mode at the tier that admits it restarts the agent, and names no size", async () => {
    /**
     * `acceptTier` is enforcement, not a label: the daemon computes the real tier and refuses
     * anything above what the caller consented to, so `T0` here would have every request declined.
     * It is unchanged by the retirement of the confirmation dialog - asking for the terminal view
     * *is* the request now, but the tier the daemon checks is the same one.
     *
     * **The size is deliberately absent.** This used to default to the protocol's 80x24 and send
     * it, which changed nothing (the daemon applies the same default to the child it starts) and is
     * now actively wrong: the terminal fits its pane a moment later, so a size on this message
     * would be a claim about a rectangle the caller has not measured.
     */
    const { engine, controller } = await connected();

    controller.enterPtyMode("s-1");

    expect(engine.sent).toContainEqual({
      type: "session.rebind",
      sessionId: "s-1",
      to: { mode: "pty" },
      acceptTier: "T1",
      interrupt: false,
    });
  });

  it("passes a caller's own terminal size through", async () => {
    const { engine, controller } = await connected();

    controller.enterPtyMode("s-1", { cols: 120, rows: 40 });

    expect(engine.sent).toContainEqual({
      type: "session.rebind",
      sessionId: "s-1",
      to: { mode: "pty", cols: 120, rows: 40 },
      acceptTier: "T1",
      interrupt: false,
    });
  });

  /**
   * Fitting the terminal to a pane, which is **not** a rebind.
   *
   * The distinction is the whole change: this reaches `child.resize` and costs a `SIGWINCH`, where
   * the same effect used to be `session.rebind { to: { cols, rows } }` at T1 - a restart of the
   * agent to change a number. A `session.rebind` appearing here would be that restart coming back.
   */
  it("fits a terminal with pty.resize, not with a rebind", async () => {
    const { engine, controller } = await connected();

    controller.resizePty("s-1", 132, 43);

    expect(engine.sent).toContainEqual({ type: "pty.resize", sessionId: "s-1", cols: 132, rows: 43 });
    expect(engine.sent.filter((command) => command.type === "session.rebind")).toEqual([]);
  });

  /**
   * And it raises **no failure notice**, unlike a keystroke.
   *
   * `sendPtyInput` wraps its send so that a keystroke which reached nothing is reported - the user
   * typed it and the only copy is gone. A resize that reached nothing leaves the screen exactly as
   * it was, which the caller can already see, and a notice per `ResizeObserver` tick during
   * somebody else's turn would bury the pane in sentences about something nobody did on purpose.
   */
  it("says nothing when a resize does not reach the daemon", async () => {
    const { engine, controller, store } = await connected();
    engine.deliverable = false;

    controller.resizePty("s-1", 132, 43);

    expect(store.getState().sendFailures.size).toBe(0);
  });
});

/**
 * Whether a terminal is working *right now* (§7.2 R1).
 *
 * The signal is edge-triggered - `idle: false` when bytes start after quiet, `idle: true` after a
 * debounce of silence - so the client's job is to hold the last edge, not to sample anything. What is
 * being guarded here is mostly the *absence* of a state: a session that has never reported must be
 * distinguishable from one that reported `idle: false`, because rendering them the same way is how a
 * client comes to claim an agent is working forever.
 *
 * The frames are fired at the engine seam, which is where a real one arrives from. `pty.activity` is
 * broadcast rather than sent to byte subscribers (protocol's `PtyActivity`), so nothing here attaches
 * to a terminal - and one test below asserts exactly that.
 */
describe("controller pty activity", () => {
  const activity = (sessionId: string, idle: boolean): DaemonEventMsg =>
    ({ type: "pty.activity", sessionId, idle });

  it("holds the last edge per session", async () => {
    const { store, engine } = await connected();

    engine.fire(activity("s-1", false));
    expect(store.getState().ptyIdle.get("s-1")).toBe(false);

    engine.fire(activity("s-1", true));
    expect(store.getState().ptyIdle.get("s-1")).toBe(true);
  });

  it("keeps two sessions' terminals apart", async () => {
    const { store, engine } = await connected();

    engine.fire(activity("s-1", false));
    engine.fire(activity("s-2", true));

    expect(store.getState().ptyIdle.get("s-1")).toBe(false);
    expect(store.getState().ptyIdle.get("s-2")).toBe(true);
  });

  it("says nothing about a session that has never reported", async () => {
    // The three-state contract: absent is not `idle: true` and certainly not `idle: false`. A daemon
    // that does not send the signal at all lands here, and must not make every terminal look busy.
    const { store, engine } = await connected();

    engine.fire(chunk("s-1", 0));
    engine.fire(snapshot);

    expect(store.getState().ptyIdle.has("s-1")).toBe(false);
  });

  it("does not need a terminal subscription - the chat view is the point", async () => {
    // A chat view has no `pty.attach`; taking one out to discard every byte would put a TUI's whole
    // redraw traffic on the wire to render one dot.
    const { store, engine } = await connected();

    engine.fire(activity("s-1", false));

    expect(store.getState().ptyIdle.get("s-1")).toBe(false);
    expect(engine.sent.some((command) => command.type === "pty.attach")).toBe(false);
  });

  it("publishes nothing for an edge that repeats", async () => {
    const { store, engine } = await connected();
    engine.fire(activity("s-1", false));
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });

    engine.fire(activity("s-1", false));

    expect(notifications).toBe(0);
  });

  it("forgets a terminal's state once the roster says the binding is no longer a pty", async () => {
    // Edge-triggered means no closing edge arrives for a binding that ended, so a conversation taken
    // pty -> sdk would keep the busy light of a process that no longer exists - and would hand it to
    // the *next* terminal as its starting state.
    const { store, engine } = await connected();
    engine.fire(activity("s-1", false));
    engine.fire(snapshot);

    engine.fire({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: {
        sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
        status: "running", startedAt: "t", lastSeq: 0, state: "alive" as const, mode: "sdk",
      },
    });
    /*
      The store write for an uncorrelated `session.lifecycle` is deferred to a microtask, so this
      awaits one. Not a weakening of the assertion: nothing in the app observes the store between a
      socket frame and the microtask that follows it — React renders strictly later — so the
      deferral is invisible to everything except a test that reads `getState()` on the same tick.
      This one did, which is what caught the change.
    */
    await Promise.resolve();

    expect(store.getState().ptyIdle.has("s-1")).toBe(false);
    expect(store.getState().ptySize.has("s-1")).toBe(false);
  });

  it("keeps it while the roster still says pty", async () => {
    const { store, engine } = await connected();
    engine.fire(activity("s-1", false));

    engine.fire({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
        status: "running", startedAt: "t", lastSeq: 0, state: "alive" as const, mode: "pty",
      }],
    });

    expect(store.getState().ptyIdle.get("s-1")).toBe(false);
  });
});

/**
 * A rebind, which is the daemon replacing the terminal under everyone watching it.
 *
 * `cadred` disposes the `PtyBridge` and builds a new one, and says whose job the recovery is: "a client
 * learns of the restart from `binding_changed` and re-attaches, which is what gets it a snapshot of the
 * *new* terminal" (`manager.ts`). Nothing in this client did, and a **size-only** rebind is the case
 * that hurts: `mode` stays `pty`, so the view's mode-keyed attach effect never re-runs, and the new
 * bridge's `seq` starts at 0 while the view expects a higher one - which `ptyAction` classifies as
 * `ignore`. The screen would freeze and every byte of the new terminal would be dropped in silence.
 */
describe("controller pty rebinds", () => {
  const bindingChanged = (
    sessionId: string,
    to: Record<string, unknown>,
    restarted = true,
  ): DaemonEventMsg => ({
    type: "session.event",
    sessionId,
    seq: 1,
    ts: "t",
    event: {
      kind: "binding_changed",
      data: { conversationId: "c-1", tier: "T1", from: { vendor: "claude", mode: "pty", cols: 80, rows: 24 }, to, restarted, lost: [] },
    },
  });

  it("re-attaches a terminal it has open, because the bridge it was reading is gone", async () => {
    const { engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    engine.fire(snapshot);
    engine.sent.length = 0;

    engine.fire(bindingChanged("s-1", { vendor: "claude", mode: "pty", cols: 120, rows: 36 }));

    expect(engine.sent).toEqual([{ type: "pty.attach", sessionId: "s-1" }]);
  });

  it("does not subscribe a connection to a terminal nobody here is watching", async () => {
    const { engine } = await connected();

    engine.fire(bindingChanged("s-1", { vendor: "claude", mode: "pty", cols: 120, rows: 36 }));

    expect(engine.sent.some((command) => command.type === "pty.attach")).toBe(false);
  });

  it("takes the new size off the event, which is the only source a chat view has", async () => {
    // No terminal attached here: `SessionSummary` carries no size and a snapshot only reaches byte
    // subscribers, so without this the size action would keep naming the binding that was replaced.
    const { store, engine } = await connected();
    store.getState().setPtySize("s-1", { cols: 80, rows: 24 });

    engine.fire(bindingChanged("s-1", { vendor: "claude", mode: "pty", cols: 160, rows: 48 }));

    expect(store.getState().ptySize.get("s-1")).toEqual({ cols: 160, rows: 48 });
  });

  it("drops the activity edge of the process that was restarted", async () => {
    const { store, engine } = await connected();
    engine.fire({ type: "pty.activity", sessionId: "s-1", idle: false });

    engine.fire(bindingChanged("s-1", { vendor: "claude", mode: "pty", cols: 120, rows: 36 }));

    // Unknown, not busy and not idle: the new terminal has not said anything yet.
    expect(store.getState().ptyIdle.has("s-1")).toBe(false);
  });

  it("forgets the size when the rebind left PTY mode altogether", async () => {
    const { store, engine } = await connected();
    store.getState().setPtySize("s-1", { cols: 120, rows: 36 });

    engine.fire(bindingChanged("s-1", { vendor: "claude", mode: "sdk" }));

    expect(store.getState().ptySize.has("s-1")).toBe(false);
  });

  it("leaves a T0 rebind's terminal alone - nothing restarted", async () => {
    // A model change in place does not replace the PTY, so re-attaching would cost a snapshot for
    // nothing and dropping the activity edge would blank a light that is still true.
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    engine.fire(snapshot);
    engine.fire({ type: "pty.activity", sessionId: "s-1", idle: false });
    engine.sent.length = 0;

    engine.fire(bindingChanged("s-1", { vendor: "claude", mode: "pty", cols: 80, rows: 24 }, false));

    expect(engine.sent).toEqual([]);
    expect(store.getState().ptyIdle.get("s-1")).toBe(false);
    expect(store.getState().ptySize.get("s-1")).toEqual({ cols: 80, rows: 24 });
  });
});

/**
 * A refused write, made visible.
 *
 * §7.2 R3 enforces every PTY write in `cadred` and refuses **by name**. Refusals arrive as ordinary
 * `session.event` errors, which a chat view renders in the transcript and a terminal view cannot - it
 * shows no transcript. Worse, the store cannot keep them: `replyError` stamps every one `seq: 0` and
 * `insertBySeq` de-duplicates on (seq, kind), so the second refusal in a session is dropped. Only the
 * wire sees each one.
 */
describe("controller pty refusals", () => {
  const refusal = (sessionId: string, message: string): DaemonEventMsg => ({
    type: "session.event", sessionId, seq: 0, ts: "t", event: { kind: "error", data: { message } },
  });

  it("names the holder of the turn where a dismissable notice can render it", async () => {
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});

    engine.fire(refusal("s-1", "Alice holds the turn; acquire it before writing to this session"));

    expect(store.getState().sendFailures.get("s-1")).toEqual({
      sessionId: "s-1",
      what: "The daemon refused that",
      reason: "Alice holds the turn; acquire it before writing to this session",
    });
  });

  it("shows a second refusal, which the transcript cannot", async () => {
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    engine.fire(refusal("s-1", "observer role is read-only"));
    store.getState().setSendFailure("s-1");

    engine.fire(refusal("s-1", "observer role is read-only"));

    expect(store.getState().sendFailures.get("s-1")?.reason).toBe("observer role is read-only");
    // And the transcript really does hold only one - which is why the wire is read, not the store.
    expect(store.getState().transcripts.get("s-1")).toHaveLength(1);
  });

  it("leaves a session with no terminal open exactly as it was", async () => {
    // Today's behaviour for every other error: it goes to the transcript and nowhere else.
    const { store, engine, controller } = await connected();

    engine.fire(refusal("s-1", "unknown session s-1"));

    expect(store.getState().sendFailures.size).toBe(0);
    expect(store.getState().transcripts.get("s-1")).toHaveLength(1);
  });

  it("does not raise a notice for an error with nothing to say", async () => {
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});

    engine.fire(refusal("s-1", "   "));

    expect(store.getState().sendFailures.size).toBe(0);
  });
});

/**
 * A **refused chat message**, handed back with the words that were typed.
 *
 * The half `send()`'s own failure callback cannot cover: that one fires when the *transport* could
 * not carry the command, and a daemon-side refusal is the opposite case - the command arrived and was
 * turned down. It comes back as an ordinary error event, so the reader used to get "Alice holds the
 * turn" and an empty composer, with their message gone: assistant-ui clears the composer on submit,
 * and at that instant the draft exists nowhere else in the app.
 *
 * `cadred` now echoes the refused `session.input`'s `clientMsgId` as `SessionEvent.requestId`, which
 * is what makes this a correlation and not a guess.
 */
describe("controller input refusals", () => {
  const refusalFor = (sessionId: string, message: string, requestId?: string): DaemonEventMsg => ({
    type: "session.event",
    sessionId,
    seq: -1,
    ts: "t",
    event: { kind: "error", data: { message } },
    ...(requestId === undefined ? {} : { requestId }),
  });

  const sentIdFor = (engine: ReturnType<typeof fakeEngine>): string => {
    const input = engine.sent.find((c) => c.type === "session.input");
    return (input as { clientMsgId: string }).clientMsgId;
  };

  it("hands the typed message back when the daemon refuses it", async () => {
    const { store, engine, controller } = await connected();

    controller.sendInput("s-1", "this must not be retyped from memory");
    engine.fire(refusalFor("s-1", "ALICE holds the turn; acquire it before writing", sentIdFor(engine)));

    expect(store.getState().sendFailures.get("s-1")).toEqual({
      sessionId: "s-1",
      what: "Your message was not sent",
      reason: "ALICE holds the turn; acquire it before writing",
      draft: "this must not be retyped from memory",
    });
  });

  it("hands nothing back for an error that names no message of ours", async () => {
    // A refused rebind, a refused takeover, another client's refusal: all arrive on this connection,
    // and none of them is evidence that *this* message failed. With a terminal open they still get
    // the untargeted notice; without one they stay where they were, in the transcript.
    const { store, engine, controller } = await connected();

    controller.sendInput("s-1", "a message that went through");
    engine.fire(refusalFor("s-1", "no idle turn to rebind"));

    expect(store.getState().sendFailures.size).toBe(0);
  });

  it("spends the correlation once, so a later error does not re-report a delivered message", async () => {
    const { store, engine, controller } = await connected();
    controller.sendInput("s-1", "the refused one");
    const id = sentIdFor(engine);
    engine.fire(refusalFor("s-1", "observer role is read-only", id));
    store.getState().setSendFailure("s-1");

    engine.fire(refusalFor("s-1", "observer role is read-only", id));

    expect(store.getState().sendFailures.size).toBe(0);
  });

  it("ignores a matching id that names a different session", async () => {
    // `emitError` **broadcasts** two of the refusals it stamps (an unknown session, a read-only
    // mirror), so a second tab signed in as the same user puts its own `clientMsgId` on this
    // connection's wire. If the two ever mint the same id, an error about *their* session must not
    // hand back *this* session's delivered message.
    const { store, engine, controller } = await connected();
    controller.sendInput("s-1", "this one really went through");

    engine.fire(refusalFor("s-2", "unknown session s-2", sentIdFor(engine)));

    expect(store.getState().sendFailures.size).toBe(0);
  });

  it("mints ids a second client cannot collide with by counting", async () => {
    const a = await connected();
    const b = await connected();
    a.controller.sendInput("s-1", "from one tab");
    b.controller.sendInput("s-1", "from the other");
    expect(sentIdFor(a.engine)).not.toBe(sentIdFor(b.engine));
  });

  it("reports the refusal against the session that was written to", async () => {
    // Scoped per session in both directions: one session's refusal must not erase another's draft.
    const { store, engine, controller } = await connected();
    controller.sendInput("s-1", "for one");
    const first = sentIdFor(engine);
    controller.sendInput("s-2", "for the other");

    engine.fire(refusalFor("s-1", "ALICE holds the turn", first));

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("for one");
    expect(store.getState().sendFailures.get("s-2")).toBeUndefined();
  });
});
