import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionHost } from "./host.js";
import { TransportServer } from "./server.js";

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

let server: TransportServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

function openClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

const INPUT: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" };
const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "ok" } } };

describe("TransportServer", () => {
  it("routes a decoded client frame to host.handle", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const ws = await openClient(server.port);
    ws.send(JSON.stringify(INPUT));
    await waitFor(() => host.received.length === 1);
    expect(host.received[0]).toEqual(INPUT);
    ws.close();
  });

  it("broadcasts host events to connected clients", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const ws = await openClient(server.port);
    const got: string[] = [];
    ws.on("message", (data) => got.push(data.toString()));
    host.emit(EVENT);
    await waitFor(() => got.length === 1);
    expect(JSON.parse(got[0])).toEqual(EVENT);
    ws.close();
  });

  it("drops malformed frames without crashing", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const ws = await openClient(server.port);
    ws.send("{garbage");
    ws.send(JSON.stringify({ type: "nope" }));
    ws.send(JSON.stringify(INPUT));
    await waitFor(() => host.received.length === 1);
    expect(host.received).toEqual([INPUT]);
    ws.close();
  });
});
