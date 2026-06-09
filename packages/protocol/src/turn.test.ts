import { describe, it, expect } from "vitest";
import {
  ClientCommand,
  DaemonEvent,
  TurnAcquire,
  TurnRelease,
  Turn,
} from "./index.js";

describe("phase 3b turn schemas", () => {
  it("parses turn.acquire and accepts it in the command union", () => {
    const cmd = { type: "turn.acquire", sessionId: "s-1" };
    expect(TurnAcquire.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd)).toEqual(cmd);
  });

  it("parses turn.release and accepts it in the command union", () => {
    const cmd = { type: "turn.release", sessionId: "s-1" };
    expect(TurnRelease.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd)).toEqual(cmd);
  });

  it("parses a held turn event and accepts it in the event union", () => {
    const ev = {
      type: "turn",
      sessionId: "s-1",
      holder: { userId: "u-1", name: "Alice" },
      expiresAt: "2026-06-09T00:01:00.000Z",
    };
    expect(Turn.parse(ev)).toEqual(ev);
    expect(DaemonEvent.parse(ev)).toEqual(ev);
  });

  it("parses a free turn event (holder + expiresAt null)", () => {
    const ev = { type: "turn", sessionId: "s-1", holder: null, expiresAt: null };
    expect(Turn.parse(ev)).toEqual(ev);
    expect(DaemonEvent.parse(ev)).toEqual(ev);
  });
});
