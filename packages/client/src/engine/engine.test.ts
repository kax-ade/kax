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

  closed = false;

  connect: () => Promise<void> = async () => {};
  send(): void {}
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
});
