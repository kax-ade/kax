import type { OrgTree, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { discoveredFolders } from "./discoveredFolders.js";

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    cwd: "D:/scratch/api",
    name: "",
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive",
    ...over,
  } as SessionSummary;
}

function project(over: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    projectId: "p-1",
    machineId: "m-1",
    name: "cadre",
    path: "C:/work/cadre",
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: {
        isolation: "worktree",
        branches: true,
        aheadBehind: true,
        merge: true,
        fileStatus: true,
        stage: true,
        needsConnection: false,
      },
    },
    defaultRef: "main",
    health: "ok",
    ...over,
  } as ProjectInfo;
}

const NO_ORG: OrgTree | undefined = undefined;

describe("discoveredFolders", () => {
  it("offers a folder sessions run in that nothing has registered", () => {
    const found = discoveredFolders("m-1", {
      sessions: [session(), session({ sessionId: "s-2" })],
      projects: [],
      org: NO_ORG,
    });
    expect(found).toEqual([{ path: "D:/scratch/api", sessionCount: 2 }]);
  });

  it("keeps the path as the machine spells it, not the normalized comparison key", () => {
    const found = discoveredFolders("m-1", {
      sessions: [session({ cwd: "C:\\Users\\ADMIN\\Repo\\" })],
      projects: [],
      org: NO_ORG,
    });
    expect(found.map((f) => f.path)).toEqual(["C:\\Users\\ADMIN\\Repo\\"]);
  });

  it("omits a registered project's folder, and any subtree of it", () => {
    const found = discoveredFolders("m-1", {
      sessions: [
        session({ sessionId: "s-root", cwd: "C:/work/cadre" }),
        session({ sessionId: "s-deep", cwd: "C:/work/cadre/packages/client" }),
        session({ sessionId: "s-else", cwd: "D:/scratch/api" }),
      ],
      projects: [project()],
      org: NO_ORG,
    });
    expect(found.map((f) => f.path)).toEqual(["D:/scratch/api"]);
  });

  it("omits a folder an org checkout claims even with no daemon project behind it", () => {
    const org: OrgTree = {
      workspaces: [
        {
          workspaceId: "ws-1",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [
            {
              projectId: "op-1",
              name: "api",
              createdAt: "2026-06-25T00:00:00.000Z",
              checkouts: [
                {
                  checkoutId: "co-1",
                  machineId: "m-1",
                  // Different separators and case from the session's cwd: the claim compares
                  // through `normalizePath`, so this is the same folder.
                  path: "d:\\scratch\\API",
                  daemonProjectId: null,
                },
              ],
            },
          ],
        },
      ],
    } as unknown as OrgTree;
    const found = discoveredFolders("m-1", { sessions: [session()], projects: [], org });
    expect(found).toEqual([]);
  });

  it("omits a subtree of an org checkout, exactly as it does a subtree of a daemon project", () => {
    const org: OrgTree = {
      workspaces: [
        {
          workspaceId: "ws-1",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [
            {
              projectId: "op-1",
              name: "api",
              createdAt: "2026-06-25T00:00:00.000Z",
              checkouts: [
                { checkoutId: "co-1", machineId: "m-1", path: "D:/scratch/api", daemonProjectId: null },
              ],
            },
          ],
        },
      ],
    } as unknown as OrgTree;
    const found = discoveredFolders("m-1", {
      sessions: [
        session({ sessionId: "s-deep", cwd: "D:/scratch/api/packages/client" }),
        session({ sessionId: "s-near", cwd: "D:/scratch/api-tools" }),
      ],
      projects: [],
      org,
    });
    // The sibling is *not* inside the checkout: a prefix has to end on a path boundary.
    expect(found.map((f) => f.path)).toEqual(["D:/scratch/api-tools"]);
  });

  it("ignores other machines' sessions, and a session with no usable cwd", () => {
    const found = discoveredFolders("m-1", {
      sessions: [
        session({ sessionId: "s-other", machineId: "m-2", cwd: "D:/elsewhere" }),
        session({ sessionId: "s-blank", cwd: "" }),
      ],
      projects: [],
      org: NO_ORG,
    });
    expect(found).toEqual([]);
  });

  it("collapses two spellings of one folder into a single candidate", () => {
    const found = discoveredFolders("m-1", {
      sessions: [session({ cwd: "D:/scratch/api" }), session({ sessionId: "s-2", cwd: "D:\\scratch\\api\\" })],
      projects: [],
      org: NO_ORG,
    });
    expect(found).toHaveLength(1);
  });
});
