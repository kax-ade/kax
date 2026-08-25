import { describe, expect, it } from "vitest";
import type { OrgCheckoutInfo, OrgProjectNode, OrgTree, ProjectInfo } from "@cadre/protocol";
import { RelayOrgError } from "../relay/org.js";
import { claimFor, claimProjectId, claimProjectName, relayHeldClaim } from "./folderClaims.js";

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

/*
  The relay's own answer to "who holds this folder", read off the refusal it sent.

  Different in provenance from `claimFor` and therefore in what it can be trusted for: that one
  reads a snapshot which may be stale, this one reads the row the relay refused to write beside.
*/
describe("relayHeldClaim", () => {
  function refusal(status: number, body: Record<string, unknown>): RelayOrgError {
    return new RelayOrgError("create checkout", status, body);
  }

  it("names the holder a 409 disclosed", () => {
    const claim = relayHeldClaim(refusal(409, {
      error: "folder already checked out",
      projectId: "op-holder",
      projectName: "Cadre",
      checkoutId: "co-holder",
    }));

    expect(claim).toEqual({
      kind: "relay",
      projectId: "op-holder",
      projectName: "Cadre",
      checkoutId: "co-holder",
    });
    expect(claimProjectId(claim!)).toBe("op-holder");
    expect(claimProjectName(claim!)).toBe("Cadre");
  });

  /*
    The race shape: the holder was deleted or re-pointed between the insert skipping and the relay
    reading it back, so the 409 carries its sentence and nothing else. There is no checkout to
    delete, so there is no move to offer -- and a confirm whose affirmative cannot act is worse than
    the refusal reported plainly.
  */
  it("declines to name a holder the 409 did not name", () => {
    expect(relayHeldClaim(refusal(409, { error: "folder already checked out" }))).toBeUndefined();
  });

  it("declines a body whose checkout id is not a usable string", () => {
    expect(relayHeldClaim(refusal(409, { checkoutId: 7, projectId: "op-holder" }))).toBeUndefined();
    expect(relayHeldClaim(refusal(409, { checkoutId: "", projectId: "op-holder" }))).toBeUndefined();
  });

  /*
    **A checkout id without a project id is not actionable**, and this is the one field the reader
    is strict about beyond the id it deletes. The project id is what settles whether the holder is
    the project the caller is adding to -- in which case the folder is already filed and deleting
    the "holder" would delete the answer. A holder that cannot be attributed cannot be moved.
  */
  it("declines a holder it cannot attribute to a project", () => {
    expect(relayHeldClaim(refusal(409, { checkoutId: "co-holder", projectName: "Cadre" }))).toBeUndefined();
    expect(relayHeldClaim(refusal(409, { checkoutId: "co-holder", projectId: 12 }))).toBeUndefined();
  });

  /*
    The name, by contrast, is read on its own and its absence changes nothing: the dialog names the
    holder generically and the move stays on offer. A parsed body is not a promise, and the issue's
    own note is explicit that a missing `projectName` is not an error.
  */
  it("keeps the move on offer when only the name is malformed", () => {
    const claim = relayHeldClaim(refusal(409, { checkoutId: "co-holder", projectId: "op-holder", projectName: 12 }));
    expect(claim).toEqual({ kind: "relay", projectId: "op-holder", projectName: undefined, checkoutId: "co-holder" });
    expect(claimProjectName(claim!)).toBeUndefined();
  });

  it("is not interested in any other refusal", () => {
    expect(relayHeldClaim(refusal(401, { checkoutId: "co-holder", projectId: "op-holder" }))).toBeUndefined();
    expect(relayHeldClaim(new Error("create checkout failed (409)"))).toBeUndefined();
    expect(relayHeldClaim("create checkout failed (409)")).toBeUndefined();
    expect(relayHeldClaim(undefined)).toBeUndefined();
  });
});
