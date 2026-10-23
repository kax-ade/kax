import { describe, it, expect, afterEach } from "vitest";
import { WebSocket } from "ws";
import { PROTOCOL_MISMATCH_CLOSE_CODE, PROTOCOL_VERSION } from "@cadre/protocol";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import { TransportClient } from "./client.js";
import type { SessionHost, ReplyContext } from "./host.js";
import { TransportServer } from "./server.js";

class FakeSessionHost implements SessionHost {
  readonly received: ClientCommandMsg[] = [];
  readonly contexts: ReplyContext[] = [];
  private readonly handlers = new Set<(e: DaemonEventMsg) => void>();
  handle(command: ClientCommandMsg, ctx: ReplyContext): void {
    this.received.push(command);
    this.contexts.push(ctx);
  }
  onEvent(handler: (e: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
}

let server: TransportServer | undefined;
afterEach(async () => { await server?.stop(); server = undefined; });

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

interface RawClient {
  ws: WebSocket;
  events: DaemonEventMsg[];
  closed: { code?: number; reason?: string } | undefined;
}

function openRaw(port: number): Promise<RawClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const client: RawClient = { ws, events: [], closed: undefined };
    ws.on("message", (data) => {
      try { client.events.push(JSON.parse(String(data)) as DaemonEventMsg); } catch { /* not text */ }
    });
    ws.on("close", (code, reason) => { client.closed = { code, reason: reason.toString() }; });
    ws.once("open", () => resolve(client));
    ws.once("error", reject);
  });
}

const INPUT: ClientCommandMsg = { type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1", mentions: [], queueWhenBusy: false, steer: false };

describe("protocol version gate — direct WebSocket", () => {
  it("accepts a hello declaring the same version", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0" });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.1.0" }));
    client.ws.send(JSON.stringify(INPUT));

    await waitFor(() => host.received.length === 1);
    expect(client.closed).toBeUndefined();
    client.ws.close();
  });

  it("accepts a patch-level difference", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0" });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.1.9" }));
    client.ws.send(JSON.stringify(INPUT));

    await waitFor(() => host.received.length === 1);
    expect(client.closed).toBeUndefined();
    client.ws.close();
  });

  it("refuses a minor difference while 0.x, naming both versions and the remedy", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0" });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.2.0" }));
    client.ws.send(JSON.stringify(INPUT)); // must never be dispatched

    await waitFor(() => client.closed !== undefined);
    const mismatch = client.events.find((e) => e.type === "daemon.protocol.mismatch");
    expect(mismatch).toBeDefined();
    if (mismatch?.type !== "daemon.protocol.mismatch") throw new Error("unreachable");
    expect(mismatch.daemonVersion).toBe("0.1.0");
    expect(mismatch.clientVersion).toBe("0.2.0");
    expect(mismatch.reason).toContain("0.1.0");
    expect(mismatch.reason).toContain("0.2.0");
    expect(mismatch.hint).toMatch(/update both sides/);
    // Distinguishable from a network failure: a dropped connection never carries 4426.
    expect(client.closed?.code).toBe(PROTOCOL_MISMATCH_CLOSE_CODE);
    expect(client.closed?.reason).toContain("0.2.0");
    expect(host.received).toHaveLength(0);
  });

  it("keeps an unversioned hello working — the existing-client promise", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "9.9.9" }); // wildly different, and irrelevant
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u" }));
    client.ws.send(JSON.stringify(INPUT));

    await waitFor(() => host.received.length === 1);
    expect(client.closed).toBeUndefined();
    expect(client.events.some((e) => e.type === "daemon.protocol.mismatch")).toBe(false);
    client.ws.close();
  });

  it("can be configured to stop grandfathering, and then says which version is missing", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0", requireProtocolVersion: true });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u" }));

    await waitFor(() => client.closed !== undefined);
    expect(client.closed?.code).toBe(PROTOCOL_MISMATCH_CLOSE_CODE);
    const mismatch = client.events.find((e) => e.type === "daemon.protocol.mismatch");
    expect(mismatch).toBeDefined();
    if (mismatch?.type !== "daemon.protocol.mismatch") throw new Error("unreachable");
    expect(mismatch.clientVersion).toBe("(none declared)");
  });

  it("with grandfathering off, a client that never says hello is not dispatched either", async () => {
    // A gate you can walk around is not a gate: refusing an undeclared version in the hello, while
    // letting a caller that sends no hello straight through, would enforce nothing.
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0", requireProtocolVersion: true });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify(INPUT));
    await new Promise((r) => setTimeout(r, 150));
    expect(host.received).toHaveLength(0);

    // ...and a correctly versioned hello still opens the connection.
    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.1.0" }));
    client.ws.send(JSON.stringify(INPUT));
    await waitFor(() => host.received.length === 1);
    client.ws.close();
  });

  it("truncates the close reason to 123 UTF-8 bytes rather than 123 characters", async () => {
    // `clientVersion` is peer-supplied and lands in the close reason. A multibyte string sliced by
    // character would exceed RFC 6455's byte limit and make ws.close() throw out of the handler.
    const errors: Error[] = [];
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0", onError: (err) => errors.push(err) });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "🙈".repeat(120) }));

    await waitFor(() => client.closed !== undefined);
    expect(client.closed?.code).toBe(PROTOCOL_MISMATCH_CLOSE_CODE);
    expect(Buffer.byteLength(client.closed?.reason ?? "", "utf8")).toBeLessThanOrEqual(123);
    expect(errors).toHaveLength(0);
    // The full text is still available on the event, which has no such limit.
    const mismatch = client.events.find((e) => e.type === "daemon.protocol.mismatch");
    if (mismatch?.type !== "daemon.protocol.mismatch") throw new Error("unreachable");
    expect(mismatch.clientVersion).toBe("🙈".repeat(120)); // 480 UTF-8 bytes, untruncated
  });

  it("checks the token before the version, so a caller without the capability learns nothing", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0", requireToken: "secret" });
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.2.0", token: "wrong" }));

    await waitFor(() => client.closed !== undefined);
    expect(client.closed?.code).not.toBe(PROTOCOL_MISMATCH_CLOSE_CODE);
    expect(client.events.some((e) => e.type === "daemon.protocol.mismatch")).toBe(false);
  });

  it("defaults to the shipped PROTOCOL_VERSION when none is configured", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host);
    await server.start();
    const client = await openRaw(server.port);

    client.ws.send(JSON.stringify({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: PROTOCOL_VERSION }));
    client.ws.send(JSON.stringify(INPUT));

    await waitFor(() => host.received.length === 1);
    expect(client.closed).toBeUndefined();
    client.ws.close();
  });
});

