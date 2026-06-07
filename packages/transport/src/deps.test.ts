import { describe, it, expect } from "vitest";
import { decodeClientCommand } from "@cadre/protocol";
import { WebSocketServer } from "ws";

describe("transport dependencies", () => {
  it("resolves @cadre/protocol and ws", () => {
    expect(typeof decodeClientCommand).toBe("function");
    expect(typeof WebSocketServer).toBe("function");
  });
});
