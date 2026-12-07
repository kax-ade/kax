import { describe, it, expect } from "vitest";
import { BinaryEnvelope, BinaryFrameHeader } from "./binary.js";
import { PTY_SNAPSHOT_BINARY_TYPE, ptyStreamRequestId } from "./pty.js";
import { SHELL_SNAPSHOT_BINARY_TYPE, shellStreamRequestId } from "./shell.js";
import { ClientCommand } from "./commands.js";
import { decodeClientCommand, decodeDaemonEvent } from "./envelope.js";

describe("BinaryFrameHeader", () => {
  it("requires a type and a requestId and nothing else", () => {
    expect(BinaryFrameHeader.safeParse({ type: "fs.readFile.chunk", requestId: "r-1" }).success).toBe(true);
    expect(BinaryFrameHeader.safeParse({ requestId: "r-1" }).success).toBe(false);
    expect(BinaryFrameHeader.safeParse({ type: "x" }).success).toBe(false);
  });

  it("carries the optional routing and chunking fields", () => {
    const parsed = BinaryFrameHeader.parse({
      type: "fs.readFile.chunk", requestId: "r-1", machineId: "m-1", sessionId: "s-1",
      seq: 3, final: true, contentType: "application/octet-stream",
    });
    expect(parsed).toMatchObject({ machineId: "m-1", sessionId: "s-1", seq: 3, final: true });
  });

  it("rejects a negative or fractional seq", () => {
    expect(BinaryFrameHeader.safeParse({ type: "x", requestId: "r", seq: -1 }).success).toBe(false);
    expect(BinaryFrameHeader.safeParse({ type: "x", requestId: "r", seq: 1.5 }).success).toBe(false);
  });

  it("carries a snapshot's geometry, which is what kept the snapshot on the base64 path", () => {
    // The header was closed with nowhere to put these, so the *largest* frame in a terminal channel
    // — a whole ring-load, where an output frame is one redraw — could not be sent as bytes.
    const parsed = BinaryFrameHeader.parse({
      type: PTY_SNAPSHOT_BINARY_TYPE, requestId: ptyStreamRequestId("s-1"), sessionId: "s-1",
      seq: 12, cols: 120, rows: 40, truncated: true,
    });
    expect(parsed).toMatchObject({ cols: 120, rows: 40, truncated: true, seq: 12 });
    // Absent is still valid: every other frame type has no geometry to declare.
    expect(BinaryFrameHeader.safeParse({ type: "fs.readFile.chunk", requestId: "r" }).success).toBe(true);
  });

  it("bounds the geometry, because a header is parsed before anything is authorized", () => {
    // Same ceiling as `TerminalAxis` and the shell's Cols/Rows. A renderer allocates a grid from
    // these, so an unbounded number is a caller choosing how much a client allocates.
    expect(BinaryFrameHeader.safeParse({ type: "x", requestId: "r", cols: 0 }).success).toBe(false);
    expect(BinaryFrameHeader.safeParse({ type: "x", requestId: "r", cols: 1001 }).success).toBe(false);
    expect(BinaryFrameHeader.safeParse({ type: "x", requestId: "r", rows: -1 }).success).toBe(false);
    expect(BinaryFrameHeader.safeParse({ type: "x", requestId: "r", rows: 24.5 }).success).toBe(false);
  });

  it("still refuses a sessionId on a shell frame, snapshot included", () => {
    // The invariant the snapshot type must inherit rather than re-state: `sessionId` is the relay's
    // routing scope and a shell has no session, so a shell snapshot naming one would be a sessionless
    // stream routed by somebody else's session membership.
    expect(BinaryFrameHeader.safeParse({
      type: SHELL_SNAPSHOT_BINARY_TYPE, requestId: shellStreamRequestId("t-1"), sessionId: "s-1",
      cols: 80, rows: 24,
    }).success).toBe(false);
    expect(BinaryFrameHeader.safeParse({
      type: SHELL_SNAPSHOT_BINARY_TYPE, requestId: shellStreamRequestId("t-1"), cols: 80, rows: 24,
    }).success).toBe(true);
  });
});

describe("BinaryEnvelope", () => {
  const envelope = { type: "binary.frame", header: { type: "fs.readFile.chunk", requestId: "r-1" }, payloadB64: "AQID" };

  it("decodes in both directions — it is one frame, not two", () => {
    expect(decodeClientCommand(envelope).success).toBe(true);
    expect(decodeDaemonEvent(envelope).success).toBe(true);
  });

  it("allows an empty payload", () => {
    expect(BinaryEnvelope.safeParse({ ...envelope, payloadB64: "" }).success).toBe(true);
  });

  it("is part of the client command union", () => {
    expect(ClientCommand.safeParse(envelope).success).toBe(true);
  });
});

describe("request.cancel / request.cancelled", () => {
  it("accepts a cancel with only a requestId", () => {
    expect(decodeClientCommand({ type: "request.cancel", requestId: "r-1" }).success).toBe(true);
  });

  it("acknowledges with an outcome", () => {
    expect(decodeDaemonEvent({ type: "request.cancelled", requestId: "r-1", outcome: "cancelled" }).success).toBe(true);
    expect(decodeDaemonEvent({ type: "request.cancelled", requestId: "r-1", outcome: "unknown" }).success).toBe(true);
    expect(decodeDaemonEvent({ type: "request.cancelled", requestId: "r-1", outcome: "maybe" }).success).toBe(false);
  });
});

describe("client.hello.protocolVersion", () => {
  it("is optional — an unversioned hello is still a valid hello", () => {
    const result = decodeClientCommand({ type: "client.hello", userId: "u-1", name: "u" });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "client.hello") {
      expect(result.data.protocolVersion).toBeUndefined();
    }
  });

  it("round-trips when present", () => {
    const result = decodeClientCommand({ type: "client.hello", userId: "u-1", name: "u", protocolVersion: "0.1.0" });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "client.hello") {
      expect(result.data.protocolVersion).toBe("0.1.0");
    }
  });

  it("round-trips supportedContributionKinds including future open string kinds (#1122)", () => {
    const result = decodeClientCommand({
      type: "client.hello",
      userId: "u-1",
      name: "u",
      protocolVersion: "0.1.2",
      supportedContributionKinds: ["editor", "panelView", "futureKind"],
    });
    expect(result.success).toBe(true);
    if (result.success && result.data.type === "client.hello") {
      expect(result.data.supportedContributionKinds).toEqual(["editor", "panelView", "futureKind"]);
    }
  });
});
