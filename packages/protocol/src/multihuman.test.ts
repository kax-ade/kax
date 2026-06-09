import { describe, it, expect } from "vitest";
import {
  ClientCommand,
  DaemonEvent,
  EventKind,
  ClientHello,
  SessionDetach,
  Presence,
  UserMessageData,
  Viewer,
} from "./index.js";

describe("phase 3a schemas", () => {
  it("EventKind includes user_message", () => {
    expect(EventKind.options).toContain("user_message");
  });

  it("parses client.hello and accepts it in the command union", () => {
    const hello = { type: "client.hello", userId: "u-1", name: "Alice" };
    expect(ClientHello.parse(hello)).toEqual(hello);
    expect(ClientCommand.parse(hello)).toEqual(hello);
  });

  it("parses session.detach and accepts it in the command union", () => {
    const detach = { type: "session.detach", sessionId: "s-1" };
    expect(SessionDetach.parse(detach)).toEqual(detach);
    expect(ClientCommand.parse(detach)).toEqual(detach);
  });

  it("parses presence and accepts it in the event union", () => {
    const presence = {
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "Alice" }],
    };
    expect(Presence.parse(presence)).toEqual(presence);
    expect(DaemonEvent.parse(presence)).toEqual(presence);
  });

  it("validates Viewer and UserMessageData shapes", () => {
    expect(Viewer.parse({ userId: "u-1", name: "Alice" })).toEqual({ userId: "u-1", name: "Alice" });
    const um = { userId: "u-1", name: "Alice", text: "hi" };
    expect(UserMessageData.parse(um)).toEqual(um);
  });
});

describe("phase 3a schema rejection tests", () => {
  it("rejects ClientHello with empty name", () => {
    const r = ClientHello.safeParse({ type: "client.hello", userId: "u-1", name: "" });
    expect(r.success).toBe(false);
  });

  it("rejects ClientHello with empty userId", () => {
    const r = ClientHello.safeParse({ type: "client.hello", userId: "", name: "Alice" });
    expect(r.success).toBe(false);
  });

  it("rejects SessionDetach missing sessionId", () => {
    const r = SessionDetach.safeParse({ type: "session.detach" });
    expect(r.success).toBe(false);
  });

  it("rejects Presence with viewers not an array", () => {
    const r = Presence.safeParse({ type: "presence", sessionId: "s-1", viewers: "not-an-array" });
    expect(r.success).toBe(false);
  });
});
