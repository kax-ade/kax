import { describe, it, expect } from "vitest";
import type { ClientSocket } from "@cadre/transport/client";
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
  });
});
