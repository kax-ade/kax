import { describe, it, expect } from "vitest";
import {
  FsListDirCmd, FsRootsCmd, FsListDirResult, FsRootsResult,
  ClientCommand, DaemonEvent,
  ProjectAddCmd, ProjectLifecycle,
} from "./index.js";

describe("fs.* protocol", () => {
  it("parses fs.listDir command", () => {
    const cmd = { type: "fs.listDir", machineId: "m1", path: "/tmp", requestId: "r1" };
    expect(FsListDirCmd.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd).type).toBe("fs.listDir");
  });
  it("parses fs.roots command", () => {
    const cmd = { type: "fs.roots", machineId: "m1", requestId: "r1" };
    expect(FsRootsCmd.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd).type).toBe("fs.roots");
  });
  it("parses fs.listDir.result with entries + parent", () => {
    const res = {
      type: "fs.listDir.result", requestId: "r1", machineId: "m1", path: "/tmp",
      parent: "/", entries: [{ name: "a", path: "/tmp/a", isDir: true }], truncated: false,
    };
    expect(FsListDirResult.parse(res)).toEqual(res);
    expect(DaemonEvent.parse(res).type).toBe("fs.listDir.result");
  });
  it("parses fs.listDir.result with error", () => {
    const res = {
      type: "fs.listDir.result", requestId: "r1", machineId: "m1", path: "/nope",
      parent: null, entries: [], error: "ENOENT",
    };
    expect(FsListDirResult.parse(res)).toEqual(res);
  });
  it("parses fs.roots.result", () => {
    const res = {
      type: "fs.roots.result", requestId: "r1", machineId: "m1",
      home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/",
    };
    expect(FsRootsResult.parse(res)).toEqual(res);
    expect(DaemonEvent.parse(res).type).toBe("fs.roots.result");
  });
  it("project.add accepts optional requestId", () => {
    const withId = { type: "project.add", machineId: "m1", path: "/p", requestId: "r1" };
    expect(ProjectAddCmd.parse(withId)).toEqual(withId);
    const without = { type: "project.add", machineId: "m1", path: "/p" };
    expect(ProjectAddCmd.parse(without)).toEqual(without);
  });
  it("project.lifecycle accepts optional requestId", () => {
    const project = { projectId: "p1", machineId: "m1", path: "/p", vcs: { kind: "none", config: {}, capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" }, name: "p", health: "ok" };
    const evt = { type: "project.lifecycle", change: "added", project, requestId: "r1" };
    expect(ProjectLifecycle.parse(evt)).toEqual(evt);
  });
});
