import { describe, it, expectTypeOf } from "vitest";
import type { AgentAdapter, NormalizedEvent } from "./index.js";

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
});
