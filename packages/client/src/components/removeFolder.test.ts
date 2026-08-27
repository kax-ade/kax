import { describe, expect, it, vi } from "vitest";
import type { OrgCheckoutInfo, OrgProjectNode } from "@cadre/protocol";
import { checkoutToRetract, removeFolder } from "./removeFolder.js";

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
