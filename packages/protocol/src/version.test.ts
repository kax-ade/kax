import { describe, it, expect } from "vitest";
import { PROTOCOL_VERSION } from "./version.js";

describe("PROTOCOL_VERSION", () => {
  it("is a semver-shaped string", () => {
    expect(PROTOCOL_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
