import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { buildChatListModel } from "./session-list.js";
import { importLocalFolders, inferredFoldersFor } from "./localFolders.js";
import type { AddFolderController } from "./addFolder.js";

/**
 * #944: a local workspace lists what the user created or imported, and "Import all local sessions"
 * brings the rest in under #933's rules.
 */

const MACHINE: MachineInfo = { machineId: "m-1", name: "box", online: true, capabilities: [], lastSeenAt: "2026-09-25T09:00:00.000Z" };

function session(sessionId: string, cwd: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd,
    name: "",
    status: "running",
    startedAt: "2026-09-25T09:00:00.000Z",
    lastSeq: -1,
    state: "dead",
    ...over,
  };
}

function project(projectId: string, path: string, over: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    projectId,
    machineId: "m-1",
    name: path.split("/").pop()!,
    path,
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
    ...over,
  };
}

/** Mirrored sessions in three folders, two of them one repository through a worktree. */
const SESSIONS = [
  session("a", "C:/work/api", { repoRoot: "C:/work/api" }),
  session("b", "C:/work/api/.claude/worktrees/fix", { repoRoot: "C:/work/api" }),
  session("c", "E:/wt/api-feature", { repoRoot: "C:/work/api" }),
  session("d", "C:/scratch/notes"),
];

function model(inferredFolders: "all" | ReadonlySet<string> | undefined, projects: ProjectInfo[] = [], sessions = SESSIONS) {
  return buildChatListModel({
    machines: [MACHINE],
    sessions,
    projects,
    transcripts: new Map(),
    contextKind: "local",
    ...(inferredFolders === undefined ? {} : { inferredFolders }),
  });
}

describe("inferredFolders (#944)", () => {
  it("lists no project for discovered sessions on a fresh install", () => {
    const fresh = model(inferredFoldersFor([]));
    expect(fresh.entries).toEqual([]);
    // Nothing is listed, so no host carries those sessions either -- and no bucket draws a heading.
    expect(fresh.buckets).toEqual([]);
    expect(fresh.hosts.flatMap((host) => host.sessions)).toEqual([]);
  });

  it("still reports every unclaimed folder as discovered, grouped by repository", () => {
    const fresh = model(inferredFoldersFor([]));
    expect(fresh.discovered.map((folder) => [folder.path, folder.sessionCount])).toEqual([
      ["C:/work/api", 3],
      ["C:/scratch/notes", 1],
    ]);
  });

  it("lists exactly the kept folders on an upgraded install, and none that appear later", () => {
    const kept = model(inferredFoldersFor(["cwd:c:/work/api"]));
    expect(kept.entries.map((entry) => [entry.key, entry.kind, entry.sessionCount])).toEqual([
      ["cwd:c:/work/api", "inferred", 3],
    ]);
    expect(kept.discovered).toHaveLength(2);
  });

  it("lists every folder for a caller that says nothing, which is the view before #944", () => {
    expect(model(undefined).entries.map((entry) => entry.key)).toEqual(["cwd:c:/work/api", "cwd:c:/scratch/notes"]);
  });

  it("lists a registered project's sessions whatever the kept set says", () => {
    const registered = model(inferredFoldersFor([]), [project("p-api", "C:/work/api")]);
    expect(registered.entries.map((entry) => [entry.key, entry.kind, entry.sessionCount])).toEqual([
      ["p-api", "registered", 3],
    ]);
  });

  it("answers the same set for the same array, so a memoized model is not rebuilt", () => {
    const keys = ["cwd:c:/work/api"];
    expect(inferredFoldersFor(keys)).toBe(inferredFoldersFor(keys));
  });
});