describe("TransportClient sees a refusal as a refusal, not a network failure", () => {
  it("exposes the mismatch and does not report a connect error", async () => {
    const host = new FakeSessionHost();
    server = new TransportServer(host, { protocolVersion: "0.1.0" });
    await server.start();

    const client = new TransportClient(`ws://127.0.0.1:${server.port}`);
    const seen: DaemonEventMsg[] = [];
    client.onEvent((event) => seen.push(event));
    await client.connect(); // the TCP/WS connection itself succeeds — this is not a network failure
    client.send({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.2.0" });

    await waitFor(() => client.protocolMismatch !== undefined);
    expect(client.protocolMismatch?.daemonVersion).toBe("0.1.0");
    expect(client.protocolMismatch?.clientVersion).toBe("0.2.0");
    expect(seen.some((e) => e.type === "daemon.protocol.mismatch")).toBe(true);
    await client.close();
  });

  it("still reports a refusal when only the close code survives", async () => {
    // A client that receives the close but not the event — synthesised here by driving the close
    // listener directly — must still end up with a legible `protocolMismatch`.
    const listeners: Record<string, ((ev: { data?: unknown; code?: number; reason?: string }) => void)[]> = {};
    const socket = {
      readyState: 1,
      send() {},
      close() {},
      addEventListener(type: string, listener: (ev: { data?: unknown; code?: number; reason?: string }) => void) {
        (listeners[type] ??= []).push(listener);
      },
    };
    const client = new TransportClient("ws://x", { socketFactory: () => socket });
    const connecting = client.connect();
    for (const l of listeners["open"] ?? []) l({});
    await connecting;

    expect(client.protocolMismatch).toBeUndefined();
    for (const l of listeners["close"] ?? []) l({ code: PROTOCOL_MISMATCH_CLOSE_CODE, reason: "daemon speaks 0.1.0" });
    expect(client.protocolMismatch?.reason).toBe("daemon speaks 0.1.0");

    // An ordinary close is not a refusal.
    const other = new TransportClient("ws://x", { socketFactory: () => socket });
    const connecting2 = other.connect();
    for (const l of listeners["open"] ?? []) l({});
    await connecting2;
    for (const l of listeners["close"] ?? []) l({ code: 1006, reason: "" });
    expect(other.protocolMismatch).toBeUndefined();
  });
});
