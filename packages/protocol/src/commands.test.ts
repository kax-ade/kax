import { describe, it, expect } from "vitest";
import {
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  ClientCommand,
} from "./commands.js";

describe("SessionSpawn", () => {
  it("parses a valid spawn command", () => {
    const msg = {
      type: "session.spawn",
      machineId: "m-1",
      vendor: "claude",
      cwd: "/repo",
      args: { model: "opus" },
    };
    expect(SessionSpawn.parse(msg)).toEqual(msg);
  });

  it("rejects an unknown vendor", () => {
    const r = SessionSpawn.safeParse({
      type: "session.spawn",
      machineId: "m-1",
      vendor: "gemini",
      cwd: "/repo",
    });
    expect(r.success).toBe(false);
  });

  it("defaults args to an empty object when omitted", () => {
    const parsed = SessionSpawn.parse({
      type: "session.spawn",
      machineId: "m-1",
      vendor: "claude",
      cwd: "/repo",
    });
    expect(parsed.args).toEqual({});
  });
});

describe("SessionInput", () => {
  it("requires clientMsgId", () => {
    const r = SessionInput.safeParse({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
    });
    expect(r.success).toBe(false);
  });
});

describe("PermissionDecision", () => {
  it("constrains decision and scope", () => {
    const r = PermissionDecision.safeParse({
      type: "permission.decision",
      sessionId: "s-1",
      requestId: "r-1",
      userId: "u-1",
      decision: "maybe",
      scope: "once",
    });
    expect(r.success).toBe(false);
  });
});

describe("ClientCommand", () => {
  it("discriminates by type", () => {
    const parsed = ClientCommand.parse({
      type: "session.input",
      sessionId: "s-1",
      userId: "u-1",
      text: "hi",
      clientMsgId: "c-1",
    });
    expect(parsed.type).toBe("session.input");
  });

  it("rejects an unknown type", () => {
    expect(ClientCommand.safeParse({ type: "nope" }).success).toBe(false);
  });
});

describe("session.list / session.attach commands", () => {
  it("accepts session.list", () => {
    const parsed = ClientCommand.parse({ type: "session.list" });
    expect(parsed).toEqual({ type: "session.list" });
  });

  it("accepts session.attach with default fromSeq 0", () => {
    const parsed = ClientCommand.parse({ type: "session.attach", sessionId: "s-1" });
    expect(parsed).toEqual({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });
  });

  it("accepts session.attach with explicit fromSeq", () => {
    const parsed = ClientCommand.parse({ type: "session.attach", sessionId: "s-1", fromSeq: 5 });
    expect(parsed).toEqual({ type: "session.attach", sessionId: "s-1", fromSeq: 5 });
  });

  it("rejects session.attach with empty sessionId", () => {
    expect(ClientCommand.safeParse({ type: "session.attach", sessionId: "" }).success).toBe(false);
  });
});
