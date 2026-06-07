import { describe, it, expect } from "vitest";
import * as cadred from "./index.js";

describe("public API", () => {
  it("exports the registry, session, and manager", () => {
    expect(cadred.AdapterRegistry).toBeTypeOf("function");
    expect(cadred.Session).toBeTypeOf("function");
    expect(cadred.SessionManager).toBeTypeOf("function");
  });
});
