import { describe, expect, it } from "vitest";
import type { ProjectInfo } from "@cadre/protocol";
import type { ProjectEntry } from "../session-list.js";
import { projectFootprint } from "./projectFootprint.js";

function daemon(projectId: string, machineId: string, path: string): ProjectInfo {
  return {
    projectId,
    machineId,
    name: path,
    path,
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
  };
}

const createdAt = "2026-06-25T00:00:00.000Z";

describe("projectFootprint", () => {
  it("puts this machine's folders first, root first, and groups every other machine's", () => {
    const entry: ProjectEntry = {
      key: "p-root",
      name: "root",
      path: "/work/root",
      kind: "registered",
      sessionCount: 0,
      checkouts: [
        { project: daemon("p-docs", "m-1", "/work/aaa-docs") },
        { project: daemon("p-root", "m-1", "/work/root") },
        { project: daemon("p-root", "m-2", "/srv/root") },
      ],
      health: "ok",
    };

    const footprint = projectFootprint(entry, "m-1");

    expect(footprint.here.map((f) => [f.path, f.root])).toEqual([["/work/root", true], ["/work/aaa-docs", false]]);
    expect(footprint.elsewhere.map((group) => [group.machineId, group.folders.map((f) => f.path)])).toEqual([
      ["m-2", ["/srv/root"]],
    ]);
  });

  /*
    A checkout on a machine that has not registered it -- offline, or not reported yet -- is still part
    of the project. Leaving it out would draw the project smaller exactly when one of its machines is
    away. And a checkout the daemon side already speaks for is listed once, not twice.
  */
  it("adds the relay's checkouts the daemon side does not know, once each", () => {
    const entry: ProjectEntry = {
      key: "org:op-1",
      name: "cadre",
      kind: "registered",
      sessionCount: 0,
      checkouts: [{ project: daemon("d-1", "m-1", "C:/work/cadre") }],
      orgProject: {
        projectId: "op-1",
        workspaceId: "w-1",
        name: "cadre",
        createdAt,
        checkouts: [
          { checkoutId: "co-1", projectId: "op-1", machineId: "m-1", path: "c:/work/cadre/", daemonProjectId: null, createdAt },
          { checkoutId: "co-2", projectId: "op-1", machineId: "m-2", path: "D:/work/cadre", daemonProjectId: null, createdAt },
        ],
      },
      health: "ok",
    };

    const footprint = projectFootprint(entry, "m-1");

    expect(footprint.here).toHaveLength(1);
    expect(footprint.elsewhere).toEqual([
      { machineId: "m-2", folders: [expect.objectContaining({ path: "D:/work/cadre", checkoutId: "co-2" })] },
    ]);
  });

  // The relay knows which daemon project a checkout resolved to even when this client was never told
  // about it, and a remove has to unregister that too -- not only drop the relay's row.
  it("keeps a checkout's daemon project id when the client has no record of it", () => {
    const entry: ProjectEntry = {
      key: "org:op-1", name: "cadre", kind: "registered", sessionCount: 0, checkouts: [], health: "ok",
      orgProject: {
        projectId: "op-1", workspaceId: "w-1", name: "cadre", createdAt,
        checkouts: [{ checkoutId: "co-1", projectId: "op-1", machineId: "m-1", path: "C:/work/cadre", daemonProjectId: "d-9", createdAt }],
      },
    };

    expect(projectFootprint(entry, "m-1").here).toEqual([
      expect.objectContaining({ projectId: "d-9", checkoutId: "co-1" }),
    ]);
  });

  it("counts folders filed under the old \"local\" id as this machine's in a local workspace", () => {
    const entry: ProjectEntry = {
      key: "p-1", name: "a", path: "/a", kind: "registered", sessionCount: 0,
      checkouts: [{ project: daemon("p-1", "local", "/a") }], health: "ok",
    };

    expect(projectFootprint(entry, "m-1", { localSeed: true }).here).toHaveLength(1);
    expect(projectFootprint(entry, "m-1").here).toHaveLength(0);
  });

  it("lists an inferred project's folder as this machine's, unregistered", () => {
    const entry: ProjectEntry = {
      key: "cwd:/scratch", name: "scratch", path: "/scratch", kind: "inferred", sessionCount: 2, checkouts: [], health: "ok",
    };

    expect(projectFootprint(entry, "m-1").here).toEqual([
      { machineId: "m-1", path: "/scratch", root: true, unregistered: true },
    ]);
  });
});
