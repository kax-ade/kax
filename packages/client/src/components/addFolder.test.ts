import { describe, expect, it, vi } from "vitest";
import type { OrgCheckoutInfo, OrgProjectNode, OrgTree, ProjectInfo } from "@cadre/protocol";
import { RelayOrgError } from "../relay/org.js";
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
    addDaemonProject: vi.fn(async (_m: string, path: string, parentProjectId?: string) =>
      ({ projectId: "p-new", path, ...(parentProjectId === undefined ? {} : { parentProjectId }) })),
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
    expect(out).toEqual({ kind: "added", projectId: "p-new", path: "/a" });
    expect(c.createCheckout).not.toHaveBeenCalled();
  });

  /*
    The daemon resolves whatever it is handed to its **vcs root** (`ProjectRegistry::add` stores
    `detect.root`, not the argument), so "the folder that was registered" is a fact only the answer
    carries. Discarding it is what made a subfolder add silently do nothing: the caller had no way to
    tell "registered what you asked for" from "collapsed onto a repo you already had".
  */
  it("reports the path the daemon resolved to, not the one it was asked for", async () => {
    const c = stub();
    // `as never`, the same escape `stub()` itself uses: its fields are typed `Mock<any[], unknown>`,
    // which no concretely-typed mock is assignable to.
    c.addDaemonProject = vi.fn(async () => ({ projectId: "p-repo", path: "/repo" })) as never;
    const out = await addFolder({ machineId: "m-1", path: "/repo/packages/client" }, NO_SOURCES, c, yes);
    expect(out).toEqual({ kind: "added", projectId: "p-repo", path: "/repo" });
  });

  it("registers a free folder into an org project, checkout and all", async () => {
    const c = stub();
    const target = orgProject("op-target", []);
    const out = await addFolder({ machineId: "m-1", path: "/a", orgProject: target }, NO_SOURCES, c, yes);
    expect(out).toEqual({ kind: "added", projectId: "p-new", path: "/a", checkoutId: "co-new" });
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
    expect(out).toEqual({ kind: "added", projectId: "p-1", path: "/a", checkoutId: "co-new" });
  });

  /*
    A reused daemon project reports **its own** path, not the checkout's.

    `OrgCheckoutInfo.path` is relay metadata: it records what somebody asked for, and the daemon
    stores the repo root it resolved to, so the two disagree exactly when this notice matters. Taking
    the checkout's path made the outcome claim the folder was registered where the relay merely says
    it is -- which reads back as "no collapse happened" and re-hides the thing the field exists to
    show. Raised by an independent review.
  */
  it("reports the reused daemon project's own path, not the checkout's record of it", async () => {
    const c = stub();
    const holder = orgProject("op-holder", [checkout("op-holder", "/repo/packages/client", "p-1")]);
    const out = await addFolder(
      { machineId: "m-1", path: "/repo/packages/client", orgProject: orgProject("op-target", []) },
      // The daemon has the folder registered at the repo root; the relay row still names the subfolder.
      { projects: [project("p-1", "/repo")], org: tree([holder]) },
      c,
      yes,
    );

    expect(out).toEqual({ kind: "added", projectId: "p-1", path: "/repo", checkoutId: "co-new" });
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
    expect(out).toEqual({ kind: "added", projectId: "p-new", path: "/a", checkoutId: "co-op-t" });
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
    expect(out).toEqual({ kind: "added", projectId: "p-1", path: "/a", checkoutId: "co-new" });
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

/*
  The other confirm-and-move path: the snapshot said the folder was free and the relay disagreed.

  A different branch rather than a repeat of the one above, because the user has already committed
  to the add before anything is known -- the claim check passed, the daemon project was registered,
  and the collision arrives as the relay's refusal to write the checkout (#383).
*/
describe("addFolder against a relay that refuses the checkout", () => {
  /** The 409 `POST /checkouts` sends, holder and all. */
  function held(body: Record<string, unknown> = {
    error: "folder already checked out",
    projectId: "op-holder",
    projectName: "Cadre",
    checkoutId: "co-holder",
  }): RelayOrgError {
    return new RelayOrgError("create checkout", 409, body);
  }

  /** A stub whose `createCheckout` refuses `refusals` times and then succeeds. */
  function refusing(...refusals: unknown[]): ReturnType<typeof stub> {
    const c = stub();
    let call = 0;
    c.createCheckout = vi.fn(async () => {
      const refusal = refusals[call++];
      if (refusal !== undefined) throw refusal;
      return { checkoutId: "co-new" };
    }) as never;
    return c;
  }

  it("offers the move the relay's refusal describes, then makes it", async () => {
    const c = refusing(held());
    const confirm = vi.fn(yes);
    const out = await addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      confirm,
    );

    // Named from the refusal, not from the tree: the tree is what was wrong in the first place.
    expect(confirm).toHaveBeenCalledWith({
      kind: "relay",
      projectId: "op-holder",
      projectName: "Cadre",
      checkoutId: "co-holder",
    });
    expect(c.deleteCheckout).toHaveBeenCalledWith("co-holder");
    expect(c.createCheckout).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ kind: "added", projectId: "p-new", path: "/a", checkoutId: "co-new" });
  });

  /*
    Declined. The checkout was never created and the holder keeps its own, so the folder is filed
    exactly where it was -- but the daemon project *was* registered on the way here, and the outcome
    says so rather than claiming nothing was sent.
  */
  it("keeps the holder's checkout when the move is declined, and reports the daemon project", async () => {
    const c = refusing(held());
    const out = await addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      no,
    );

    expect(out).toEqual({ kind: "cancelled", projectId: "p-new" });
    expect(c.deleteCheckout).not.toHaveBeenCalled();
    expect(c.createCheckout).toHaveBeenCalledTimes(1);
  });

  /*
    **The holder is the project the caller asked for.**

    Reachable, and not only by a race: the relay's index is `(daemonProjectId, workspaceId)`, so a
    checkout of this folder *under the target itself* refuses this insert exactly as another
    project's would. The snapshot missed it -- someone else filed it, or the tree is stale -- and the
    folder is therefore already where it was asked to be.

    Nothing is confirmed and nothing is deleted, because the destructive half of a move here would
    delete the very checkout that satisfies the request, and the dialog would offer to move a folder
    out of the project it is being added to.
  */
  it("takes a collision with the target project as the folder already being there", async () => {
    const c = refusing(held({
      error: "folder already checked out",
      projectId: "op-target",
      projectName: "Target",
      checkoutId: "co-target",
    }));
    const confirm = vi.fn(yes);
    const out = await addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      confirm,
    );

    expect(confirm).not.toHaveBeenCalled();
    expect(c.deleteCheckout).not.toHaveBeenCalled();
    expect(c.createCheckout).toHaveBeenCalledTimes(1);
    // The checkout that already exists, not a new one: there is nothing left to create.
    expect(out).toEqual({ kind: "added", projectId: "p-new", path: "/a", checkoutId: "co-target" });
  });

  /*
    A holder with a checkout id and no project id. Deleting it would be deleting a checkout without
    knowing whose it is -- and the case above is exactly why that matters, since the one thing the
    project id settles is whether the holder is the target. So this is reported, not acted on.
  */
  it("will not act on a holder it cannot attribute to a project", async () => {
    const c = refusing(held({ error: "folder already checked out", checkoutId: "co-holder" }));
    const confirm = vi.fn(yes);
    await expect(addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      confirm,
    )).rejects.toThrow("create checkout failed (409): folder already checked out");

    expect(confirm).not.toHaveBeenCalled();
    expect(c.deleteCheckout).not.toHaveBeenCalled();
  });

  /*
    A 409 that names nobody. Nothing can be deleted, so nothing can be offered: the relay's own
    sentence is the answer, which is what the surfaces above already know how to report.
  */
  it("reports a refusal it cannot act on instead of asking about it", async () => {
    const c = refusing(held({ error: "folder already checked out" }));
    const confirm = vi.fn(yes);
    await expect(addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      confirm,
    )).rejects.toThrow("create checkout failed (409): folder already checked out");

    expect(confirm).not.toHaveBeenCalled();
    expect(c.deleteCheckout).not.toHaveBeenCalled();
  });

  /*
    Once, never in a loop. A second 409 after the holding checkout was deleted is a live competitor
    rather than a stale snapshot, and retrying would be two clients deleting each other's checkouts
    for as long as both keep trying.
  */
  it("recovers once and then reports the second refusal", async () => {
    const c = refusing(held(), held());
    const confirm = vi.fn(yes);
    await expect(addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      confirm,
    )).rejects.toThrow("create checkout failed (409)");

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(c.deleteCheckout).toHaveBeenCalledTimes(1);
    expect(c.createCheckout).toHaveBeenCalledTimes(2);
  });

  it("leaves every other failure alone", async () => {
    const c = refusing(new RelayOrgError("create checkout", 401, { error: "unauthorized" }));
    const confirm = vi.fn(yes);
    await expect(addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      NO_SOURCES,
      c,
      confirm,
    )).rejects.toThrow("create checkout failed (401): unauthorized");

    expect(confirm).not.toHaveBeenCalled();
    expect(c.deleteCheckout).not.toHaveBeenCalled();
  });

  /*
    The snapshot path and the relay path meeting in one add: the tree named a holder, the user agreed
    to take the folder from it, and the create *still* collided -- someone else took it in between.
    That is a new holder and a new decision, so it is asked again rather than moved silently.
  */
  it("asks again when a move the snapshot planned collides with a newer holder", async () => {
    const c = refusing(held({
      error: "folder already checked out",
      projectId: "op-late",
      projectName: "Latecomer",
      checkoutId: "co-late",
    }));
    const confirm = vi.fn(yes);
    const holder = orgProject("op-holder", [checkout("op-holder", "/a", "p-1")]);
    const out = await addFolder(
      { machineId: "m-1", path: "/a", orgProject: orgProject("op-target", []) },
      { projects: [project("p-1", "/a")], org: tree([holder]) },
      c,
      confirm,
    );

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(c.deleteCheckout).toHaveBeenNthCalledWith(1, "co-op-holder");
    expect(c.deleteCheckout).toHaveBeenNthCalledWith(2, "co-late");
    expect(out).toEqual({ kind: "added", projectId: "p-1", path: "/a", checkoutId: "co-new" });
  });
});

