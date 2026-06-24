import { describe, it, expect } from "vitest";
import * as cadred from "./index.js";

describe("public API", () => {
  it("exports the registry, session, and manager", () => {
    expect(cadred.AdapterRegistry).toBeTypeOf("function");
    expect(cadred.Session).toBeTypeOf("function");
    expect(cadred.SessionManager).toBeTypeOf("function");
  });

  it("exports VCS core", () => {
    expect(typeof cadred.GitProvider).toBe("function");
    expect(typeof cadred.NoneProvider).toBe("function");
    expect(typeof cadred.PerforceProvider).toBe("function");
    expect(typeof cadred.VcsRegistry).toBe("function");
    expect(typeof cadred.ProjectRegistry).toBe("function");
    expect(typeof cadred.WorktreeManager).toBe("function");
    expect(typeof cadred.WorktreeWatcher).toBe("function");
    expect(typeof cadred.ProjectManager).toBe("function");
  });
});
