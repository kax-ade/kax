import { describe, it, expect } from "vitest";
import { BinaryEnvelope, BinaryFrameHeader } from "./binary.js";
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
});
