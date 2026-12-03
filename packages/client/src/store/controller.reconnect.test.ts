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
  /** The transport dropped and redialled by itself; the engine stayed connected throughout. */
  comeBack(): void;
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
  const reconnectHandlers = new Set<() => void>();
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
    onReconnect(handler) {
      reconnectHandlers.add(handler);
      return () => reconnectHandlers.delete(handler);
    },
    comeBack() {
      for (const handler of [...reconnectHandlers]) handler();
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

function setup(
  reconnect: { baseMs?: number; maxMs?: number; enabled?: boolean } = FAST,
  extra: { unconfirmedGraceMs?: number } = {},
) {
  const store = createSessionStore();
  const engine = testEngine();
  /** What `main.tsx` hands to `WorkbenchProblems`: the failures that have no session to render on. */
  const problems: { what: string; detail: string }[] = [];
  const controller = createController(store, engine, {
    reconnect,
    onProblem: (what, detail) => problems.push({ what, detail }),
    ...extra,
  });
  const states: ConnectionState[] = [];
  store.subscribe((s: SessionState) => {
    if (states.at(-1) !== s.connection) states.push(s.connection);
  });
  return { store, engine, controller, states, problems };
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
  it("settles all pending requests on disposal while keeping writes pending through a connection drop", async () => {
    const { engine, controller } = setup({ enabled: false });
    await controller.connect();
    vi.useFakeTimers();
    try {
      const read = controller.readVcsStatus("local", "/work").catch((error: Error) => error.message);
      const write = vi.fn();
      void controller.writeMachineName("local", "New name").then(write, write);
      expect(engine.sent.some((event) => event.type === "machine.name.write")).toBe(true);

      engine.die();
      await expect(read).resolves.toContain("connection went away");
      expect(write).not.toHaveBeenCalled();

      controller.dispose?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("controller disposed") }));
    } finally {
      controller.dispose?.();
      vi.useRealTimers();
    }
  });

  it("removes its event and terminal subscriptions when disposed", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    const terminal = vi.fn();
    const detach = controller.ptyAttach("s-1", terminal);
    controller.dispose?.();

    engine.fire(listResult("late-session"));
    engine.fire({ type: "pty.output", sessionId: "s-1", seq: 1, dataB64: "aGk=" });
    expect(store.getState().sessions.has("late-session")).toBe(false);
    expect(terminal).not.toHaveBeenCalled();
    const beforeDetach = engine.sent.length;
    detach();
    expect(engine.sent).toHaveLength(beforeDetach);
  });

  it("refuses stale controller requests before sending them or starting timers", async () => {
    const { engine, controller } = setup({ enabled: false });
    await controller.connect();
    controller.dispose?.();
    const commands = engine.sent.length;
    vi.useFakeTimers();
    try {
      await expect(controller.readVcsStatus("local", "/work")).rejects.toThrow("controller disposed");
      await expect(controller.writeMachineName("local", "New name")).rejects.toThrow("controller disposed");
      await expect(controller.removeDaemonProject("project")).rejects.toThrow("controller disposed");
      expect(engine.sent).toHaveLength(commands);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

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

  it("re-attaches from the last seq held after a local in-place reconnect and fresh roster", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    controller.attach("s-2");
    seedTranscript(store, "s-1", [0, 1, 2, 7]);
    engine.sent.length = 0;

    engine.comeBack();

    expect(store.getState().connection).toBe("connected");
    expect(engine.sent.filter((c) => c.type === "session.attach")).toHaveLength(0);
    engine.fire(listResult("s-1", "s-2"));
    expect(engine.sent.filter((c) => c.type === "session.attach")).toEqual([
      { type: "session.attach", sessionId: "s-1", fromSeq: 7 },
      { type: "session.attach", sessionId: "s-2", fromSeq: 0 },
    ]);
    // A second list result must not re-attach the same sessions again.
    engine.fire(listResult("s-1", "s-2"));
    expect(engine.sent.filter((c) => c.type === "session.attach")).toHaveLength(2);
  });

  it("refreshes the roster when the transport reconnects in place", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    engine.fire(listResult("s-existing"));
    engine.sent.length = 0;

    // The transport recovered without running the controller's connect path again. A session
    // created by another client during the gap never sent its lifecycle event to this client.
    engine.comeBack();
    expect(engine.sent).toContainEqual({ type: "session.list" });
    engine.fire(listResult("s-existing", "s-created-during-gap"));

    expect([...store.getState().sessions.keys()]).toEqual(["s-existing", "s-created-during-gap"]);
  });

  it("drops a local chat absent from the new roster without trying to reattach it", async () => {
    const { store, engine, controller } = setup();
    await controller.connect();
    engine.fire(listResult("s-gone", "s-kept"));
    controller.attach("s-gone");
    controller.attach("s-kept");
    seedTranscript(store, "s-gone", [0, 1]);
    engine.sent.length = 0;

    engine.comeBack();
    expect(store.getState().sessions.has("s-gone")).toBe(true);
    engine.fire(listResult("s-kept"));

    expect([...store.getState().sessions.keys()]).toEqual(["s-kept"]);
    expect(store.getState().transcripts.has("s-gone")).toBe(false);
    expect(engine.sent.filter((c) => c.type === "session.attach")).toEqual([
      { type: "session.attach", sessionId: "s-kept", fromSeq: 0 },
    ]);
  });

  it("does not re-attach on a reconnect after the user disconnected, or after dispose", async () => {
    const { engine, controller } = setup();
    await controller.connect();
    controller.attach("s-1");
    await controller.disconnect();
    engine.sent.length = 0;

    engine.comeBack();
    expect(engine.sent).toEqual([]);

    await controller.connect();
    controller.dispose?.();
    engine.sent.length = 0;
    engine.comeBack();
    expect(engine.sent).toEqual([]);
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

  /**
   * The Connect button's dial, pressed after a drop, must **not** be a context switch.
   *
   * The Connect button (now `workspace/ConnectionSection`) routes through `connectActive` so a relay
   * workspace stops being
   * answered with a local socket (local-mode UX spec §7.2). The spec suggests
   * `switchContext(active)` for that, and a switch disconnects first - `teardownConnection` clears
   * `pendingResume` and the pty resume set. Those sets are populated by the drop
   * itself and are the only record of what has to be re-attached, so routing this button through a
   * switch would leave every open panel on screen and permanently silent: the exact defect the
   * rest of this file exists to prevent. Connect is on screen *precisely* when the connection is
   * down, so this is the common press, not a corner.
   */
  it("connectActive redials the local daemon without discarding the pending re-attach", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    controller.attach("s-1");
    seedTranscript(store, "s-1", [0, 1, 2]);
    engine.sent.length = 0;

    engine.die();
    expect(store.getState().connection).toBe("disconnected");

    // What pressing Connect does.
    await controller.connectActive();
    expect(store.getState().connection).toBe("connected");
    engine.fire(listResult("s-1"));

    expect(engine.sent.filter((c) => c.type === "session.attach")).toEqual([
      { type: "session.attach", sessionId: "s-1", fromSeq: 2 },
    ]);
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
      clientMsgId: expect.any(String),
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
 * The buttons, which had the mechanism and did not use it.
 *
 * `send()` exists precisely to report a command that never left, and nine callers passed the command
 * to `engine.send` and discarded the boolean it answers with. Measured on a dead connection: renaming
 * a session and pressing Enter sent **nothing**, the row snapped back to the old name, the typed text
 * was gone and no message said so; clicking "Terminal" sent nothing and still opened the tab, which
 * then sat on "Waiting for the terminal..." for a rebind that never happened.
 *
 * Each of these asserts both halves - that nothing was sent, and that the user is told - because
 * either one alone is satisfied by the defect.
 */
describe("controller command delivery", () => {
  /** Nothing may reach the wire; every one of these is checked against a dead transport. */
  async function dead() {
    const harness = setup({ enabled: false });
    await harness.controller.connect();
    harness.engine.die();
    harness.engine.sent.length = 0;
    return harness;
  }

  it("hands back the name a rename could not carry", async () => {
    const { store, engine, controller } = await dead();

    controller.renameSession("s-1", "the deploy conversation");

    expect(engine.sent).toEqual([]);
    expect(store.getState().sendFailures.get("s-1")).toEqual({
      sessionId: "s-1",
      what: "Your rename was not sent",
      draft: "the deploy conversation",
    });
  });

  it("reports a switch to the terminal that never left", async () => {
    const { store, engine, controller } = await dead();

    controller.enterPtyMode("s-1");

    expect(engine.sent).toEqual([]);
    expect(store.getState().sendFailures.get("s-1")?.what).toBe("Your switch to the terminal was not sent");
  });

  it("reports a take-over, a role change and both turn commands", async () => {
    const { store, engine, controller } = await dead();

    controller.takeover("s-1");
    controller.grantRole("s-2", "u-9", "observer");
    controller.acquireTurn("s-3");
    controller.releaseTurn("s-4");

    expect(engine.sent).toEqual([]);
    expect(store.getState().sendFailures.get("s-1")?.what).toBe("Your take-over was not sent");
    expect(store.getState().sendFailures.get("s-2")?.what).toContain("u-9");
    expect(store.getState().sendFailures.get("s-3")?.what).toBe("Your request for the keyboard was not sent");
    expect(store.getState().sendFailures.get("s-4")?.what).toBe("Your release of the keyboard was not sent");
  });

  /**
   * A take-over asks to be followed into the session it creates. A take-over that never left asked
   * for nothing, and leaving that request armed hands the window to the next session *anyone*
   * creates - a mirror found on disk, a colleague's spawn arriving over the relay.
   */
  it("does not leave a failed take-over's focus request armed", async () => {
    const { store, engine, controller } = await dead();
    controller.takeover("s-1");

    await controller.connect();
    engine.fire({
      type: "session.lifecycle",
      sessionId: "someone-elses-session",
      change: "created",
      summary: summary("someone-elses-session"),
    });

    expect(store.getState().activeSessionId).toBeUndefined();
  });

  /**
   * The three that have no session, and therefore no `SendFailureNotice` - they are addressed to a
   * project. Without the problem surface they were the most silent of the nine: the Explorer's
   * context menu dispatches "Discard worktree" and the tree simply does not change.
   */
  it("reports the project and worktree commands that have no session to render on", async () => {
    const { store, engine, controller, problems } = await dead();

    controller.addProject("m-1", "/work/cadre");
    controller.mergeWorktree("wt-1");
    // **`removeWorktree` is awaited now** (#1138), so its non-delivery is its own promise's rejection
    // rather than a notice: a caller with a confirmation dialog open has somewhere to show it, and a
    // global notice is the answer only for the commands no conversation can own.
    void controller.removeWorktree("wt-1").catch(() => {});

    expect(engine.sent).toEqual([]);
    expect(problems.map((problem) => problem.what)).toEqual([
      "The project was not added",
      "The worktree was not merged",
    ]);
    for (const problem of problems) expect(problem.detail).toContain("no connection to the daemon");
    // They belong to no conversation, so nothing may be filed against one.
    expect(store.getState().sendFailures.size).toBe(0);
  });

  it("says nothing about any of them while the connection is up", async () => {
    const { store, controller, problems } = setup({ enabled: false });
    await controller.connect();

    controller.renameSession("s-1", "fine");
    controller.enterPtyMode("s-1");
    controller.takeover("s-1");
    controller.grantRole("s-1", "u-9", "owner");
    controller.acquireTurn("s-1");
    controller.releaseTurn("s-1");
    controller.addProject("m-1", "/work/cadre");
    void controller.removeWorktree("wt-1");
    controller.mergeWorktree("wt-1");

    expect(store.getState().sendFailures.size).toBe(0);
    expect(problems).toEqual([]);
  });

  /** A later success clears the notice, the same way `sendInput`'s does. */
  it("clears a session's notice once the same command goes through", async () => {
    const { store, controller } = await dead();
    controller.renameSession("s-1", "first try");
    expect(store.getState().sendFailures.get("s-1")).toBeDefined();

    await controller.connect();
    controller.renameSession("s-1", "second try");

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });
});

/**
 * The recovery the notice recommends, which used to destroy the thing it was recovering.
 *
 * `SendFailureNotice` holds the only surviving copy of a failed send - assistant-ui clears its
 * composer on submit - and says "Reconnect and send it again". `teardownConnection` called
 * `clearSendFailures()`, and it runs on `disconnect()`, `reconnect()` **and** `switchContext()`, so
 * three of the four ways back destroyed the draft. Measured: disconnected, type, Enter, switch
 * context, and the text exists nowhere in the app.
 */
describe("an undelivered draft across a reconnect", () => {
  async function withDraft() {
    const harness = setup({ enabled: false });
    await harness.controller.connect();
    harness.engine.die();
    harness.controller.sendInput("s-1", "deploy the thing");
    expect(harness.store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
    return harness;
  }

  it("survives a context switch", async () => {
    const { store, controller } = await withDraft();

    await controller.switchContext({ contextId: "local" });

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
  });

  it("survives a deliberate disconnect", async () => {
    const { store, controller } = await withDraft();

    await controller.disconnect();

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
  });

  it("survives the Reconnect button, which is what the notice tells them to press", async () => {
    const { store, controller } = await withDraft();

    await controller.reconnect();

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
  });

  /**
   * The other way the buttons could have eaten it, found in review.
   *
   * There is one notice per session, so once the buttons started reporting, a failed "Take the
   * keyboard" on a session whose draft was sitting in that slot *replaced* the draft with a notice
   * about the keyboard - and a **successful** one cleared the slot outright, as though the message
   * had gone. Either way a command with no text of its own destroys the only copy of the text that
   * has one.
   */
  it("is not displaced by a textless command that fails", async () => {
    const { store, controller } = await withDraft();

    controller.acquireTurn("s-1");

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
  });

  it("is not cleared by a textless command that succeeds", async () => {
    const { store, controller } = await withDraft();
    await controller.connect();

    controller.acquireTurn("s-1");

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
  });

  /** ...but sending the message again does clear it: that is the recovery the notice asks for. */
  it("is cleared by the send it was recording", async () => {
    const { store, controller } = await withDraft();
    await controller.connect();

    controller.sendInput("s-1", "deploy the thing");

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  /**
   * A failure with no text is still dropped. There is nothing of the user's in a refused keystroke or
   * a refused decision to hand back, and its explanation belongs to a connection that has gone.
   */
  it("drops the failures that carry nothing of the user's", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.die();
    controller.sendPtyInput("s-2", "aGk=");
    controller.sendInput("s-1", "keep this");

    await controller.disconnect();

    expect(store.getState().sendFailures.get("s-2")).toBeUndefined();
    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("keep this");
  });
});

/**
 * What the panel may keep asserting once the connection is gone.
 *
 * `presence` is a roster of other connections *currently attached*, maintained by a broadcast per
 * join and leave - every one of which is addressed to a connection that no longer exists. Held across
 * a drop it names colleagues who may have closed the session hours ago, and nothing on screen says
 * the list stopped moving. It is replayed on attach (`Manager.attach` calls `emitPresence`), so the
 * gap is exactly the gap in the connection.
 */
describe("presence across a drop", () => {
  const viewers = (sessionId: string): DaemonEventMsg => ({
    type: "presence",
    sessionId,
    viewers: [{ userId: "u-alice", name: "Alice" }],
  });

  it("stops listing viewers whose comings and goings can no longer be heard", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.fire(viewers("s-1"));
    expect(store.getState().presence.get("s-1")).toHaveLength(1);

    engine.die();

    expect(store.getState().presence.get("s-1") ?? []).toEqual([]);
  });

  it("drops them on a deliberate disconnect too", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.fire(viewers("s-1"));

    await controller.disconnect();

    expect(store.getState().presence.get("s-1") ?? []).toEqual([]);
  });

  /**
   * The turn lease deliberately stays: it is what the panel draws "Alice holds the keyboard" from, and
   * clearing it renders "Keyboard free", which is a *different* claim about a live fact rather than an
   * absence. What must not happen is the client computing new assertions from the frozen value - see
   * `LeaseCountdown`, which stops counting while the connection is down.
   */
  it("keeps the last known turn holder", async () => {
    const { store, engine, controller } = setup({ enabled: false });
    await controller.connect();
    engine.fire({
      type: "turn",
      sessionId: "s-1",
      holder: { userId: "u-alice", name: "Alice" },
      expiresAt: "2026-08-10T10:05:00Z",
    });

    engine.die();

    expect(store.getState().turns.get("s-1")?.holder?.name).toBe("Alice");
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

/**
 * A message the transport accepted and the daemon never got: a write into a socket that was already
 * dead, or one the bounded outbound queue dropped. assistant-ui has cleared the composer by then, so
 * without this the text was simply gone.
 */
describe("controller: messages lost in a drop", () => {
  const GRACE = 20;
  const userMessage = (sessionId: string, seq: number, text: string, userId = "u-me"): DaemonEventMsg => ({
    type: "session.event",
    sessionId,
    seq,
    ts: "2026-10-26T10:00:00Z",
    event: { kind: "user_message", data: { userId, name: "Me", text } },
  });
  const ready = async () => {
    const ctx = setup(FAST, { unconfirmedGraceMs: GRACE });
    ctx.store.getState().setUserId("u-me");
    await ctx.controller.connect();
    ctx.controller.attach("s-1");
    seedTranscript(ctx.store, "s-1", [0, 1, 2]);
    return ctx;
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("reports a message nothing confirmed once the connection came back, with its text", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "run the migration");

    engine.comeBack();

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("run the migration"));
    // Reported, not resent: a message that did arrive would otherwise run the agent twice.
    expect(engine.sent.filter((c) => c.type === "session.input")).toHaveLength(1);
  });

  it("does not report one the replay shows arrived", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "run the migration");

    engine.comeBack();
    engine.fire(userMessage("s-1", 3, "run the migration"));
    await wait(GRACE * 3);

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("does not count an older identical message the replay carries", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "yes");

    engine.comeBack();
    engine.fire(userMessage("s-1", 2, "yes")); // already in the transcript before the send
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
  });

  it("does not report one the daemon accepted or queued", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "first");
    const accepted = engine.sent.find((c) => c.type === "session.input") as { clientMsgId: string };
    engine.fire({ type: "session.inputAccepted", sessionId: "s-1", clientMsgId: accepted.clientMsgId });
    controller.sendInput("s-1", "second");
    engine.fire({
      type: "queue.state",
      sessionId: "s-1",
      entries: [{ id: "q-1", userId: "u-me", name: "Me", text: "second", at: "2026-10-26T10:00:00Z" }],
    } as DaemonEventMsg);

    engine.comeBack();
    await wait(GRACE * 3);

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("judges nothing while the connection is healthy, however slow the answer", async () => {
    const { store, controller } = await ready();
    controller.sendInput("s-1", "take your time");

    await wait(GRACE * 3);

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("does not judge a message sent after the connection recovered by the drop's clock", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "before");
    engine.comeBack();
    engine.fire(userMessage("s-1", 3, "before")); // the replay confirms the one that was at risk

    controller.sendInput("s-1", "after"); // on a healthy connection
    await wait(GRACE * 3);

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("keeps the notice when the replay carries only an older message with the same text", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "yes");
    engine.die();
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));

    engine.fire(userMessage("s-1", 1, "yes"));

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes");
  });

  it("withdraws its notice when the daemon's acceptance arrives after the grace period", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "run the migration");
    const sent = engine.sent.find((c) => c.type === "session.input") as { clientMsgId: string };
    engine.comeBack();
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("run the migration"));

    engine.fire({ type: "session.inputAccepted", sessionId: "s-1", clientMsgId: sent.clientMsgId });

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("does not let an identical message queued earlier vouch for one that was lost", async () => {
    const { store, engine, controller } = await ready();
    const queued = {
      type: "queue.state",
      sessionId: "s-1",
      entries: [{ id: "q-1", userId: "u-me", name: "Me", text: "yes", at: "2026-10-26T10:00:00Z" }],
    } as DaemonEventMsg;
    engine.fire(queued);
    controller.sendInput("s-1", "yes");

    engine.comeBack();
    engine.fire(queued); // the same entry again, not a new one

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
  });

  it("still reports it after the reader switched to another context", async () => {
    // A session id names one conversation in every context that shows it, and the notice outlives
    // a switch by design - so the reader finds their text when they come back to it.
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "run the migration");
    engine.comeBack();

    store.getState().setActiveScope({ contextId: "https://other.test#u-2" });

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("run the migration"));
  });

  it("does not let the echo of an accepted message vouch for an identical one that was lost", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "yes");
    controller.sendInput("s-1", "yes");
    const [first] = engine.sent.filter((c) => c.type === "session.input") as { clientMsgId: string }[];
    engine.fire({ type: "session.inputAccepted", sessionId: "s-1", clientMsgId: first!.clientMsgId });
    engine.fire(userMessage("s-1", 3, "yes")); // the first one's echo

    engine.comeBack();

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
  });

  it("does not let a replay of an echo already weighed vouch for a later identical message", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "yes");
    controller.sendInput("s-1", "yes");
    const [first] = engine.sent.filter((c) => c.type === "session.input") as { clientMsgId: string }[];
    engine.fire({ type: "session.inputAccepted", sessionId: "s-1", clientMsgId: first!.clientMsgId });
    engine.fire(userMessage("s-1", 3, "yes"));

    engine.comeBack();
    engine.fire(userMessage("s-1", 3, "yes")); // the re-attach replays from seq 3 inclusive

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
  });

  it("puts every message lost in one session into its notice", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "first");
    controller.sendInput("s-1", "second");

    engine.comeBack();

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("first\n\nsecond"));
  });

  it("takes back only its own part when one of them turns out to have arrived", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "first");
    controller.sendInput("s-1", "second");
    engine.comeBack();
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("first\n\nsecond"));

    engine.fire(userMessage("s-1", 3, "first"));

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("second");
  });

  it("does not clear a newer notice when an older send is confirmed late", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "yes");
    const [first] = engine.sent.filter((c) => c.type === "session.input") as { clientMsgId: string }[];
    engine.comeBack();
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));

    // The reader sends it again by hand, and that one is lost too.
    store.getState().setSendFailure("s-1");
    controller.sendInput("s-1", "yes");
    engine.comeBack();
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));

    engine.fire({ type: "session.inputAccepted", sessionId: "s-1", clientMsgId: first!.clientMsgId });

    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes");
  });

  it("keeps the mentions, so sending it again mentions the same people", async () => {
    const { store, engine, controller } = await ready();
    const ada = { userId: "u-ada", name: "Ada" } as never;
    controller.sendInput("s-1", "@Ada look", [ada]);
    engine.comeBack();

    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draftMentions).toEqual([ada]));
  });

  it("withdraws its notice when the confirmation arrives late", async () => {
    const { store, engine, controller } = await ready();
    controller.sendInput("s-1", "run the migration");
    engine.die();
    await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("run the migration"));

    engine.fire(userMessage("s-1", 3, "run the migration"));

    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });
  /*
    A daemon that echoes `clientMsgId` on `user_message` (#1503). The two cases below are the ones
    text matching could not settle: an identical message that is *not* the lost one arrives after the
    reconnect, newer than the lost one's send, and used to vouch for it.
  */
  describe("against a daemon that names the send", () => {
    const echo = (seq: number, text: string, clientMsgId: string): DaemonEventMsg => {
      const event = userMessage("s-1", seq, text);
      (event as { event: { data: Record<string, unknown> } }).event.data.clientMsgId = clientMsgId;
      return event;
    };
    const ids = (engine: { sent: unknown[] }) =>
      (engine.sent as { type: string; clientMsgId: string }[]).filter((c) => c.type === "session.input").map((c) => c.clientMsgId);

    it("does not let an accepted message whose notice was dismissed vouch for an identical one that was lost", async () => {
      const { store, engine, controller } = await ready();
      controller.sendInput("s-1", "yes"); // arrives, but its answer is lost in the drop
      engine.comeBack();
      await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
      store.getState().setSendFailure("s-1"); // the reader dismisses the notice

      controller.sendInput("s-1", "yes"); // and this one is really lost
      const [first] = ids(engine);
      engine.comeBack();
      engine.fire(echo(3, "yes", first!)); // the replay carries the first one's echo

      await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
    });

    it("does not let an older queued copy draining after the reconnect vouch for one that was lost", async () => {
      const { store, engine, controller } = await ready();
      engine.fire({
        type: "queue.state",
        sessionId: "s-1",
        entries: [{ id: "q-1", userId: "u-me", name: "Me", text: "yes", at: "2026-10-26T10:00:00Z" }],
      } as DaemonEventMsg); // queued before this send, by an earlier send of ours
      controller.sendInput("s-1", "yes");

      engine.comeBack();
      engine.fire({ type: "queue.state", sessionId: "s-1", entries: [] } as DaemonEventMsg);
      engine.fire(echo(3, "yes", "u-me-older-1")); // the queued copy drains

      await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
    });

    it("confirms the send it names, even after its notice went up", async () => {
      // Told apart by their mentions, which the notice keeps per part: by text and order the first
      // part would be taken, by id the second is.
      const ada = { userId: "u-ada", name: "Ada" } as never;
      const bob = { userId: "u-bob", name: "Bob" } as never;
      const { store, engine, controller } = await ready();
      controller.sendInput("s-1", "first", [ada]);
      controller.sendInput("s-1", "first", [bob]);
      const [, second] = ids(engine);
      engine.comeBack();
      await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("first\n\nfirst"));

      engine.fire(echo(3, "first", second!));

      expect(store.getState().sendFailures.get("s-1")?.draft).toBe("first");
      expect(store.getState().sendFailures.get("s-1")?.draftMentions).toEqual([ada]);
    });

    it("does not let a queued identical send confirm one that was lost before it", async () => {
      const { store, engine, controller } = await ready();
      controller.sendInput("s-1", "yes"); // lost
      controller.sendInput("s-1", "yes"); // arrives, and waits behind a busy turn
      const [, second] = ids(engine);
      engine.fire({
        type: "queue.state",
        sessionId: "s-1",
        entries: [{ id: "q-1", userId: "u-me", name: "Me", text: "yes", at: "2026-10-26T10:00:00Z", clientMsgId: second }],
      } as DaemonEventMsg);

      engine.comeBack();
      engine.fire({ type: "queue.state", sessionId: "s-1", entries: [] } as DaemonEventMsg);
      engine.fire(echo(3, "yes", second!)); // it drains

      await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("yes"));
    });

    it("confirms by id an echo whose text the daemon reports differently", async () => {
      const { store, engine, controller } = await ready();
      controller.sendInput("s-1", "run it");
      const [sent] = ids(engine);
      engine.comeBack();
      engine.fire(echo(3, "run it ", sent!));
      await wait(GRACE * 3);

      expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
    });
  });

  describe("against an older daemon that sends no id", () => {
    it("still confirms a send by its text", async () => {
      const { store, engine, controller } = await ready();
      controller.sendInput("s-1", "run the migration");
      engine.comeBack();
      engine.fire(userMessage("s-1", 3, "run the migration")); // no `clientMsgId`
      await wait(GRACE * 3);

      expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
    });

    it("still reports a send the replay does not show", async () => {
      const { store, engine, controller } = await ready();
      controller.sendInput("s-1", "first");
      controller.sendInput("s-1", "second");
      engine.comeBack();
      engine.fire(userMessage("s-1", 3, "first"));

      await vi.waitFor(() => expect(store.getState().sendFailures.get("s-1")?.draft).toBe("second"));
    });
  });
});

