import { describe, it, expect } from "vitest";
import { decodeClientCommand, decodeDaemonEvent } from "./envelope.js";

describe("decodeClientCommand", () => {
  it("returns success for a valid command", () => {
    const r = decodeClientCommand({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
      clientMsgId: "c-1",
    });
    expect(r.success).toBe(true);
  });

  it("returns a failure result (does not throw) for junk", () => {
    const r = decodeClientCommand({ type: "bogus" });
    expect(r.success).toBe(false);
  });
});

describe("decodeDaemonEvent", () => {
  it("returns success for a valid event", () => {
    const r = decodeDaemonEvent({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-07T10:00:00Z",
      event: { kind: "status", data: {} },
    });
    expect(r.success).toBe(true);
  });
});
