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

  it("carries the sent payload alongside the human's own words", () => {
    // A vendor CLI injects notifications and context into the same user turn. `text` is the
    // bubble; `fullText` is what the model actually received, and must survive the round trip
    // rather than being stripped as an unknown key.
    const um = {
      userId: "human",
      name: "human",
      text: "now do T2",
      fullText: "<task-notification><status>completed</status></task-notification>\n\nnow do T2",
      injected: [{ kind: "task_notification", chars: 63 }],
    };
    expect(UserMessageData.parse(um)).toEqual(um);
  });

  it("rejects an injected span with no kind or a negative size", () => {
    const base = { userId: "human", name: "human", text: "hi", fullText: "hi there" };
    expect(UserMessageData.safeParse({ ...base, injected: [{ kind: "", chars: 1 }] }).success).toBe(false);
    expect(UserMessageData.safeParse({ ...base, injected: [{ kind: "x", chars: -1 }] }).success).toBe(false);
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
