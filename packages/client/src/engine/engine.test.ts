import { describe, it, expect } from "vitest";
import type { ClientSocket, SessionTransport, TransportInfo } from "@cadre/transport/client";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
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
