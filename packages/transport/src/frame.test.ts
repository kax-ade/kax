import { describe, it, expect } from "vitest";
import type { ClientCommandMsg } from "@cadre/protocol";
import { encodeFrame, decodeClientFrame, decodeDaemonFrame } from "./frame.js";

describe("frame codec", () => {
  it("round-trips a client command", () => {
    // `mentions` and `queueWhenBusy` are stated because the codec's own schema defaults them: this
    // fixture is compared against the *decoded* value, so it has to be the decoded shape.
    const cmd: ClientCommandMsg = {
      type: "session.input", sessionId: "s-1", userId: "u-1", text: "hi", clientMsgId: "c-1",
      mentions: [], queueWhenBusy: false,
    };
    const decoded = decodeClientFrame(encodeFrame(cmd));
    expect(decoded).toEqual(cmd);
  });

  it("round-trips a daemon event", () => {
    const event = {
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-08T10:00:00Z",
      event: { kind: "assistant_text", data: { text: "hi" } },
    } as const;
    const decoded = decodeDaemonFrame(encodeFrame(event));
    expect(decoded).toEqual(event);
  });

  it("returns null on invalid JSON", () => {
    expect(decodeClientFrame("{not json")).toBeNull();
    expect(decodeDaemonFrame("")).toBeNull();
  });

  it("returns null on schema-invalid payloads", () => {
    expect(decodeClientFrame(JSON.stringify({ type: "nope" }))).toBeNull();
    expect(decodeDaemonFrame(JSON.stringify({ type: "session.event", sessionId: "s" }))).toBeNull();
  });
});
