import { describe, expect, it } from "vitest";
import type { OrgCheckoutInfo, OrgProjectNode, OrgTree, ProjectInfo } from "@cadre/protocol";
import { claimFor, claimProjectId, claimProjectName } from "./folderClaims.js";

function project(projectId: string, name: string, path: string, machineId = "m-1"): ProjectInfo {
  return {
    projectId,
    machineId,
    name,
    path,
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: {
        isolation: "none",
        branches: false,
        aheadBehind: false,
        merge: false,
        fileStatus: false,
        stage: false,
        needsConnection: false,
      },
    },
    defaultRef: "main",
    health: "ok",
  };
}

function checkout(projectId: string, machineId: string, path: string): OrgCheckoutInfo {
  return {
    checkoutId: `co-${projectId}-${machineId}`,
    projectId,
    machineId,
    path,
    daemonProjectId: null,
    createdAt: "2026-08-21T00:00:00.000Z",
  };
}

function orgProject(projectId: string, name: string, checkouts: OrgCheckoutInfo[]): OrgProjectNode {
  return { projectId, workspaceId: "ws-1", name, createdAt: "2026-08-21T00:00:00.000Z", checkouts };
}

function orgTree(projectsByWorkspace: Record<string, OrgProjectNode[]>): OrgTree {
  return {
    workspaces: Object.entries(projectsByWorkspace).map(([workspaceId, projects]) => ({
      workspaceId,
      name: workspaceId,
      role: "owner" as const,
      createdAt: "2026-08-21T00:00:00.000Z",
      projects,
    })),
  };
}

describe("claimFor", () => {
  it("reports a free folder when nothing claims it", () => {
    const claim = claimFor("m-1", "C:/work/fresh", { projects: [], org: undefined });
    expect(claim).toEqual({ kind: "free" });
    expect(claimProjectId(claim)).toBeUndefined();
    expect(claimProjectName(claim)).toBeUndefined();
  });

  it("finds a daemon project claim", () => {
    const p = project("p-1", "cadre", "C:/work/cadre");
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [p], org: undefined });
    expect(claim.kind).toBe("daemon");
    expect(claimProjectId(claim)).toBe("p-1");
    expect(claimProjectName(claim)).toBe("cadre");
  });

  it("finds an org checkout claim", () => {
    const org = orgTree({ "ws-1": [orgProject("op-1", "Cadre", [checkout("op-1", "m-1", "C:/work/cadre")])] });
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [], org });
    expect(claim.kind).toBe("org");
    expect(claimProjectId(claim)).toBe("op-1");
    expect(claimProjectName(claim)).toBe("Cadre");
  });

  it("compares paths separator-agnostically and case-insensitively", () => {
    const p = project("p-1", "cadre", "C:/work/cadre");
    // The same folder as a user would type it on Windows: backslashes, different case, trailing sep.
    const claim = claimFor("m-1", "c:\\Work\\Cadre\\", { projects: [p], org: undefined });
    expect(claim.kind).toBe("daemon");
  });

  it("scopes claims to one machine", () => {
    const p = project("p-1", "cadre", "C:/work/cadre", "m-1");
    // The same absolute path on another box is a different folder, and must stay registrable.
    const claim = claimFor("m-2", "C:/work/cadre", { projects: [p], org: undefined });
    expect(claim).toEqual({ kind: "free" });
  });

  it("prefers the org claim when both name the same path", () => {
    const p = project("p-1", "cadre", "C:/work/cadre");
    const org = orgTree({ "ws-1": [orgProject("op-1", "Cadre", [checkout("op-1", "m-1", "C:/work/cadre")])] });
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [p], org });
    // The checkout says which *project* owns it; the daemon record only says the machine knows it.
    expect(claim.kind).toBe("org");
    expect(claimProjectId(claim)).toBe("op-1");
  });

  it("searches workspaces that are not active", () => {
    const org = orgTree({
      "ws-1": [orgProject("op-1", "Other", [])],
      "ws-2": [orgProject("op-2", "Elsewhere", [checkout("op-2", "m-1", "C:/work/cadre")])],
    });
    // Scoping the search to the active workspace would report `free` for a folder another workspace
    // holds -- precisely the duplicate this exists to catch.
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [], org });
    expect(claimProjectId(claim)).toBe("op-2");
  });
});

/*
  The org search is scoped to **one workspace**, which is what makes the confirm mean something.

  It used to span every workspace in the tree, deliberately, because the relay's index was global:
  one folder, one project, anywhere. 00008 narrowed that index to a workspace -- a directory can
  serve two workspaces and belong to one project inside each -- so a claim from another workspace is
  no longer a claim at all, and offering to *move* the folder out of it would offer to undo something
  the schema now permits.
*/
describe("claimFor across workspaces", () => {
  const held = orgProject("op-elsewhere", "Theirs", [checkout("op-elsewhere", "m-1", "C:/work/cadre")]);
  const tree = orgTree({ "ws-1": [], "ws-2": [held] });

  it("ignores a checkout in a workspace other than the active one", () => {
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [], org: tree, workspaceId: "ws-1" });
    expect(claim.kind).toBe("free");
  });

  it("finds it when that workspace is the active one", () => {
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [], org: tree, workspaceId: "ws-2" });
    expect(claim.kind).toBe("org");
  });

  /*
    No active workspace named: every workspace is searched, which is the safe direction. A caller
    that does not know its scope must not be told a folder is free on the strength of not having
    looked.
  */
  it("searches every workspace when none is named", () => {
    const claim = claimFor("m-1", "C:/work/cadre", { projects: [], org: tree });
    expect(claim.kind).toBe("org");
  });
});
