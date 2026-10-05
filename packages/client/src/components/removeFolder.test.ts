import { describe, expect, it, vi } from "vitest";
import type { OrgCheckoutInfo, OrgProjectNode } from "@cadre/protocol";
import { checkoutToRetract, removeFolder, unfileFolder, UnfileReAddError } from "./removeFolder.js";

function checkout(over: Partial<OrgCheckoutInfo>): OrgCheckoutInfo {
  return {
    checkoutId: "co-1",
    projectId: "op-1",
    machineId: "m-1",
    path: "C:/work/cadre",
    daemonProjectId: "dp-1",
    createdAt: "2026-08-27T00:00:00.000Z",
    ...over,
  };
}

function org(checkouts: OrgCheckoutInfo[]): OrgProjectNode {
  return {
    projectId: "op-1",
    workspaceId: "w-1",
    name: "cadre",
    createdAt: "2026-08-27T00:00:00.000Z",
    checkouts,
  };
}

function controller() {
  return { removeProject: vi.fn(), deleteCheckout: vi.fn(async () => {}) };
}

describe("removing a folder", () => {
  /**
   * The reported bug, end to end.
   *
   * A folder removed from a machine left the org checkout standing, and `candidatePaths` reads
   * `orgProject.checkouts` — so the sidebar kept drawing a host row for a machine with no sessions
   * and no project. On a machine outside the roster that row is named by its raw id, which is how
   * this surfaced: a row reading `cmt9n1b3b0009a1aomsxfr570` for a folder already removed.
   */
  it("retracts the org checkout that stood for the folder", async () => {
    const c = controller();
    const result = await removeFolder(
      { machineId: "m-1", projectId: "dp-1", path: "C:/work/cadre", orgProject: org([checkout({})]) },
      c,
    );

    expect(c.removeProject).toHaveBeenCalledWith("dp-1");
    expect(c.deleteCheckout).toHaveBeenCalledWith("co-1");
    expect(result.checkoutId).toBe("co-1");
  });

  /**
   * A local context has no second record, so there is nothing to retract and nothing to report as
   * failed. Asserted because the obvious implementation — always call `deleteCheckout` — would throw
   * on the commonest case there is.
   */
  it("removes a folder with no org project without touching any checkout", async () => {
    const c = controller();
    const result = await removeFolder(
      { machineId: "m-1", projectId: "dp-1", path: "C:/work/cadre" },
      c,
    );

    expect(c.removeProject).toHaveBeenCalledWith("dp-1");
    expect(c.deleteCheckout).not.toHaveBeenCalled();
    expect(result.checkoutId).toBeUndefined();
  });

  /**
   * **Another machine's checkout of the same project is left alone.** Two machines holding one
   * project at the same path is the ordinary shape of an org project, so a match on path alone would
   * retract somebody else's row — turning a folder removal on this box into a folder disappearing
   * from a colleague's.
   */
  it("never retracts a checkout belonging to another machine", async () => {
    const c = controller();
    await removeFolder(
      {
        machineId: "m-1",
        projectId: "dp-1",
        path: "C:/work/cadre",
        orgProject: org([
          checkout({ checkoutId: "co-theirs", machineId: "m-2", daemonProjectId: "dp-2" }),
        ]),
      },
      c,
    );

    expect(c.deleteCheckout).not.toHaveBeenCalled();
  });

  /**
   * A checkout created while the machine was offline never resolved a `daemonProjectId`, which
   * `indexOrg` describes as an ordinary state rather than a corrupt one. It is still this folder's
   * checkout, so the path is the fallback key.
   */
  it("matches an unresolved checkout by path", () => {
    expect(
      checkoutToRetract({
        machineId: "m-1",
        projectId: "dp-1",
        path: "C:\\work\\cadre",
        orgProject: org([checkout({ checkoutId: "co-unresolved", daemonProjectId: null })]),
      }),
    ).toBe("co-unresolved");
  });

  /**
   * `daemonProjectId` wins over the path, because it is the precise link the relay recorded. With
   * two checkouts on this machine at the same path — which a half-finished move can leave — matching
   * on path first would pick whichever happened to be stored first.
   */
  it("prefers the checkout linked to this daemon project over a same-path one", () => {
    expect(
      checkoutToRetract({
        machineId: "m-1",
        projectId: "dp-1",
        path: "C:/work/cadre",
        orgProject: org([
          checkout({ checkoutId: "co-stale", daemonProjectId: null }),
          checkout({ checkoutId: "co-linked", daemonProjectId: "dp-1" }),
        ]),
      }),
    ).toBe("co-linked");
  });

  /**
   * An empty path matches nothing rather than everything. `normalizePath("")` is `""`, so a request
   * naming no folder would otherwise retract any checkout whose path normalized to the same.
   */
  it("retracts nothing when the request names no path and nothing is linked", () => {
    expect(
      checkoutToRetract({
        machineId: "m-1",
        projectId: "dp-other",
        path: "",
        orgProject: org([checkout({ checkoutId: "co-1", path: "", daemonProjectId: null })]),
      }),
    ).toBeUndefined();
  });
});