describe("addFolder into a local project (#914)", () => {
  const cadre = project("p-cadre", "/work/cadre");
  const target = { projectId: "p-cadre", path: "/work/cadre" };
  const sources = (...projects: ProjectInfo[]): ClaimSources => ({ projects: [cadre, ...projects], org: undefined });

  it("files a free folder under the project", async () => {
    const c = stub();
    const out = await addFolder({ machineId: "m-1", path: "/work/docs", localProject: target }, sources(), c, no);
    expect(c.addDaemonProject).toHaveBeenCalledWith("m-1", "/work/docs", "p-cadre");
    expect(out).toEqual({ kind: "added", projectId: "p-new", path: "/work/docs" });
  });

  it("moves a folder that is its own project without asking -- that emptied project is the point", async () => {
    const c = stub();
    const confirm = vi.fn(no);
    const out = await addFolder(
      { machineId: "m-1", path: "/scratch/api", localProject: target },
      sources(project("p-api", "/scratch/api")),
      c,
      confirm,
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(c.addDaemonProject).toHaveBeenCalledWith("m-1", "/scratch/api", "p-cadre");
    expect(out.kind).toBe("added");
  });

  it("asks before taking a folder from a project that still has other folders, and honours no", async () => {
    // One folder, one project: `docs` is in `notes`' project beside `notes` itself, so taking it is
    // a move out of a project that survives -- the same question a shared workspace asks.
    const notes = project("p-notes", "/work/notes");
    const docs = { ...project("p-docs", "/work/docs"), parentProjectId: "p-notes" };
    const c = stub();
    const confirm = vi.fn(no);
    const out = await addFolder({ machineId: "m-1", path: "/work/docs", localProject: target }, sources(notes, docs), c, confirm);
    expect(confirm).toHaveBeenCalledWith({ kind: "daemon", project: notes });
    expect(out).toEqual({ kind: "cancelled" });
    expect(c.addDaemonProject).not.toHaveBeenCalled();

    const moved = await addFolder({ machineId: "m-1", path: "/work/docs", localProject: target }, sources(notes, docs), c, yes);
    expect(c.addDaemonProject).toHaveBeenCalledWith("m-1", "/work/docs", "p-cadre");
    expect(moved.kind).toBe("added");
  });

  it("is a no-op for a folder already in the project", async () => {
    const c = stub();
    const docs = { ...project("p-docs", "/work/docs"), parentProjectId: "p-cadre" };
    expect(await addFolder({ machineId: "m-1", path: "/work/docs", localProject: target }, sources(docs), c, yes))
      .toEqual({ kind: "already", projectId: "p-docs" });
    expect(await addFolder({ machineId: "m-1", path: "/work/cadre", localProject: target }, sources(), c, yes))
      .toEqual({ kind: "already", projectId: "p-cadre" });
    expect(c.addDaemonProject).not.toHaveBeenCalled();
  });

  it("registers an inferred project's own folder first, then files into it", async () => {
    const c = stub();
    c.addDaemonProject.mockImplementation(async (_m: string, path: string, parentProjectId?: string) =>
      ({ projectId: path === "/scratch/api" ? "p-api" : "p-docs", path, ...(parentProjectId === undefined ? {} : { parentProjectId }) }));
    await addFolder({ machineId: "m-1", path: "/work/docs", localProject: { path: "/scratch/api" } }, sources(), c, yes);
    expect(c.addDaemonProject.mock.calls).toEqual([
      ["m-1", "/scratch/api"],
      ["m-1", "/work/docs", "p-api"],
    ]);
  });

  it("asks before a Browse inside a registered folder takes the root of a project that has others", async () => {
    // `/work/notes/src` is free by its own spelling, but the daemon registers `/work/notes` -- the
    // root of a two-folder project -- so this add would move it.
    const notes = project("p-notes", "/work/notes");
    const docs = { ...project("p-docs", "/work/docs"), parentProjectId: "p-notes" };
    const c = stub();
    const confirm = vi.fn(no);
    const out = await addFolder({ machineId: "m-1", path: "/work/notes/src", localProject: target }, sources(notes, docs), c, confirm);
    expect(confirm).toHaveBeenCalledWith({ kind: "daemon", project: notes });
    expect(out).toEqual({ kind: "cancelled" });
    expect(c.addDaemonProject).not.toHaveBeenCalled();
  });

  it("refuses to report success when the daemon did not file the folder", async () => {
    // A daemon older than `parentProjectId` drops it and registers the folder on its own.
    const c = stub();
    c.addDaemonProject.mockImplementation(async (_m: string, path: string) => ({ projectId: "p-docs", path }));
    await expect(addFolder({ machineId: "m-1", path: "/work/docs", localProject: target }, sources(), c, yes))
      .rejects.toThrow(/too old/);
  });

  it("ignores the local target when an org project is named", async () => {
    const c = stub();
    const op = orgProject("op-1", []);
    await addFolder({ machineId: "m-1", path: "/work/docs", orgProject: op, localProject: target }, { projects: [], org: tree([op]) }, c, yes);
    expect(c.addDaemonProject).toHaveBeenCalledWith("m-1", "/work/docs");
    expect(c.createCheckout).toHaveBeenCalled();
  });
});
