import { describe, it, expect } from "vitest";
import * as protocol from "./index.js";

describe("public API", () => {
  it("exports schemas, decoders, and the version", () => {
    expect(protocol.PROTOCOL_VERSION).toBeTypeOf("string");
    expect(protocol.ClientCommand).toBeDefined();
    expect(protocol.DaemonEvent).toBeDefined();
    expect(protocol.decodeClientCommand).toBeTypeOf("function");
    expect(protocol.decodeDaemonEvent).toBeTypeOf("function");
    expect(protocol.SessionSpawn).toBeDefined();
    expect(protocol.SessionEvent).toBeDefined();
    expect(protocol.Vendor).toBeDefined();
  });
});
