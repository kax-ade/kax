/**
 * What happens when the connection goes away without anybody asking.
 *
 * The defect these cover: nothing in the client could observe a socket closing. The engine changed
 * status only from `connectWith`/`disconnect`, so a dead daemon left a green dot, a "Direct" badge
 * and a live Disconnect button; `engine.send` dropped every command in silence - a typed message, a
 * `session.attach`, a `permission.decision`; and even if the connection came back, nothing
 * re-attached the open sessions, so everything the agent said in the meantime became a permanent
 * hole in the transcript (the daemon drops attachments on disconnect and replays backlog only from
 * `attach`).
 */
import { describe, expect, it, vi } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, SessionSummary } from "@cadre/protocol";
import type { Engine, EngineStatus } from "../engine/engine.js";
import { createController } from "./controller.js";
import { createSessionStore, type SessionState } from "./store.js";
import type { ConnectionState } from "./context.js";

type TestEngine = Engine & {
  sent: ClientCommandMsg[];
  connectCalls: number;
  /** The socket went away on its own. */
  die(reason?: string): void;
  /** Make the next `n` dials fail, the way a daemon that is not up yet does. */
  failNextDials(n: number): void;
  /** Deliver an event, as the daemon would. */
  fire(event: DaemonEventMsg): void;
  /** Make dials hang until released, so two can be in flight at once. */
  holdDials(on: boolean): void;
  /** Let the oldest held dial finish. */
  releaseDial(): void;
  pendingDials(): number;
};

const summary = (sessionId: string): SessionSummary => ({
  sessionId,
  machineId: "local",
  vendor: "claude",
  cwd: "/work",
  name: sessionId,
  status: "running",
  startedAt: "2026-08-10T10:00:00Z",
  lastSeq: -1,
  state: "alive" as const,
});

/** What every connect path's `session.list` gets back, and the signal a resume waits for. */
const listResult = (...sessionIds: string[]): DaemonEventMsg => ({
  type: "session.list.result",
  sessions: sessionIds.map(summary),
});

