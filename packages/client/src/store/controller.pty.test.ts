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

type TestEngine = Engine & { sent: ClientCommandMsg[]; fire(event: DaemonEventMsg): void };

function fakeEngine(): TestEngine {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  return {
    sent,
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send: (command) => { sent.push(command); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (handler) => { handlers.add(handler); return () => handlers.delete(handler); },
    status: () => "connected",
    transportInfo: () => undefined,
    fire: (event) => { for (const handler of [...handlers]) handler(event); },
  };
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

  it("keeps the bytes out of the store entirely (I4)", async () => {
    // Invariant I4: PTY bytes are a display channel and never enter the normalized log. A zustand
    // write per output chunk would also put a React render on every redraw of the agent's screen.
    const { store, engine, controller } = await connected();
    controller.ptyAttach("s-1", () => {});
    let notifications = 0;
    store.subscribe(() => { notifications += 1; });

    engine.fire(snapshot);
    engine.fire(chunk("s-1", 0));

    expect(store.getState().transcripts.get("s-1")).toBeUndefined();
    expect(notifications).toBe(0);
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

  it("asks for pty mode at the tier that admits it restarts the agent", async () => {
    // `acceptTier` is enforcement, not a label: the daemon computes the real tier and refuses anything
    // above what the caller consented to. `T0` here would have every request declined, and omitting
    // the size would leave the binding without one.
    const { engine, controller } = await connected();

    controller.enterPtyMode("s-1");

    expect(engine.sent).toContainEqual({
      type: "session.rebind",
      sessionId: "s-1",
      to: { mode: "pty", cols: 80, rows: 24 },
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
