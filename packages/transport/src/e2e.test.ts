import { describe, it, expect, afterEach } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { type SessionHost, type ReplyContext, type CallerIdentity, TransportServer, TransportClient } from "./index.js";

async function waitFor(cond: () => boolean, ms = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

class FakeSessionHost implements SessionHost {
  readonly received: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg): void { this.received.push(command); }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  emit(event: DaemonEventMsg): void { for (const h of this.handlers) h(event); }
}

// `mentions: []` and `queueWhenBusy: false` because this is compared against the *decoded*
// command, and the schema defaults both.
const INPUT: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1", mentions: [], queueWhenBusy: false, steer: false };
const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "ok" } } };

let server: TransportServer | undefined;
const clients: TransportClient[] = [];
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients.length = 0;
  await server?.stop();
  server = undefined;
});

describe("transport end-to-end", () => {
  it("round-trips a command and broadcasts an event to two clients", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();

    const a = new TransportClient(`ws://127.0.0.1:${server.port}`);
    const b = new TransportClient(`ws://127.0.0.1:${server.port}`);
    clients.push(a, b);
    await a.connect();
    await b.connect();

    const gotA: DaemonEventMsg[] = [];
    const gotB: DaemonEventMsg[] = [];
    a.onEvent((e) => gotA.push(e));
    b.onEvent((e) => gotB.push(e));

    a.send(INPUT);
    await waitFor(() => host.received.length === 1);
    expect(host.received[0]).toEqual(INPUT);

    host.emit(EVENT);
    await waitFor(() => gotA.length === 1 && gotB.length === 1);
    expect(gotA[0]).toEqual(EVENT);
    expect(gotB[0]).toEqual(EVENT);
  });
});

class ReplyingHost implements SessionHost {
  readonly received: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg, ctx: ReplyContext): void {
    this.received.push(command);
    if (command.type === "session.list") {
      ctx.reply({ type: "session.list.result", sessions: [] });
    }
  }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
  emit(event: DaemonEventMsg): void { for (const h of this.handlers) h(event); }
}

describe("transport targeted reply", () => {
  it("session.list.result goes only to the requesting client", async () => {
    const host = new ReplyingHost();
    server = new TransportServer(host);
    await server.start();

    const a = new TransportClient(`ws://127.0.0.1:${server.port}`);
    const b = new TransportClient(`ws://127.0.0.1:${server.port}`);
    clients.push(a, b);
    await a.connect();
    await b.connect();

    const gotA: DaemonEventMsg[] = [];
    const gotB: DaemonEventMsg[] = [];
    a.onEvent((e) => gotA.push(e));
    b.onEvent((e) => gotB.push(e));

    a.send({ type: "session.list" });
    await waitFor(() => gotA.length === 1);
    await new Promise((r) => setTimeout(r, 30)); // give B a chance to (not) receive

    expect(gotA[0]).toEqual({ type: "session.list.result", sessions: [] });
    expect(gotB).toHaveLength(0);
  });
});

describe("transport identity + disconnect", () => {
  it("exposes client.hello identity on ctx and notifies onDisconnect on close", async () => {
    const seen: { identity?: CallerIdentity; connectionId?: string } = {};
    const disconnects: string[] = [];
    const host: SessionHost = {
      handle(command: ClientCommandMsg, ctx: ReplyContext) {
        if (command.type === "session.list") {
          seen.identity = ctx.identity;
          seen.connectionId = ctx.connectionId;
          ctx.reply({ type: "session.list.result", sessions: [] });
        }
      },
      onEvent() {
        return () => {};
      },
      onDisconnect(id: string) {
        disconnects.push(id);
      },
    };
    server = new TransportServer(host);
    await server.start();

    const a = new TransportClient(`ws://127.0.0.1:${server.port}`);
    clients.push(a);
    await a.connect();

    const got: DaemonEventMsg[] = [];
    a.onEvent((e) => got.push(e));

    a.send({ type: "client.hello", userId: "u-1", name: "Alice" });
    a.send({ type: "session.list" });
    await waitFor(() => got.length === 1);

    expect(seen.identity).toEqual({ userId: "u-1", name: "Alice" });
    expect(seen.connectionId).toBeTypeOf("string");

    await a.close();
    await waitFor(() => disconnects.length === 1);
    expect(disconnects[0]).toBe(seen.connectionId);
  });
});