/**
 * The socket a restart kills takes the questions on it with it.
 *
 * A daemon restart - a rebuild, an update, the Start button - closes the connection with reads in
 * flight that the daemon never saw. Nothing settled them, so each waited out its own ten-second
 * deadline: opening a conversation after a restart showed nothing for ten seconds, every time. The
 * reconnect redials, and the caller that still wants an answer asks again on the new connection.
 * Only the reads: a write may already have landed, so it keeps its deadline and its ambiguity.
 */
/**
 * The backoff is for a daemon nobody is waiting on.
 *
 * After a restart the app doubles its wait from a second to thirty, so it can be sixteen seconds
 * into a wait while the daemon has been up since the second one. A reader opening a conversation
 * then sat on a dead connection until the timer fired — measured at 10.5 s and 17.7 s to show any
 * text, against 0.7 s for the same click on a live socket. The click is the signal.
 */
describe("controller reconnect: a reader cuts the backoff short", () => {
  /** A wait long enough that no test can reach it by itself. */
  const SLOW = { baseMs: 60_000, maxMs: 60_000 };

  it("dialling again as soon as a conversation is opened during the wait", async () => {
    const { engine, controller } = setup(SLOW);
    await controller.connect();
    expect(engine.connectCalls).toBe(1);
    engine.die("daemon restarted");
    // The 60 s timer is armed; nothing will reach it while this test runs.
    controller.openSession("s-1");
    await vi.waitFor(() => expect(engine.connectCalls).toBe(2));
  });

  it("leaves a live connection alone", async () => {
    const { engine, controller } = setup(SLOW);
    await controller.connect();
    controller.openSession("s-1");
    // Opening a conversation on a working socket attaches; it does not redial.
    expect(engine.connectCalls).toBe(1);
    expect(engine.sent.some((c) => c.type === "session.attach")).toBe(true);
  });
});

