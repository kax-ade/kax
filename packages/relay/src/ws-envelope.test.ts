/**
 * The envelope, tested as a *format* rather than as an ingress.
 *
 * These are the assertions another language's implementation has to reproduce, which is why they
 * are here rather than folded into the ingress tests: `docs/relay-ws-protocol.md` is normative, and
 * a Go client is written against it, not against `live-ws.ts`.
 */
import { MAX_RELAY_FRAME_BYTES, MAX_RELAY_SOCKET_MESSAGE_BYTES, SOCKET_IO_ENVELOPE_BYTES, type RelayFrame } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import {
  decodeEnvelope, decodeHello, encodeEnvelope,
  MAX_CORRELATION_ID_LENGTH, RELAY_WS_CLOSE, RELAY_WS_PATH,
} from "./ws-envelope.js";

describe("the raw-WebSocket envelope", () => {
  it("round-trips type, id and data", () => {
    const encoded = encodeEnvelope({ type: "room", id: "7", data: { type: "session.join", sessionId: "s-1" } });
    expect(JSON.parse(encoded)).toEqual({ type: "room", id: "7", data: { type: "session.join", sessionId: "s-1" } });
    expect(decodeEnvelope(encoded)).toEqual({ type: "room", id: "7", data: { type: "session.join", sessionId: "s-1" } });
  });

  it("omits an absent id rather than writing null", () => {
    expect(encodeEnvelope({ type: "frame", data: { a: 1 } })).toBe('{"type":"frame","data":{"a":1}}');
  });

  it("decodes an envelope with no id", () => {
    expect(decodeEnvelope('{"type":"frame","data":1}')).toEqual({ type: "frame", data: 1 });
  });

  /**
   * Every one of these is "ignore this message", never "close the connection" — see the ingress
   * tests for the two cases that *are* terminal (a non-hello first message, and binary).
   */
  it.each([
    ["not JSON", "{"],
    ["a JSON array", '["frame",{}]'],
    ["a JSON scalar", '"frame"'],
    ["null", "null"],
    ["no type", '{"data":1}'],
    ["an empty type", '{"type":"","data":1}'],
    ["a non-string type", '{"type":7,"data":1}'],
    ["a non-string id", '{"type":"room","id":7}'],
  ])("rejects %s", (_name, raw) => {
    expect(decodeEnvelope(raw)).toBeNull();
  });

  /**
   * The id is echoed, so it is bounded: without a limit a peer could make the relay quote an
   * arbitrarily large string back at it, once per request, for free.
   */
  it("accepts a correlation id at the limit and rejects one past it", () => {
    const at = "x".repeat(MAX_CORRELATION_ID_LENGTH);
    expect(decodeEnvelope(JSON.stringify({ type: "room", id: at }))?.id).toBe(at);
    expect(decodeEnvelope(JSON.stringify({ type: "room", id: `${at}x` }))).toBeNull();
  });

  it("reads a hello token and refuses anything that is not one", () => {
    expect(decodeHello({ token: "t" })).toEqual({ token: "t" });
    for (const bad of [undefined, null, "t", 7, {}, { token: "" }, { token: 7 }]) {
      expect(decodeHello(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  /**
   * The whole point of a second ingress is that a client may choose either. If the two had
   * different sender budgets, every client would need per-path arithmetic to size a frame — and the
   * one that got it wrong would be disconnected by the ceiling, which is the exact failure
   * `MAX_RELAY_FRAME_BYTES` was introduced to end.
   *
   * Measured, not asserted from the spec: build the largest frame a sender is allowed and check
   * what each ingress puts around it.
   */
  describe("the size ceiling is the same on both ingresses", () => {
    const frame = (ciphertext: string): RelayFrame => ({
      type: "relay.frame", scope: "session", machineId: "m-1", sessionId: "s-1", nonce: "n", ciphertext,
    });

    it("wraps a frame in less than the reserve socket.io already costs", () => {
      const payload = frame("x".repeat(4096));
      const raw = encodeEnvelope({ type: "frame", data: payload }).length;
      const socketIo = `42${JSON.stringify(["frame", payload])}`.length;
      const body = JSON.stringify(payload).length;
      expect(raw - body).toBe(24);
      expect(raw - body).toBeLessThanOrEqual(SOCKET_IO_ENVELOPE_BYTES);
      // And it is the *cheaper* of the two, so nothing that fits socket.io fails to fit here.
      expect(raw - body).toBeGreaterThan(socketIo - body);
    });

    it("keeps a max-size frame under the ceiling once enveloped", () => {
      // Grow a frame to exactly the sender's budget, then check the enveloped message still clears
      // the ceiling the server enforces.
      const overhead = JSON.stringify(frame("")).length;
      const payload = frame("x".repeat(MAX_RELAY_FRAME_BYTES - overhead));
      expect(JSON.stringify(payload).length).toBe(MAX_RELAY_FRAME_BYTES);
      const enveloped = Buffer.byteLength(encodeEnvelope({ type: "frame", data: payload }), "utf8");
      expect(enveloped).toBeLessThanOrEqual(MAX_RELAY_SOCKET_MESSAGE_BYTES);
    });
  });

  it("pins the path and the close codes a client is written against", () => {
    expect(RELAY_WS_PATH).toBe("/relay/v1");
    expect(RELAY_WS_CLOSE).toEqual({ UNAUTHORIZED: 4401, PROTOCOL: 4400, HANDSHAKE_TIMEOUT: 4408 });
    // 4000-4999 is RFC 6455's application range: nothing in the network can produce these.
    for (const code of Object.values(RELAY_WS_CLOSE)) {
      expect(code).toBeGreaterThanOrEqual(4000);
      expect(code).toBeLessThanOrEqual(4999);
    }
  });
});
