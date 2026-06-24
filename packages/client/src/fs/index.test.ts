import { describe, it, expect } from "vitest";
import { createFileSystem, RemoteUnsupportedError } from "./index.js";
import type { SessionSummary } from "@cadre/protocol";

function session(machineId: string): SessionSummary {
  return { sessionId: "s-1", machineId, vendor: "claude", cwd: "/home/u/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" };
}

describe("createFileSystem", () => {
  it("returns a FileSystem for a local session", () => {
    const fs = createFileSystem(session("local"), "local");
    expect(typeof fs.readDir).toBe("function");
    expect(typeof fs.readFile).toBe("function");
    expect(typeof fs.writeFile).toBe("function");
  });

  it("throws RemoteUnsupportedError for a non-local session (v1)", () => {
    expect(() => createFileSystem(session("vm-7"), "local")).toThrow(RemoteUnsupportedError);
  });
});