function testEngine(): TestEngine {
  const eventHandlers = new Set<(event: DaemonEventMsg) => void>();
  const statusHandlers = new Set<(status: EngineStatus) => void>();
  let live = false;
  let closeReason: string | undefined;
  let failures = 0;
  let holding = false;
  const held: (() => void)[] = [];

  const announce = (status: EngineStatus) => {
    for (const handler of [...statusHandlers]) handler(status);
  };

  const engine: TestEngine = {
    sent: [],
    connectCalls: 0,
    async connect() {
      await engine.connectWith(undefined as never);
    },
    async connectWith() {
      engine.connectCalls += 1;
      announce("connecting");
      if (holding) await new Promise<void>((resolve) => held.push(resolve));
      if (failures > 0) {
        failures -= 1;
        live = false;
        // The real engine announces this from inside a failed `connectWith`, before the promise
        // rejects - which is exactly the announcement a redial must not be started from.
        announce("disconnected");
        throw new Error("nothing is listening");
      }
      live = true;
      closeReason = undefined;
      announce("connected");
    },
    async disconnect() {
      live = false;
      closeReason = undefined;
      announce("disconnected");
    },
    send(command) {
      if (!live) return false;
      engine.sent.push(command);
      return true;
    },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    onStatusChange(handler) {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    lastCloseReason: () => closeReason,
    status: () => (live ? "connected" : "disconnected"),
    transportInfo: () => (live ? { mode: "direct" } : undefined),
    die(reason = "the daemon connection closed") {
      live = false;
      closeReason = reason;
      announce("disconnected");
    },
    failNextDials(n) {
      failures = n;
    },
    fire(event) {
      for (const handler of [...eventHandlers]) handler(event);
    },
    holdDials(on) {
      holding = on;
    },
    releaseDial() {
      held.shift()?.();
    },
    pendingDials: () => held.length,
  };
  return engine;
}

/** Fast enough that a test does not wait on it, slow enough that it is still a delay. */
const FAST = { baseMs: 1, maxMs: 2 };

function setup(reconnect: { baseMs?: number; maxMs?: number; enabled?: boolean } = FAST) {
  const store = createSessionStore();
  const engine = testEngine();
  const controller = createController(store, engine, { reconnect });
  const states: ConnectionState[] = [];
  store.subscribe((s: SessionState) => {
    if (states.at(-1) !== s.connection) states.push(s.connection);
  });
  return { store, engine, controller, states };
}

function seedTranscript(store: ReturnType<typeof createSessionStore>, sessionId: string, seqs: number[]) {
  for (const seq of seqs) {
    store.getState().applyEvent({
      type: "session.event",
      sessionId,
      seq,
      ts: "2026-08-10T10:00:00Z",
      event: { kind: "assistant_text", data: { text: `line ${seq}` } },
    });
  }
}

describe("controller reconnect", () => {
  it("reports the drop where the dot is drawn from, names the reason, and dials again", async () => {
    const { store, engine, controller, states } = setup();
    await controller.connect();
    expect(store.getState().connection).toBe("connected");

    engine.die("daemon exited");

    // Grey immediately, and with the reason the transport gave - not a green dot until a timeout.
    expect(states).toContain("disconnected");
    expect(store.getState().connectionError).toBe("daemon exited");
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    expect(engine.connectCalls).toBe(2);
  });

  it("clears the stale transport badge while the connection is down", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    expect(store.getState().transportMode).toEqual({ mode: "direct" });

    engine.die();

    expect(store.getState().transportMode).toBeUndefined();
  });

  it("re-attaches every open session from the last seq it holds", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    controller.attach("s-2");
    seedTranscript(store, "s-1", [0, 1, 2, 7]);
    // s-2 has nothing yet, so it must ask for the whole backlog rather than for seq 0 of nothing.
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    engine.fire(listResult("s-1", "s-2"));

    expect(engine.sent.filter((c) => c.type === "session.attach")).toEqual([
      // Inclusive: `Session.buffered(fromSeq)` returns the event at `fromSeq` too, and the store
      // de-duplicates on (seq, kind). Asking one higher would lose a line permanently.
      { type: "session.attach", sessionId: "s-1", fromSeq: 7 },
      { type: "session.attach", sessionId: "s-2", fromSeq: 0 },
    ]);
  });

  it("waits for the list result before resuming, because a fresh fan-out cannot route yet", async () => {
    // `MultiMachineTransport.connect()` resolves before any machine has joined, so the engine says
    // "connected" while the pool routes nothing: an attach sent then is dropped by `sessionMachine`
    // with no trace, and the transcript keeps its hole. The list result is the first moment the
    // connection has proved it can route a given session - on every transport.
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    expect(engine.sent.some((c) => c.type === "session.attach")).toBe(false);

    engine.fire(listResult("s-1"));
    expect(engine.sent.filter((c) => c.type === "session.attach")).toHaveLength(1);
  });

  it("resumes each session once, not once per list result", async () => {
    // Under fan-out one result arrives per machine, and every one of them reaches this handler.
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    engine.fire(listResult("s-1"));
    engine.fire(listResult("s-1"));

    expect(engine.sent.filter((c) => c.type === "session.attach")).toHaveLength(1);
  });

  it("does not re-attach a session whose panel has been closed", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    controller.detach("s-1");
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    engine.fire(listResult("s-1"));

    expect(engine.sent.some((c) => c.type === "session.attach")).toBe(false);
  });

  it("keeps a session attached while a second pane still has it open", async () => {
    // A session may be open in two editor groups (`workbench/panes.tsx`), so both panels attach.
    // `session.detach` is per *connection*: sending it when the first closes would stop the daemon
    // feeding the pane that stayed open, and drop it from the resume set as well.
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    controller.attach("s-1");
    engine.sent.length = 0;

    controller.detach("s-1");
    expect(engine.sent.some((c) => c.type === "session.detach")).toBe(false);

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    engine.fire(listResult("s-1"));
    expect(engine.sent.filter((c) => c.type === "session.attach")).toHaveLength(1);

    // ...and the last pane closing does detach.
    engine.sent.length = 0;
    controller.detach("s-1");
    expect(engine.sent.filter((c) => c.type === "session.detach")).toHaveLength(1);
  });

  it("keeps retrying after a redial that also fails", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    engine.failNextDials(2);

    engine.die();

    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    // The first dial, two that failed, and the one that worked.
    expect(engine.connectCalls).toBe(4);
  });

  it("a redial that lost a race cannot tear down the connection that won it", async () => {
    // The sequence: the redial is in flight, the user presses Connect, the redial resolves *first*
    // and sees no live connection yet - so it schedules another attempt. The manual connect then
    // succeeds, and unless that success calls the timer off, it fires later and drops a working
    // connection to dial the same thing again.
    // A backoff long enough that the loser's freshly scheduled timer is observable before it
    // fires - the flicker back to "connecting" is what a short one would race.
    const { store, engine, controller } = setup({ baseMs: 200, maxMs: 200 });
    await controller.connect();
    engine.holdDials(true);

    engine.die();
    await vi.waitFor(() => expect(engine.pendingDials()).toBe(1)); // the redial is dialling
    const manual = controller.connect();
    await vi.waitFor(() => expect(engine.pendingDials()).toBe(2)); // and so is the user's connect

    engine.releaseDial(); // the redial resolves first, as the loser
    await vi.waitFor(() => expect(store.getState().connection).toBe("reconnecting"));
    engine.releaseDial(); // and now the winner lands
    await manual;
    engine.holdDials(false);

    const dialsSoFar = engine.connectCalls;
    await new Promise((resolve) => setTimeout(resolve, 320));

    expect(engine.connectCalls).toBe(dialsSoFar);
    expect(store.getState().connection).toBe("connected");
  });

  it("does not redial a disconnect the user asked for", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();

    await controller.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(engine.connectCalls).toBe(1);
    expect(store.getState().connection).toBe("disconnected");
  });

  it("does not turn a failed first dial into a background retry loop", async () => {
    // A daemon that is not running shows `DaemonUnavailable` with a Retry button. Redialling behind
    // that button would flip the overlay's state every second and hide the reason.
    const { store, engine, controller } = setup();
    engine.failNextDials(5);

    await controller.connect();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(store.getState().connection).toBe("error");
    expect(engine.connectCalls).toBe(1);
  });

  it("stops redialling once the controller is disposed", async () => {
    const { engine, controller } = setup();
    await controller.connect();
    engine.failNextDials(10);
    engine.die();

    controller.dispose?.();
    const attempts = engine.connectCalls;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(engine.connectCalls).toBe(attempts);
  });
});

