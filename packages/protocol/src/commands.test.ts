import { describe, it, expect } from "vitest";
import {
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  SessionList,
  SessionAttach,
  SessionMcpRefresh,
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
      vendor: "goose",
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

describe("SessionList", () => {
  it("parses via individual schema", () => {
    const parsed = SessionList.parse({ type: "session.list" });
    expect(parsed).toEqual({ type: "session.list" });
  });

  it("parses via ClientCommand union", () => {
    const parsed = ClientCommand.parse({ type: "session.list" });
    expect(parsed).toEqual({ type: "session.list" });
  });
});

describe("SessionAttach", () => {
  it("defaults fromSeq to 0", () => {
    const parsed = SessionAttach.parse({ type: "session.attach", sessionId: "s-1" });
    expect(parsed).toEqual({ type: "session.attach", sessionId: "s-1", fromSeq: 0 });
  });

  it("accepts explicit fromSeq", () => {
    const parsed = SessionAttach.parse({ type: "session.attach", sessionId: "s-1", fromSeq: 5 });
    expect(parsed).toEqual({ type: "session.attach", sessionId: "s-1", fromSeq: 5 });
  });

  it("rejects empty sessionId", () => {
    expect(SessionAttach.safeParse({ type: "session.attach", sessionId: "" }).success).toBe(false);
  });

  it("rejects missing sessionId", () => {
    expect(SessionAttach.safeParse({ type: "session.attach" }).success).toBe(false);
  });
});

describe("SessionTakeover", () => {
  it("parses a session.takeover command", () => {
    const msg = { type: "session.takeover", sessionId: "s-1", userId: "u-1", clientMsgId: "c-1", force: false };
    const parsed = ClientCommand.parse(msg);
    // `force` defaults false: a take-over that interrupts a person must be asked for explicitly,
    // and a command that omits the flag has not asked. `kill` likewise: ending a process mid-write
    // is only ever sent from a confirmation that warned about it.
    expect(parsed).toEqual({ ...msg, force: false, kill: false });
  });

  it("carries kill when a forced stop was confirmed", () => {
    const msg = { type: "session.takeover", sessionId: "s-1", userId: "u-1", clientMsgId: "c-1", force: false, kill: true };
    expect(ClientCommand.parse(msg)).toEqual(msg);
  });

  it("rejects a takeover missing userId", () => {
    const r = ClientCommand.safeParse({ type: "session.takeover", sessionId: "s-1", clientMsgId: "c-1", force: false });
    expect(r.success).toBe(false);
  });
});

describe("SessionMcpRefresh", () => {
  it("parses through the union, and names no server", () => {
    const msg = { type: "session.mcp.refresh", sessionId: "s-1", userId: "u-1" };
    expect(ClientCommand.parse(msg)).toEqual(msg);
    // A server name is *stripped*, not honoured: both vendors report the whole roster at once, so
    // the daemon could only ignore one — and a field that is ignored is a promise the wire does
    // not keep. The strip is what makes the omission checkable rather than merely documented.
    expect(SessionMcpRefresh.parse({ ...msg, server: "weather" })).toEqual(msg);
  });

  it("requires userId, because re-querying someone else's session is a write", () => {
    expect(SessionMcpRefresh.safeParse({ type: "session.mcp.refresh", sessionId: "s-1" }).success).toBe(false);
  });
});