describe("unfiling a folder", () => {
  /** Records the order the calls were made in, which is the property the local arm exists for. */
  function unfileController() {
    const calls: string[] = [];
    let landRemove: () => void = () => {};
    const removed = new Promise<void>((resolve) => { landRemove = resolve; });
    return {
      calls,
      landRemove: () => landRemove(),
      controller: {
        removeDaemonProject: vi.fn(async (projectId: string) => { calls.push(`remove ${projectId}`); await removed; calls.push(`removed ${projectId}`); }),
        addDaemonProject: vi.fn(async (machineId: string, path: string) => { calls.push(`add ${machineId} ${path}`); return { projectId: "dp-new", path }; }),
        deleteCheckout: vi.fn(async (checkoutId: string) => { calls.push(`delete ${checkoutId}`); }),
      },
    };
  }

  /*
    A workspace project files a folder with the relay's checkout row, so that row is the whole of an
    unfile. The machine's record is what makes the folder usable and is kept -- the rule a move
    between projects already follows.
  */
  it("retracts only the checkout of a workspace project's folder, and leaves the machine alone", async () => {
    const { controller, calls } = unfileController();
    const result = await unfileFolder(
      { machineId: "m-1", projectId: "dp-1", path: "C:/work/cadre", orgProject: org([checkout({})]) },
      controller,
    );

    expect(result).toEqual({ kind: "checkout", checkoutId: "co-1" });
    expect(calls).toEqual(["delete co-1"]);
  });

  it("uses the checkout the caller names rather than matching one", async () => {
    const { controller } = unfileController();
    await unfileFolder(
      { machineId: "m-1", projectId: "dp-1", path: "C:/work/cadre", checkoutId: "co-held", orgProject: org([checkout({})]) },
      controller,
    );
    expect(controller.deleteCheckout).toHaveBeenCalledWith("co-held");
  });

  it("does nothing to a workspace folder no checkout files under the project", async () => {
    const { controller, calls } = unfileController();
    const result = await unfileFolder(
      { machineId: "m-1", projectId: "dp-1", path: "C:/work/cadre", orgProject: org([]) },
      controller,
    );
    expect(result).toEqual({ kind: "nothing" });
    expect(calls).toEqual([]);
  });

  /*
    A local project files a folder with the daemon's `parentProjectId`, which `add_filed(None)` will
    not clear -- so the folder is removed and registered again with no parent.

    **The add must wait for the removal to land.** The daemon runs each project command in its own
    task, so an add sent alongside the remove could be handled first: answered "already registered",
    and then the remove forgets the folder outright. Asserted on the order the calls were *made*, with
    the removal held open, so a version that fired both at once goes red here.
  */
  it("re-registers a local folder as its own project, only once the daemon has removed it", async () => {
    const { controller, calls, landRemove } = unfileController();
    const pending = unfileFolder({ machineId: "m-1", projectId: "dp-filed", path: "/work/docs" }, controller);

    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toEqual(["remove dp-filed"]);

    landRemove();
    await expect(pending).resolves.toEqual({ kind: "own-project", projectId: "dp-new" });
    expect(calls).toEqual(["remove dp-filed", "removed dp-filed", "add m-1 /work/docs"]);
    // No parent: that is what "a project of its own" is. A parent here would re-file it.
    expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/work/docs");
    expect(controller.deleteCheckout).not.toHaveBeenCalled();
  });

  // The removal has landed by then, so the folder is off the machine -- a different failure from the
  // one below, and one a caller must be able to tell apart to say so. Found by review.
  it("marks a failed re-registration as the folder now being off the machine", async () => {
    const { controller, landRemove } = unfileController();
    controller.addDaemonProject.mockRejectedValueOnce(new Error("no connection to this machine"));
    landRemove();
    const failure = await unfileFolder({ machineId: "m-1", projectId: "dp-filed", path: "/work/docs" }, controller)
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(UnfileReAddError);
    expect((failure as Error).message).toBe("no connection to this machine");
  });

  it("does not re-register a local folder whose removal failed", async () => {
    const { controller } = unfileController();
    controller.removeDaemonProject.mockRejectedValueOnce(new Error("only the machine's owner can change its projects"));
    await expect(unfileFolder({ machineId: "m-1", projectId: "dp-filed", path: "/work/docs" }, controller))
      .rejects.toThrow(/machine's owner/);
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    await expect(unfileFolder({ machineId: "m-1", projectId: "dp-filed", path: "/work/docs" }, {
      ...controller,
      removeDaemonProject: vi.fn(async () => { throw new Error("refused"); }),
    })).rejects.not.toBeInstanceOf(UnfileReAddError);
  });
});
