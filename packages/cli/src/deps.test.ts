import { describe, it, expect } from "vitest";
import { SessionManager } from "cadred";
import { TransportServer } from "@cadre/transport";
import { FakeAdapter } from "@cadre/adapter";

describe("cli dependencies", () => {
  it("can import the workspace packages it composes", () => {
    expect(typeof SessionManager).toBe("function");
    expect(typeof TransportServer).toBe("function");
    expect(typeof FakeAdapter).toBe("function");
  });
});
