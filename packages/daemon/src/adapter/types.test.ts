import { describe, it, expect, expectTypeOf } from "vitest";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "./index.js";

describe("public types", () => {
  it("AgentAdapter exposes id, vendor, capabilities, start", () => {
    expectTypeOf<AgentAdapter>().toHaveProperty("id");
    expectTypeOf<AgentAdapter>().toHaveProperty("vendor");
    expectTypeOf<AgentAdapter>().toHaveProperty("capabilities");
    expectTypeOf<AgentAdapter>().toHaveProperty("start");
  });

  it("NormalizedEvent has kind and data", () => {
    expectTypeOf<NormalizedEvent>().toHaveProperty("kind");
    expectTypeOf<NormalizedEvent>().toHaveProperty("data");
  });

  it("AgentSession allows an optional vendorSessionId", () => {
    const base = {
      events: (async function* () {})(),
      async send() {},
      async respondPermission() {},
      async stop() {},
    };
    const withId = { ...base, vendorSessionId: "abc" } satisfies AgentSession;
    const without = { ...base } satisfies AgentSession;
    expect(withId.vendorSessionId).toBe("abc");
    expect((without as AgentSession).vendorSessionId).toBeUndefined();
  });
});
