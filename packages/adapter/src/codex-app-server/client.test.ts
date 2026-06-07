import { describe, it, expect } from "vitest";
import { AsyncEventQueue } from "../internal/queue.js";
import { JsonRpcClient } from "./client.js";
import type { JsonRpcMessage } from "./protocol.js";

function makeTransport() {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  const sent: JsonRpcMessage[] = [];
  return {
    incoming,
    sent,
    transport: {
      send: (m: JsonRpcMessage) => { sent.push(m); },
      messages: incoming as AsyncIterable<JsonRpcMessage>,
    },
  };
}

describe("JsonRpcClient", () => {
  it("resolves a request when a matching response arrives", async () => {
    const { incoming, sent, transport } = makeTransport();
    const client = new JsonRpcClient(transport);
    client.start();
    const p = client.request("initialize", { clientInfo: {} });
    const id = (sent[0] as any).id as number;
    incoming.push({ jsonrpc: "2.0", id, result: { ok: true } });
    await expect(p).resolves.toEqual({ ok: true });
  });

  it("rejects a request when an error response arrives", async () => {
    const { incoming, sent, transport } = makeTransport();
    const client = new JsonRpcClient(transport);
    client.start();
    const p = client.request("initialize");
    const id = (sent[0] as any).id as number;
    incoming.push({ jsonrpc: "2.0", id, error: { code: -1, message: "bad" } });
    await expect(p).rejects.toThrow("bad");
  });

  it("routes notifications and server requests to handlers", async () => {
    const { incoming, sent, transport } = makeTransport();
    const notifications: JsonRpcMessage[] = [];
    const serverRequests: JsonRpcMessage[] = [];
    const client = new JsonRpcClient(transport, {
      onNotification: (m) => notifications.push(m),
      onServerRequest: (m) => serverRequests.push(m),
    });
    client.start();
    incoming.push({ jsonrpc: "2.0", method: "turn/completed", params: {} });
    incoming.push({ jsonrpc: "2.0", id: 99, method: "execCommandApproval", params: { command: "ls" } });
    await new Promise((r) => setTimeout(r, 0));
    expect(notifications).toHaveLength(1);
    expect((serverRequests[0] as any).method).toBe("execCommandApproval");
  });

  it("respond() sends a result keyed to a server-request id", () => {
    const { sent, transport } = makeTransport();
    const client = new JsonRpcClient(transport);
    client.respond(99, { decision: "approved" });
    expect(sent[0]).toEqual({ jsonrpc: "2.0", id: 99, result: { decision: "approved" } });
  });
});
