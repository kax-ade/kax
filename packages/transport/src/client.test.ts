import { describe, it, expect } from "vitest";
import type { DaemonEventMsg } from "@cadre/protocol";
import { TransportClient, type ClientSocket } from "./client.js";

// In-memory fake socket implementing the ClientSocket contract.
function fakeSocket() {
  const listeners: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
  const sent: string[] = [];
  let closed = false;
  const socket: ClientSocket = {
    send(data) { sent.push(data); },
    close() { closed = true; emit("close", {}); },
    addEventListener(type, listener) { (listeners[type] ??= []).push(listener); },
  };
  function emit(type: string, ev: { data?: unknown }) {
    for (const l of listeners[type] ?? []) l(ev);
  }
  return { socket, sent, emit, isClosed: () => closed };
}

const EVENT: DaemonEventMsg = { type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z", event: { kind: "assistant_text", data: { text: "hi" } } };

describe("TransportClient", () => {
  it("resolves connect() on open and encodes sent commands", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    client.send({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" });
    expect(JSON.parse(fake.sent[0])).toEqual({ type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1" });
  });

  it("rejects connect() when the socket errors before opening", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("error", {});
    await expect(connected).rejects.toThrow("websocket connection error");
  });

  it("dispatches decoded daemon events to handlers and respects unsubscribe", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const got: DaemonEventMsg[] = [];
    const unsubscribe = client.onEvent((e) => got.push(e));
    fake.emit("message", { data: JSON.stringify(EVENT) });
    expect(got).toEqual([EVENT]);
    unsubscribe();
    fake.emit("message", { data: JSON.stringify(EVENT) });
    expect(got).toEqual([EVENT]); // no second delivery
  });

  it("ignores malformed inbound frames", async () => {
    const fake = fakeSocket();
    const client = new TransportClient("ws://x", { socketFactory: () => fake.socket });
    const connected = client.connect();
    fake.emit("open", {});
    await connected;
    const got: DaemonEventMsg[] = [];
    client.onEvent((e) => got.push(e));
    fake.emit("message", { data: "{garbage" });
    fake.emit("message", { data: JSON.stringify({ type: "nope" }) });
    expect(got).toEqual([]);
  });
});
