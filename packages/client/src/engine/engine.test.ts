import { describe, it, expect } from "vitest";
import type { ClientSocket, SessionTransport, TransportInfo } from "@cadre/transport/client";
import type { BinaryFrameHeaderMsg, ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { createEngine } from "./engine.js";

// A controllable fake socket implementing the transport's ClientSocket interface.
function makeFakeSocket() {
  const listeners: Record<string, Array<(ev: { data?: unknown }) => void>> = {};
  const sent: string[] = [];
  const socket: ClientSocket = {
    send: (d) => sent.push(d),
    close: () => fire("close", {}),
    addEventListener: (type, listener) => {
      (listeners[type] ??= []).push(listener);
    },
    readyState: 1,
  };
  function fire(type: string, ev: { data?: unknown }) {
    for (const l of listeners[type] ?? []) l(ev);
  }
  return { socket, sent, fire };
}

class FakeTransport implements SessionTransport {
  constructor(private readonly info: TransportInfo) {}

  async connect(): Promise<void> {}
  send(): void {}
  onEvent(): () => void {
    return () => {};
  }
  async close(): Promise<void> {}
  transportInfo(): TransportInfo {
    return this.info;
  }
}

/** A transport a test can make speak *after* it has been replaced. */
class ReplayableTransport implements SessionTransport {
  private readonly events = new Set<(event: DaemonEventMsg) => void>();
  private readonly binaries = new Set<(frame: { header: BinaryFrameHeaderMsg; payload: Uint8Array }) => void>();
  private readonly closes = new Set<(info: { reason?: string }) => void>();

  closed = false;
  readonly sent: ClientCommandMsg[] = [];

  connect: () => Promise<void> = async () => {};
  send(command: ClientCommandMsg): void {
    this.sent.push(command);
  }
  /**
   * When set, unsubscribing does nothing - the shape of a transport that still delivers a callback
   * queued before release. Without it the engine's `detach()` alone makes a superseded transport
   * silent, so a test of the generation guard would pass whether or not the guard exists.
   *
   * Only `onClose` honours it, and that is why only the close guard is under test: no transport
   * here can deliver a late *event* or *binary* frame, so those two generation checks can both be
   * deleted with the whole suite still green (measured). They are kept as defence in depth and the
   * redundancy is stated where they live, in `engine.ts` beside `let generation` - a fact on the
   * record rather than a gap, the same way `syncDriver.ts` states its own.
   */
  lazyUnsubscribe = false;

  onClose(handler: (info: { reason?: string }) => void): () => void {
    this.closes.add(handler);
    return () => { if (!this.lazyUnsubscribe) this.closes.delete(handler); };
  }
  private readonly reconnects = new Set<() => void>();
  resumeCalls = 0;
  onReconnect(handler: () => void): () => void {
    this.reconnects.add(handler);
    return () => { if (!this.lazyUnsubscribe) this.reconnects.delete(handler); };
  }
  resume(): void {
    this.resumeCalls += 1;
  }
  /** The socket dropped and redialled by itself. */
  comeBack(): void {
    for (const handler of [...this.reconnects]) handler();
  }
  /** The socket went away on its own - nobody called `close()`. */
  die(reason = "the daemon connection closed"): void {
    for (const handler of [...this.closes]) handler({ reason });
  }
  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.events.add(handler);
    return () => this.events.delete(handler);
  }
  onBinary(handler: (frame: { header: BinaryFrameHeaderMsg; payload: Uint8Array }) => void): () => void {
    this.binaries.add(handler);
    return () => this.binaries.delete(handler);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  emit(event: DaemonEventMsg): void {
    for (const handler of [...this.events]) handler(event);
  }
  emitBinary(bytes: number): void {
    const frame = { header: { type: "fs.read.chunk", requestId: "r" } as BinaryFrameHeaderMsg, payload: new Uint8Array(bytes) };
    for (const handler of [...this.binaries]) handler(frame);
  }
}

class LegacyTransport implements SessionTransport {
  async connect(): Promise<void> {}
  send(): void {}
  onEvent(): () => void {
    return () => {};
  }
  async close(): Promise<void> {}
}

describe("createEngine", () => {
  it("connects, sends commands, and dispatches decoded events", async () => {
    const fake = makeFakeSocket();
    const engine = createEngine({ socketFactory: () => fake.socket });

    const got: DaemonEventMsg[] = [];
    engine.onEvent((e) => got.push(e));

    const connecting = engine.connect("ws://x");
    fake.fire("open", {});
    await connecting;
    expect(engine.status()).toBe("connected");

    const cmd: ClientCommandMsg = { type: "session.list" };
    engine.send(cmd);
    expect(fake.sent).toContain(JSON.stringify(cmd));

    fake.fire("message", { data: JSON.stringify({ type: "session.list.result", sessions: [] }) });
    expect(got).toEqual([{ type: "session.list.result", sessions: [] }]);
  });

  it("starts in the disconnected state", () => {
    const fake = makeFakeSocket();
    const engine = createEngine({ socketFactory: () => fake.socket });
    expect(engine.status()).toBe("disconnected");
    expect(engine.transportInfo()).toBeUndefined();
  });

  it("rolls back to disconnected and rethrows when connect errors", async () => {
    const fake = makeFakeSocket();
    const engine = createEngine({ socketFactory: () => fake.socket });
    const connecting = engine.connect("ws://x");
    fake.fire("error", {});
    await expect(connecting).rejects.toThrow();
    expect(engine.status()).toBe("disconnected");
  });

  it("disconnect closes the client and resets to disconnected", async () => {
    const fake = makeFakeSocket();
    const engine = createEngine({ socketFactory: () => fake.socket });
    const connecting = engine.connect("ws://x");
    fake.fire("open", {});
    await connecting;
    await engine.disconnect();
    expect(engine.status()).toBe("disconnected");
    expect(engine.transportInfo()).toBeUndefined();
  });

  it("does not clear a replacement transport when the old close finishes", async () => {
    const engine = createEngine();
    const first = new ReplayableTransport();
    const second = new ReplayableTransport();
    let finishClose!: () => void;
    first.close = () => new Promise<void>((resolve) => { finishClose = resolve; });

    await engine.connectWith(first);
    const closing = engine.disconnect();
    expect(engine.status()).toBe("disconnected");
    await engine.connectWith(second);
    finishClose();
    await closing;
    expect(engine.status()).toBe("connected");
    expect(engine.send({ type: "session.list" })).toBe(true);
  });

  it("drops a replaced transport's subscriptions, so its late events reach nobody", async () => {
    // `connectWith` used to install handlers and discard the unsubscribe functions. A socket that
    // is closing still delivers what it had queued, and a relay client still finishes a decrypt in
    // flight - so an event from the connection the user just left would arrive as if it described
    // the one they are now on.
    const first = new ReplayableTransport();
    const second = new ReplayableTransport();
    const engine = createEngine();
    const got: DaemonEventMsg[] = [];
    const frames: number[] = [];
    engine.onEvent((e) => got.push(e));
    engine.onBinary((f) => frames.push(f.payload.byteLength));

    await engine.connectWith(first);
    await engine.connectWith(second);

    first.emit({ type: "session.list.result", sessions: [] });
    first.emitBinary(7);
    expect(got).toEqual([]);
    expect(frames).toEqual([]);

    second.emit({ type: "session.list.result", sessions: [] });
    second.emitBinary(3);
    expect(got).toHaveLength(1);
    expect(frames).toEqual([3]);
  });

  it("announces every connection-state change, so in-flight work learns the socket went away", async () => {
    const engine = createEngine();
    const seen: string[] = [];
    engine.onStatusChange?.((status) => seen.push(status));

    await engine.connectWith(new FakeTransport({ mode: "direct" }));
    await engine.connectWith(new FakeTransport({ mode: "relay" }));
    await engine.disconnect();

    expect(seen).toEqual(["connecting", "connected", "connecting", "connected", "disconnected"]);
  });

  it("announces a replacement even when the state string does not change, and closes the old socket", async () => {
    // A second attempt started while the first is still dialling leaves the status at "connecting".
    // A de-duplicated notification would tell nobody that the connection everything in flight was
    // sent on has been abandoned - which is the hang the status subscription exists to prevent.
    const first = new ReplayableTransport();
    let letFirstConnect: (() => void) | undefined;
    first.connect = () => new Promise<void>((resolve) => { letFirstConnect = resolve; });
    const engine = createEngine();
    const seen: string[] = [];
    engine.onStatusChange?.((status) => seen.push(status));

    const dialling = engine.connectWith(first);
    expect(seen).toEqual(["connecting"]);
    await engine.connectWith(new FakeTransport({ mode: "relay" }));
    expect(seen).toEqual(["connecting", "connecting", "connected"]);
    expect(first.closed).toBe(true); // the replaced socket does not stay open for the page's life

    letFirstConnect?.();
    await dialling;
    expect(engine.status()).toBe("connected"); // the loser does not overwrite the winner
  });

  it("lets go of a transport that failed to connect", async () => {
    const failing = new ReplayableTransport();
    failing.connect = () => Promise.reject(new Error("nope"));
    const engine = createEngine();
    const got: DaemonEventMsg[] = [];
    engine.onEvent((e) => got.push(e));

    await expect(engine.connectWith(failing)).rejects.toThrow(/nope/);
    expect(engine.status()).toBe("disconnected");
    expect(engine.transportInfo()).toBeUndefined();
    failing.emit({ type: "session.list.result", sessions: [] });
    expect(got).toEqual([]); // it is not the current transport, so it does not speak for one
  });

  it("passes through transport info from the active transport", async () => {
    const engine = createEngine();
    await engine.connectWith(new FakeTransport({ mode: "p2p", relayOnly: true }));

    expect(engine.transportInfo()).toEqual({ mode: "p2p", relayOnly: true });
  });

  it("returns undefined when the active transport does not expose transport info", async () => {
    const engine = createEngine();
    await engine.connectWith(new LegacyTransport());

    expect(engine.transportInfo()).toBeUndefined();
  });

  /**
   * The defect: the engine only ever changed status from `connectWith`/`disconnect`, so a daemon
   * that died left `status()` at "connected" - a green dot, a "Direct" badge and a Disconnect
   * button - while `send` dropped every command, including permission decisions, in silence.
   */
  describe("a connection that came back by itself", () => {
    it("is reported without a status change, and only for the current transport", async () => {
      const first = new ReplayableTransport();
      const engine = createEngine();
      const seen: string[] = [];
      let reconnects = 0;
      engine.onReconnect?.(() => { reconnects += 1; });
      await engine.connectWith(first);
      engine.onStatusChange?.((status) => seen.push(status));

      first.comeBack();
      expect(reconnects).toBe(1);
      expect(seen).toEqual([]); // the engine was connected throughout

      // Keeps delivering after release, so it is the engine's generation guard that has to drop it.
      first.lazyUnsubscribe = true;
      const second = new ReplayableTransport();
      await engine.connectWith(second);
      first.comeBack(); // a replaced transport no longer speaks for the engine
      expect(reconnects).toBe(1);
      second.comeBack();
      expect(reconnects).toBe(2);
    });

    it("hands resume to the current transport", async () => {
      const transport = new ReplayableTransport();
      const engine = createEngine();
      engine.resume?.(); // nothing connected yet: nothing to do, and no throw
      await engine.connectWith(transport);

      engine.resume?.();

      expect(transport.resumeCalls).toBe(1);
    });
  });

  describe("a connection lost under us", () => {
    it("announces disconnected when the transport closes itself", async () => {
      const transport = new ReplayableTransport();
      const engine = createEngine();
      const seen: string[] = [];
      engine.onStatusChange?.((status) => seen.push(status));

      await engine.connectWith(transport);
      expect(engine.status()).toBe("connected");

      transport.die("daemon exited");

      expect(seen).toEqual(["connecting", "connected", "disconnected"]);
      expect(engine.status()).toBe("disconnected");
      expect(engine.lastCloseReason?.()).toBe("daemon exited");
      // The transport is let go, so nothing keeps claiming a live mode for a dead socket.
      expect(engine.transportInfo()).toBeUndefined();
    });

    it("reports non-delivery instead of dropping what the user typed", async () => {
      const transport = new ReplayableTransport();
      const engine = createEngine();
      await engine.connectWith(transport);

      expect(engine.send({ type: "session.list" })).toBe(true);
      transport.die();
      expect(engine.send({ type: "permission.decision", sessionId: "s-1", requestId: "r-1", userId: "u-1", decision: "allow", scope: "once" })).toBe(false);

      // And it really did not go anywhere: the dead transport saw only the first command.
      expect(transport.sent.map((c) => c.type)).toEqual(["session.list"]);
    });

    it("reports non-delivery when the transport throws on send", async () => {
      // A real socket that has lost its connection throws rather than returning; the caller has a
      // message to account for either way.
      const transport = new ReplayableTransport();
      transport.send = () => { throw new Error("InvalidStateError"); };
      const engine = createEngine();
      await engine.connectWith(transport);

      expect(engine.send({ type: "session.list" })).toBe(false);
    });

    it("a superseded transport's close cannot demote the connection that replaced it", async () => {
      // `connectWith` closes the transport it replaces, and that close can land after the new one
      // is installed. Without the generation guard the app would go grey the moment it reconnected.
      const first = new ReplayableTransport();
      // Its unsubscribe does not retract a callback already queued, which is the case the
      // generation guard exists for - and the only one in which this test can fail.
      first.lazyUnsubscribe = true;
      const second = new ReplayableTransport();
      const engine = createEngine();
      const seen: string[] = [];
      engine.onStatusChange?.((status) => seen.push(status));

      await engine.connectWith(first);
      await engine.connectWith(second);
      first.die("the old socket finally closed");

      expect(seen).toEqual(["connecting", "connected", "connecting", "connected"]);
      expect(engine.status()).toBe("connected");
      expect(engine.send({ type: "session.list" })).toBe(true);
    });

    it("forgets the reason on a deliberate disconnect", async () => {
      // "The daemon closed the connection" and "you pressed Disconnect" are the same state and must
      // not read the same.
      const transport = new ReplayableTransport();
      const engine = createEngine();
      await engine.connectWith(transport);
      transport.die("daemon exited");
      expect(engine.lastCloseReason?.()).toBe("daemon exited");

      await engine.connectWith(new ReplayableTransport());
      await engine.disconnect();

      expect(engine.lastCloseReason?.()).toBeUndefined();
    });

    it("closes the transport it lets go, not just drops it", async () => {
      // A transport that reports a close is not necessarily finished: `MultiMachineTransport` says
      // so when its last machine leaves and would keep accepting new ones, so a pool nobody reads
      // from would come back to life beside the one the reconnect builds.
      const transport = new ReplayableTransport();
      const engine = createEngine();
      await engine.connectWith(transport);

      transport.die();

      expect(transport.closed).toBe(true);
    });

    it("still announces once for a transport that closes twice", async () => {
      const transport = new ReplayableTransport();
      const engine = createEngine();
      const seen: string[] = [];
      engine.onStatusChange?.((status) => seen.push(status));
      await engine.connectWith(transport);

      transport.die();
      transport.die();

      expect(seen.filter((status) => status === "disconnected")).toHaveLength(1);
    });
  });
});