describe("importLocalFolders (#944)", () => {
  /**
   * A daemon registry in miniature: one project per repository root, returned again on a re-add --
   * the answer `ProjectRegistry::add` gives, which is what makes #933's rules the daemon's.
   */
  function registry(roots: Record<string, string> = {}) {
    const projects: ProjectInfo[] = [];
    const controller: AddFolderController = {
      addDaemonProject: vi.fn(async (_machineId: string, path: string) => {
        const root = roots[path] ?? path;
        let held = projects.find((p) => p.path === root);
        if (!held) {
          held = project(`p-${projects.length + 1}`, root);
          projects.push(held);
        }
        return { projectId: held.projectId, path: held.path };
      }),
      createCheckout: vi.fn(),
      deleteCheckout: vi.fn(),
    };
    return { projects, controller };
  }

  it("registers each discovered folder once, the worktree sessions under the repository", async () => {
    const { projects, controller } = registry();
    const found = model(inferredFoldersFor([])).discovered;
    const result = await importLocalFolders(found, { projects, org: undefined }, controller);

    expect(result.failed).toEqual([]);
    expect(projects.map((p) => p.path)).toEqual(["C:/work/api", "C:/scratch/notes"]);
    // And the model now lists both as projects, with the worktree sessions in the repository's.
    const after = model(inferredFoldersFor([]), projects);
    expect(after.entries.map((entry) => [entry.path, entry.kind, entry.sessionCount])).toEqual([
      ["C:/work/api", "registered", 3],
      ["C:/scratch/notes", "registered", 1],
    ]);
    expect(after.discovered).toEqual([]);
  });

  it("is idempotent: a second run is handed nothing and sends nothing", async () => {
    const { projects, controller } = registry();
    await importLocalFolders(model(inferredFoldersFor([])).discovered, { projects, org: undefined }, controller);
    const calls = vi.mocked(controller.addDaemonProject).mock.calls.length;

    const again = model(inferredFoldersFor([]), projects).discovered;
    const result = await importLocalFolders(again, { projects, org: undefined }, controller);
    expect(result).toEqual({ added: [], already: [], failed: [] });
    expect(vi.mocked(controller.addDaemonProject).mock.calls.length).toBe(calls);
    expect(projects).toHaveLength(2);
  });

  it("sends nothing for a stale list naming folders a project already holds", async () => {
    const { projects, controller } = registry();
    const stale = model(inferredFoldersFor([])).discovered;
    await importLocalFolders(stale, { projects, org: undefined }, controller);
    vi.mocked(controller.addDaemonProject).mockClear();

    const result = await importLocalFolders(stale, { projects, org: undefined }, controller);
    expect(result.already).toEqual(["C:/work/api", "C:/scratch/notes"]);
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("reports two folders the daemon files as one project as one project", async () => {
    // An older daemon sends no `repoRoot`, so a subfolder is discovered on its own; the registry
    // stores its repository root and answers with the project it already holds.
    const { projects, controller } = registry({ "C:/work/api/packages/client": "C:/work/api" });
    const found = [
      { machineId: "m-1", path: "C:/work/api" },
      { machineId: "m-1", path: "C:/work/api/packages/client" },
    ];
    const result = await importLocalFolders(found, { projects: [], org: undefined }, controller);
    expect(result.added).toEqual([{ path: "C:/work/api", projectId: "p-1" }]);
    expect(result.already).toEqual(["C:/work/api/packages/client"]);
    expect(projects).toHaveLength(1);
  });

  it("records a failed folder and carries on with the rest", async () => {
    const { projects, controller } = registry();
    vi.mocked(controller.addDaemonProject).mockRejectedValueOnce(new Error("not a directory"));
    const result = await importLocalFolders(model(inferredFoldersFor([])).discovered, { projects, org: undefined }, controller);
    expect(result.failed).toEqual([{ path: "C:/work/api", message: "not a directory" }]);
    expect(result.added.map((added) => added.path)).toEqual(["C:/scratch/notes"]);
  });

  /**
   * Each add goes through whatever workspace is active when it is sent, so a switch to a shared one
   * mid-import must end the import there: no later folder is sent into it, and each is reported.
   */
  it("stops before the next folder once the workspace is no longer the local one", async () => {
    const { projects, controller } = registry();
    let local = true;
    const add = controller.addDaemonProject as ReturnType<typeof vi.fn>;
    const inner = add.getMockImplementation()!;
    // The switch happens while the first add is in flight.
    add.mockImplementationOnce(async (...args: Parameters<typeof inner>) => { local = false; return inner(...args); });
    const result = await importLocalFolders(model(inferredFoldersFor([])).discovered, { projects, org: undefined }, controller, {
      stillLocal: () => local,
      stoppedMessage: "stopped",
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(result.added.map((added) => added.path)).toEqual(["C:/work/api"]);
    expect(result.failed).toEqual([{ path: "C:/scratch/notes", message: "stopped" }]);
  });
});
