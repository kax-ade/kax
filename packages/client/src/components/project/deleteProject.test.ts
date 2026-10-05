import { describe, expect, it, vi } from "vitest";
import type { OrgProjectNode, ProjectInfo } from "@cadre/protocol";
import type { ProjectEntry } from "../session-list.js";
import { localRecord, orgRecord } from "./projectSource.js";
import { deleteProject, deleteRequestFor } from "./deleteProject.js";

function daemon(projectId: string, path: string, parentProjectId?: string): ProjectInfo {
  return {
    projectId,
    machineId: "local",
    name: path.split("/").pop() ?? path,
    path,
    ...(parentProjectId === undefined ? {} : { parentProjectId }),
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
  };
}

/** A local project as `projectIndex` builds one: root first, then everything filed under it. */
function localEntry(): ProjectEntry {
  const checkouts = [
    { project: daemon("p-root", "/work/cadre") },
    { project: daemon("p-docs", "/work/docs", "p-root") },
    { project: daemon("p-site", "/work/site", "p-root") },
  ];
  return {
    key: "p-root",
    name: "Cadre Platform",
    path: "/work/cadre",
    kind: "registered",
    sessionCount: 0,
    checkouts,
    health: "ok",
    record: localRecord(
      { projectId: "p-root", rootPath: "/work/cadre" },
      "Cadre Platform",
      checkouts.map(({ project }) => ({ machineId: project.machineId, path: project.path, daemonProjectId: project.projectId })),
    ),
  };
}

const orgProject: OrgProjectNode = {
  projectId: "op-1",
  workspaceId: "w-1",
  name: "cadre",
  createdAt: "2026-10-05T00:00:00.000Z",
  checkouts: [],
};

/** Each call in the order it was made, with every removal held until the test lets it land. */
function recordingController() {
  const calls: string[] = [];
  return {
    calls,
    controller: {
      deleteOrgProject: vi.fn(async (projectId: string) => { calls.push(`delete ${projectId}`); }),
      removeDaemonProject: vi.fn(async (projectId: string) => {
        calls.push(`remove ${projectId}`);
        // A turn of the event loop between asking and the answer, so a version that did not await
        // each removal would have sent the next one first.
        await new Promise((resolve) => setTimeout(resolve, 0));
        calls.push(`removed ${projectId}`);
      }),
      forgetLocalProjectName: vi.fn((key: string) => { calls.push(`forget ${key}`); }),
    },
  };
}

describe("what deleting a project deletes", () => {
  it("is the relay's row for a workspace project", () => {
    const entry: ProjectEntry = {
      key: "org:op-1", name: "cadre", kind: "registered", sessionCount: 0, checkouts: [], health: "ok",
      record: orgRecord(orgProject, "org:op-1"),
    };
    expect(deleteRequestFor(entry)).toEqual({ kind: "org", projectId: "op-1" });
  });

  it("reads a hand-built workspace entry's relay node, as every other reader does", () => {
    const entry: ProjectEntry = {
      key: "org:op-1", name: "cadre", kind: "registered", sessionCount: 0, checkouts: [], health: "ok", orgProject,
    };
    expect(deleteRequestFor(entry)).toEqual({ kind: "org", projectId: "op-1" });
  });

  it("is the root and every folder filed under it for a local project", () => {
    expect(deleteRequestFor(localEntry())).toEqual({
      kind: "local",
      root: { machineId: "local", projectId: "p-root" },
      filed: ["p-docs", "p-site"],
    });
  });

  // An inferred folder is a project only until somebody registers it: there is nothing to delete.
  it("is nothing for an entry with no record", () => {
    const entry: ProjectEntry = {
      key: "cwd:/work/scratch", name: "scratch", path: "/work/scratch", kind: "inferred", sessionCount: 2, checkouts: [], health: "ok",
    };
    expect(deleteRequestFor(entry)).toBeUndefined();
  });
});

describe("deleting a project", () => {
  it("deletes a workspace project on the relay and touches no machine", async () => {
    const { controller, calls } = recordingController();
    await deleteProject({ kind: "org", projectId: "op-1" }, controller);
    expect(calls).toEqual(["delete op-1"]);
  });

  /*
    **Root last, each removal landed before the next is sent.** Removing the root while folders are
    still filed under it makes the daemon *promote* one of them, which re-roots the project instead of
    ending it -- and the daemon runs each command in a task of its own, so commands sent together do
    not land in the order sent. The name goes after every folder, under the root's key.
  */
  it("removes a local project's filed folders, then its root, then its name", async () => {
    const { controller, calls } = recordingController();
    await deleteProject(deleteRequestFor(localEntry())!, controller);
    expect(calls).toEqual([
      "remove p-docs", "removed p-docs",
      "remove p-site", "removed p-site",
      "remove p-root", "removed p-root",
      "forget local:p-root",
    ]);
  });

  // A delete that failed part-way leaves a smaller project, which should keep what it was called.
  it("keeps a local project's name when a removal fails", async () => {
    const { controller } = recordingController();
    controller.removeDaemonProject.mockRejectedValueOnce(new Error("only the machine's owner can change its projects"));
    await expect(deleteProject(deleteRequestFor(localEntry())!, controller)).rejects.toThrow(/machine's owner/);
    expect(controller.removeDaemonProject).toHaveBeenCalledTimes(1);
    expect(controller.forgetLocalProjectName).not.toHaveBeenCalled();
  });
});
