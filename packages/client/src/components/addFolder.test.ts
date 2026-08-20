import { describe, expect, it, vi } from "vitest";
import type { OrgCheckoutInfo, OrgProjectNode, OrgTree, ProjectInfo } from "@cadre/protocol";
import { addFolder, type AddFolderController } from "./addFolder.js";
import type { ClaimSources } from "./folderClaims.js";

function project(projectId: string, path: string, machineId = "m-1"): ProjectInfo {
  return {
    projectId,
    machineId,
    name: "held",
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
    health: "ok",
  };
}

function checkout(projectId: string, path: string, daemonProjectId: string | null): OrgCheckoutInfo {
  return {
    checkoutId: `co-${projectId}`,
    projectId,
    machineId: "m-1",
    path,
    daemonProjectId,
    createdAt: "2026-08-21T00:00:00.000Z",
  };
}

function orgProject(projectId: string, checkouts: OrgCheckoutInfo[]): OrgProjectNode {
  return { projectId, workspaceId: "ws-1", name: projectId, createdAt: "2026-08-21T00:00:00.000Z", checkouts };
}

function tree(projects: OrgProjectNode[]): OrgTree {
  return {
    workspaces: [{ workspaceId: "ws-1", name: "ws", role: "owner", createdAt: "2026-08-21T00:00:00.000Z", projects }],
  };
}

function stub(): AddFolderController & {
  addDaemonProject: ReturnType<typeof vi.fn>;
  createCheckout: ReturnType<typeof vi.fn>;
  deleteCheckout: ReturnType<typeof vi.fn>;
} {
  return {
    addDaemonProject: vi.fn(async (_m: string, path: string) => ({ projectId: "p-new", path })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-new" })),
    deleteCheckout: vi.fn(async () => {}),
  } as never;
}

const NO_SOURCES: ClaimSources = { projects: [], org: undefined };
const yes = () => Promise.resolve(true);
const no = () => Promise.resolve(false);

describe("addFolder", () => {
  it("registers a free folder locally", async () => {
    const c = stub();
    const out = await addFolder({ machineId: "m-1", path: "/a" }, NO_SOURCES, c, yes);
    expect(out).toEqual({ kind: "added", projectId: "p-new" });
    expect(c.createCheckout).not.toHaveBeenCalled();
  });

  it("registers a free folder into an org project, checkout and all", async () => {
    const c = stub();
    const target = orgProject("op-target", []);
    const out = await addFolder({ machineId: "m-1", path: "/a", orgProject: target }, NO_SOURCES, c, yes);
    expect(out).toEqual({ kind: "added", projectId: "p-new", checkoutId: "co-new" });
    expect(c.createCheckout).toHaveBeenCalledWith("op-target", {
      machineId: "m-1",
      path: "/a",
      daemonProjectId: "p-new",
    });
  });

  it("is a no-op for a folder already registered locally", async () => {
    const c = stub();
    const sources: ClaimSources = { projects: [project("p-1", "/a")], org: undefined };
    const out = await addFolder({ machineId: "m-1", path: "/a" }, sources, c, yes);
    expect(out).toEqual({ kind: "already", projectId: "p-1" });
    expect(c.addDaemonProject).not.toHaveBeenCalled();
  });

  it("files an unfiled daemon project into an org project without asking", async () => {
    const c = stub();
    const sources: ClaimSources = { projects: [project("p-1", "/a")], org: tree([]) };
    const confirm = vi.fn(yes);
    const out = await addFolder({ machineId: "m-1", path: "/a", orgProject: orgProject("op-t", []) }, sources, c, confirm);

    // Nothing was taken from anyone, so nothing to confirm -- and the existing daemon project is
    // reused rather than a second one minted for the same path.
    expect(confirm).not.toHaveBeenCalled();
    expect(c.addDaemonProject).not.toHaveBeenCalled();
    expect(out).toEqual({ kind: "added", projectId: "p-1", checkoutId: "co-new" });
  });

  it("is a no-op when the checkout is already under the target project", async () => {
    const c = stub();
    const target = orgProject("op-t", [checkout("op-t", "/a", "p-1")]);
    const out = await addFolder({ machineId: "m-1", path: "/a", orgProject: target }, { projects: [], org: tree([target]) }, c, yes);
    expect(out).toEqual({ kind: "already", projectId: "p-1" });
    expect(c.createCheckout).not.toHaveBeenCalled();
    expect(c.deleteCheckout).not.toHaveBeenCalled();
  });

  it("registers the machine side of a checkout the relay knows and the machine does not", async () => {
    const c = stub();
    const target = orgProject("op-t", [checkout("op-t", "/a", null)]);
    const out = await addFolder({ machineId: "m-1", path: "/a", orgProject: target }, { projects: [], org: tree([target]) }, c, yes);

    // `already` would be wrong: without the daemon project nothing can be spawned in the folder.
    expect(out).toEqual({ kind: "added", projectId: "p-new", checkoutId: "co-op-t" });
    expect(c.addDaemonProject).toHaveBeenCalledWith("m-1", "/a");
    expect(c.createCheckout).not.toHaveBeenCalled();
  });

  it("moves the checkout when another org project holds the folder, keeping the daemon project", async () => {
    const c = stub();
    const holder = orgProject("op-holder", [checkout("op-holder", "/a", "p-1")]);
    const out = await addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      { projects: [project("p-1", "/a")], org: tree([holder]) },
      c,
      yes,
    );

    expect(c.deleteCheckout).toHaveBeenCalledWith("co-op-holder");
    // The daemon project survives the move: it carries the vcs detection and any worktrees.
    expect(c.addDaemonProject).not.toHaveBeenCalled();
    expect(c.createCheckout).toHaveBeenCalledWith("op-target", {
      machineId: "m-1",
      path: "/a",
      daemonProjectId: "p-1",
    });
    expect(out).toEqual({ kind: "added", projectId: "p-1", checkoutId: "co-new" });
  });

  it("sends nothing when the move is declined", async () => {
    const c = stub();
    const holder = orgProject("op-holder", [checkout("op-holder", "/a", "p-1")]);
    const out = await addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      { projects: [], org: tree([holder]) },
      c,
      no,
    );

    expect(out).toEqual({ kind: "cancelled" });
    expect(c.deleteCheckout).not.toHaveBeenCalled();
    expect(c.createCheckout).not.toHaveBeenCalled();
    expect(c.addDaemonProject).not.toHaveBeenCalled();
  });
});