describe("controller send delivery", () => {
  it("keeps the message a dead connection could not carry, and says so", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();

    controller.sendInput("s-1", "deploy the thing");

    expect(store.getState().sendFailures.get("s-1")).toEqual({
      sessionId: "s-1",
      what: "Your message was not sent",
      draft: "deploy the thing",
    });
  });

  it("reports an approval that never left", async () => {
    // The worst case of the silent drop: the user allowed a tool call and nothing happened.
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();

    controller.decide("s-1", "r-1", "allow");

    expect(store.getState().sendFailures.get("s-1")?.sessionId).toBe("s-1");
    expect(store.getState().sendFailures.get("s-1")?.what).toContain("allow");
  });

  it("clears the notice once something sends again", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();
    controller.sendInput("s-1", "first try");
    expect(store.getState().sendFailures.get("s-1")).toBeDefined();

    await controller.connect();
    controller.sendInput("s-1", "second try");

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("does not let one session succeeding erase another's draft", async () => {
    // The single-slot version of this state did exactly that: the notice that exists to stop text
    // disappearing was the thing that lost it.
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();
    controller.sendInput("s-1", "the message that was lost");
    await controller.connect();

    controller.sendInput("s-2", "an unrelated message that went fine");

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("the message that was lost");
  });

  it("keeps two sessions' failures apart", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();

    controller.sendInput("s-1", "first");
    controller.sendInput("s-2", "second");

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("first");
    expect(store.getState().sendFailures.get("s-2")?.draft).toBe("second");
  });

  it("says nothing while the connection is up", async () => {
    const { store, controller } = setup({ enabled: false });
    await controller.connect();

    controller.sendInput("s-1", "hello");

    expect(store.getState().sendFailures.size).toBe(0);
  });

  it("reports keystrokes a dead connection could not carry", async () => {
    // No draft: the PTY echoes keystrokes rather than the client, so there is no text of the user's
    // to hand back. What must not happen is silence - a keystroke that reached nothing looks exactly
    // like one the agent chose to ignore.
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();

    controller.sendPtyInput("s-1", "aGk=");

    expect(store.getState().sendFailures.get("s-1")).toEqual({
      sessionId: "s-1",
      what: "Your keystrokes were not sent",
    });
  });
});

