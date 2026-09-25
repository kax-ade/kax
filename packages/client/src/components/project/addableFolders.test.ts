import { describe, expect, it } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { addableFolders } from "./addableFolders.js";
import type { ProjectEntry } from "../session-list.js";

function project(projectId: string, path: string, parentProjectId?: string): ProjectInfo {
  return {
    projectId, machineId: "m-1", name: path.split("/").pop()!, path,
    vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } },
    health: "ok",
    ...(parentProjectId === undefined ? {} : { parentProjectId }),
  };
}

function session(id: string, cwd: string, repoRoot?: string): SessionSummary {
  return {
    sessionId: id, machineId: "m-1", vendor: "claude", cwd, name: id, status: "running",
    startedAt: "2026-09-25T09:00:00.000Z", lastSeq: -1, state: "alive",
    ...(repoRoot === undefined ? {} : { repoRoot }),
  };
}

describe("addableFolders (#914)", () => {
  const cadre = project("p-cadre", "C:/work/cadre");
  const entry: ProjectEntry = {
    key: "p-cadre", name: "cadre", path: "C:/work/cadre", kind: "registered", sessionCount: 0,
    checkouts: [{ project: cadre }, { project: project("p-docs", "C:/work/docs", "p-cadre") }], health: "ok",
  };

  it("offers other projects' folders and detected folders, never one already in the project", () => {
    const folders = addableFolders({
      entry,
      machineId: "m-1",
      projects: [
        cadre,
        project("p-docs", "C:/work/docs", "p-cadre"),
        project("p-notes", "C:/work/notes"),
        project("p-sub", "C:/work/sub", "p-notes"),
      ],
      discovered: [
        { machineId: "m-1", path: "D:/scratch/api", name: "api", sessionCount: 2, lastActiveAt: "" },
        { machineId: "m-2", path: "D:/elsewhere", name: "elsewhere", sessionCount: 1, lastActiveAt: "" },
      ],
      sessions: [session("a", "E:/wt/notes-fix", "C:/work/notes"), session("b", "C:/work/cadre")],
    });
    expect(folders.map((folder) => [folder.path, folder.sessionCount])).toEqual([
      ["C:/work/notes", 1],
      ["C:/work/sub", 0],
      ["D:/scratch/api", 2],
    ]);
  });
});
