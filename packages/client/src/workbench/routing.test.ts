import { describe, expect, it } from "vitest";
import { resolveTarget, type RoutableSession } from "./routing.js";

const sessions: RoutableSession[] = [
  { sessionId: "outer", cwd: "C:/work/repo", machineId: "local" },
  { sessionId: "inner", cwd: "C:/work/repo/packages/client", machineId: "local" },
  { sessionId: "remote", cwd: "C:/elsewhere", machineId: "other" },
];
const opts = { sessions, localMachineId: "local", caseInsensitive: true };

describe("resolveTarget", () => {
  it("picks the longest matching cwd so nested checkouts win", () => {
    expect(resolveTarget("file:///C:/work/repo/packages/client/src/a.ts", opts))
      .toEqual({ sessionId: "inner", path: "C:/work/repo/packages/client/src/a.ts" });
  });

  it("falls to the outer session for a path only it contains", () => {
    expect(resolveTarget("file:///C:/work/repo/README.md", opts)?.sessionId).toBe("outer");
  });

  it("canonicalizes separators and drive-letter case into one path", () => {
    const a = resolveTarget("file:///c:/work/repo/README.md", opts);
    const b = resolveTarget("file:///C:/work/repo/./README.md", opts);
    expect(a?.path).toBe(b?.path);
  });

  it("rejects non-file schemes", () => {
    expect(resolveTarget("untitled:Untitled-1", opts)).toBeUndefined();
    expect(resolveTarget("vscode-userdata:/settings.json", opts)).toBeUndefined();
  });

  it("returns undefined rather than guessing when no cwd contains the path", () => {
    expect(resolveTarget("file:///C:/nowhere/a.ts", opts)).toBeUndefined();
  });

  it("ignores a session with no cwd rather than letting it capture everything", () => {
    const withEmpty = {
      ...opts,
      sessions: [...sessions, { sessionId: "empty", cwd: "", machineId: "local" }],
    };
    expect(resolveTarget("file:///C:/nowhere/a.ts", withEmpty)).toBeUndefined();
    expect(resolveTarget("file:///C:/work/repo/README.md", withEmpty)?.sessionId).toBe("outer");
  });

  it("refuses sessions on a non-local machine", () => {
    expect(resolveTarget("file:///C:/elsewhere/a.ts", opts)).toBeUndefined();
  });

  it("is case-sensitive when the platform is", () => {
    const sensitive = { ...opts, caseInsensitive: false };
    expect(resolveTarget("file:///c:/work/repo/README.md", sensitive)).toBeUndefined();
  });
});
