import { describe, it, expect } from "vitest";
import { FakeAdapter } from "./adapter/index.js";
import { decodeClientCommand } from "@cadre/protocol";

describe("daemon dependencies", () => {
  it("can import the sibling workspace packages", () => {
    expect(typeof FakeAdapter).toBe("function");
    expect(typeof decodeClientCommand).toBe("function");
  });
});