/**
 * The terminal channel across a drop.
 *
 * A byte stream gives a client no way to notice that its subscription is gone: the daemon forgets
 * every `pty.attach` when the connection closes, and no gap arrives because no frames arrive at all.
 * So a terminal view survives a reconnect looking perfectly alive and is permanently dead, which is
 * the same class of defect the transcript's resume path was written for.
 */
describe("controller pty reconnect", () => {
  it("re-attaches every open terminal once the connection can route it again", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.ptyAttach("s-1", () => {});
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    // Before the list result there is nothing to prove the connection routes this session - see the
    // transcript's version of this test.
    expect(engine.sent.some((c) => c.type === "pty.attach")).toBe(false);

    engine.fire(listResult("s-1"));

    // No `fromSeq`: the byte channel has none, and the snapshot this answers with *is* the recovery.
    expect(engine.sent.filter((c) => c.type === "pty.attach")).toEqual([
      { type: "pty.attach", sessionId: "s-1" },
    ]);
  });

  it("does not re-attach a terminal whose pane has been closed", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    const release = controller.ptyAttach("s-1", () => {});
    release();
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    engine.fire(listResult("s-1"));

    expect(engine.sent.some((c) => c.type === "pty.attach")).toBe(false);
  });

  it("resumes a terminal even when no transcript was open on that session", async () => {
    // The two subscriptions are independent, so the pty set cannot be derived from the transcript's.
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.ptyAttach("s-1", () => {});
    engine.sent.length = 0;

    engine.die();
    await vi.waitFor(() => expect(store.getState().connection).toBe("connected"));
    engine.fire(listResult("s-1"));

    expect(engine.sent.filter((c) => c.type === "session.attach")).toHaveLength(0);
    expect(engine.sent.filter((c) => c.type === "pty.attach")).toHaveLength(1);
  });

  /**
   * The edge-triggered signal across the same drop (§7.2 R1).
   *
   * A terminal that was working when the socket died never receives its `idle: true` - the daemon sent
   * it to a connection that no longer exists. Held across the gap, that last edge leaves the chat view
   * claiming an agent is working for as long as the window stays open, which is worse than saying
   * nothing at all. The size goes with it: the re-attach answers with a snapshot, so it comes straight
   * back for a binding that is still there.
   */
  it("forgets what the terminal was doing when the connection went away", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    controller.ptyAttach("s-1", () => {});
    engine.fire({ type: "pty.activity", sessionId: "s-1", idle: false });
    engine.fire({ type: "pty.snapshot", sessionId: "s-1", cols: 120, rows: 36, seq: -1, dataB64: "", truncated: false });
    expect(store.getState().ptyIdle.get("s-1")).toBe(false);
    expect(store.getState().ptySize.get("s-1")).toEqual({ cols: 120, rows: 36 });

    engine.die();

    expect(store.getState().ptyIdle.has("s-1")).toBe(false);
    expect(store.getState().ptySize.has("s-1")).toBe(false);
  });

  it("forgets it on a disconnect the user asked for too", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.fire({ type: "pty.activity", sessionId: "s-1", idle: false });

    await controller.disconnect();

    expect(store.getState().ptyIdle.has("s-1")).toBe(false);
  });

  it("subscribes for real on the next live connection when it mounted into a dead one", async () => {
    // A restored terminal tab mounts before boot has connected, which is the ordinary case rather
    // than an edge one.
    const { store, engine, controller } = setup({ enabled: false });
    controller.ptyAttach("s-1", () => {});
    expect(engine.sent.some((c) => c.type === "pty.attach")).toBe(false);

    await controller.connect();
    engine.fire(listResult("s-1"));

    expect(engine.sent.filter((c) => c.type === "pty.attach")).toHaveLength(1);
    expect(store.getState().connection).toBe("connected");
  });
});