describe("controller reconnect: reads in flight when the socket goes", () => {
  /** Connected, with one known session, so a read has a machine to go to. */
  const ready = async () => {
    const ctx = setup();
    await ctx.controller.connect();
    ctx.engine.fire(listResult("s-1"));
    return ctx;
  };

  it("fails a round history read instead of waiting out its deadline", async () => {
    const { engine, controller } = await ready();
    const pending = controller.readSessionRounds!("s-1");
    // Nothing has answered it, and the socket goes.
    engine.die("daemon restarted");
    await expect(pending).rejects.toThrow(/connection went away/);
  });

  it("fails a session history read the same way", async () => {
    const { engine, controller } = await ready();
    const pending = controller.readSessionHistory!("s-1", undefined, 1_000_000);
    engine.die("daemon restarted");
    await expect(pending).rejects.toThrow(/connection went away/);
  });
});

/**
 * One click attached a conversation three times (four in development): the row's `openSession`,
 * the panel mounting, and the active-tab mirror calling `openSession` again. With nothing held yet
 * each asked for the whole replay ring, so the daemon serialized it - and the page parsed it -
 * three times on the way to the first paint. An attach is a subscription of the connection; the
 * second one bought nothing but its replay.
 */
describe("controller: one attach per session per connection", () => {
  const attaches = (engine: ReturnType<typeof setup>["engine"], sessionId: string) =>
    engine.sent.filter((c) => c.type === "session.attach" && c.sessionId === sessionId).length;

  it("sends one attach for the row, the panel and the tab mirror together", async () => {
    const { engine, controller } = setup();
    await controller.connect();
    engine.fire(listResult("s-1"));
    controller.openSession("s-1"); // the row
    controller.attach("s-1"); // the panel mounting
    controller.openSession("s-1"); // the active-tab mirror
    expect(attaches(engine, "s-1")).toBe(1);
  });

  /**
   * Coalesced per burst, not per connection. `send` reporting true means a transport took the frame,
   * not that the daemon subscribed - so a reader coming back later must still attach, which is what
   * recovers an attach that was accepted and then went nowhere.
   */
  it("attaches again when the conversation is opened after the burst", async () => {
    const { engine, controller } = setup();
    await controller.connect();
    engine.fire(listResult("s-1"));
    const now = vi.spyOn(performance, "now").mockReturnValue(1_000_000);
    try {
      controller.openSession("s-1");
      controller.attach("s-1");
      expect(attaches(engine, "s-1")).toBe(1);
      now.mockReturnValue(1_000_000 + 5_000);
      controller.openSession("s-1");
      expect(attaches(engine, "s-1")).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it("attaches again once the last panel has detached", async () => {
    const { engine, controller } = setup();
    await controller.connect();
    engine.fire(listResult("s-1"));
    controller.attach("s-1");
    controller.detach("s-1");
    controller.openSession("s-1");
    expect(attaches(engine, "s-1")).toBe(2);
  });

  it("attaches again on the next connection after the socket goes", async () => {
    const { engine, controller } = setup();
    await controller.connect();
    engine.fire(listResult("s-1"));
    controller.attach("s-1");
    engine.die("daemon restarted");
    await vi.waitFor(() => expect(engine.connectCalls).toBe(2));
    engine.fire(listResult("s-1"));
    await vi.waitFor(() => expect(attaches(engine, "s-1")).toBe(2));
  });
});
