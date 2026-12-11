import { describe, it, expect } from "vitest";
import { decodeClientCommand } from "@kax/protocol";
import { WebSocketServer } from "ws";

describe("transport dependencies", () => {
  it("resolves @kax/protocol and ws", () => {
    expect(typeof decodeClientCommand).toBe("function");
    expect(typeof WebSocketServer).toBe("function");
  });
});
