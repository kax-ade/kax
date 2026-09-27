import { describe, expect, it } from "vitest";
import type { MachineInfo, ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { buildChatListModel } from "./session-list.js";
import { buildSidebarTree, entryKeyForSession, foldersForEntry, type SidebarTreeInput } from "./sidebar-tree.js";
import { resolveActiveMachine } from "./use-sidebar-tree.js";
import type { HostGroup } from "./session-list.js";
import { DEFAULT_MACHINE_SESSION_VIEW, type MachineSessionView } from "../store/machineSessionView.js";
import { projectPinKey } from "../store/pins.js";
import { sessionPinKey } from "../store/sessionPins.js";

const NOW = Date.parse("2026-06-15T12:00:00.000Z");

function machine(machineId: string, name: string, online = true): MachineInfo {
  return { machineId, name, online, capabilities: [], lastSeenAt: "2026-06-15T09:00:00.000Z" };
}

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: sessionId,
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    modifiedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive" as const,
    ...over,
  };
}

function project(projectId: string, name: string, path: string, machineId = "m-1"): ProjectInfo {
  return {
    projectId, machineId, name, path,
    vcs: {
      kind: "git", refKind: "branch",
      capabilities: { isolation: "worktree", branches: true, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
  };
}

function worktree(projectId: string, path: string, ref: string, isPrimary = false): WorktreeInfo {
  return {
    worktreeId: `wt-${ref}`, projectId, ref, path, isPrimary,
    status: { state: "clean", changedFiles: 0 },
  };
}

/** The whole pipeline, the way the sidebar runs it: chat-list model, then display tree. */
function tree(over: {
  machines?: MachineInfo[];
  sessions?: SessionSummary[];
  projects?: ProjectInfo[];
  worktrees?: Map<string, WorktreeInfo[]>;
  machineId?: string;
  view?: Partial<MachineSessionView>;
  pinnedSessions?: Record<string, true>;
  pinnedProjects?: Record<string, true>;
  keepSessionId?: string;
} = {}) {
  const worktrees = over.worktrees ?? new Map<string, WorktreeInfo[]>();
  const model = buildChatListModel({
    machines: over.machines ?? [machine("m-1", "Studio")],
    sessions: over.sessions ?? [],
    projects: over.projects ?? [],
    // The same listing the tree gets: the fold has to happen where the entry is *assigned*, so a
    // tree built over a model that never saw the worktrees would group a sibling checkout apart.
    worktrees,
    transcripts: new Map(),
  });
  const input: SidebarTreeInput = {
    model,
    machineId: "machineId" in over ? over.machineId : "m-1",
    view: { ...DEFAULT_MACHINE_SESSION_VIEW, ...over.view },
    worktrees,
    transcripts: new Map(),
    now: NOW,
    keepSessionId: over.keepSessionId,
    pinnedSessions: over.pinnedSessions,
    pinnedProjects: over.pinnedProjects,
  };
  return buildSidebarTree(input);
}

const names = (result: { groups: { name: string }[] }) => result.groups.map((group) => group.name);
const rows = (result: { groups: { sessions: SessionSummary[] }[] }) =>
  result.groups.map((group) => group.sessions.map((s) => s.sessionId));

describe("buildSidebarTree", () => {
  it("groups one machine's sessions under the projects they belong to", () => {
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre"), project("p-arkive", "arkive", "C:/work/arkive")],
      sessions: [
        session("a", { cwd: "C:/work/cadre", modifiedAt: "2026-06-15T11:00:00.000Z" }),
        session("b", { cwd: "C:/work/arkive", modifiedAt: "2026-06-15T10:00:00.000Z" }),
      ],
    });
    expect(names(result)).toEqual(["cadre", "arkive"]);
    expect(rows(result)).toEqual([["a"], ["b"]]);
  });

  it("folds a sibling worktree into the project it was cut from", () => {
    // The defining case. `projectIdForCwd` matches by path prefix and deliberately refuses
    // `C:/work/cadre-sidebar` against `C:/work/cadre`, so without the worktree record these are two
    // look-alike projects rather than one.
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      worktrees: new Map([["p-cadre", [
        worktree("p-cadre", "C:/work/cadre", "main", true),
        worktree("p-cadre", "C:/work/cadre-sidebar", "feat/sidebar"),
      ]]]),
      sessions: [
        session("a", { cwd: "C:/work/cadre" }),
        session("b", { cwd: "C:/work/cadre-sidebar" }),
      ],
    });
    expect(names(result)).toEqual(["cadre"]);
    expect(rows(result)).toEqual([["a", "b"]]);
    // And the worktree is not listed as a folder of the project either (#914).
    expect(result.groups[0]!.folders.map((f) => f.path)).toEqual(["C:/work/cadre"]);
  });

  it("files a worktree's sessions under the checkout it was cut from when grouping by folder", () => {
    // #914: a heading in this mode is a *folder*, and a worktree is not one. It used to get a heading
    // of its own here, which showed one repository as several folders.
    const result = tree({
      view: { groupBy: "folder" },
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      worktrees: new Map([["p-cadre", [worktree("p-cadre", "C:/work/cadre-sidebar", "feat/sidebar")]]]),
      sessions: [
        session("a", { cwd: "C:/work/cadre", modifiedAt: "2026-06-15T11:00:00.000Z" }),
        session("b", { cwd: "C:/work/cadre-sidebar", modifiedAt: "2026-06-15T10:00:00.000Z" }),
      ],
    });
    expect(names(result)).toEqual(["cadre"]);
    expect(rows(result)).toEqual([["a", "b"]]);
    expect(result.groups.map((group) => group.entryKey)).toEqual(["p-cadre"]);
  });

  it("places a worktree outside the repository by the repo root the daemon resolved", () => {
    // No worktree listing at all -- nobody asked for one -- and the worktree is not under the
    // repository's path. `repoRoot` is git's own answer, and it is enough on its own (#914).
    for (const groupBy of ["project", "folder"] as const) {
      const result = tree({
        view: { groupBy },
        projects: [project("p-cadre", "cadre", "C:/work/cadre")],
        sessions: [
          session("a", { cwd: "C:/work/cadre" }),
          session("b", { cwd: "D:/elsewhere/cadre-sidebar", repoRoot: "C:/work/cadre" }),
        ],
      });
      expect(names(result)).toEqual(["cadre"]);
      expect(rows(result)[0]!.sort()).toEqual(["a", "b"]);
    }
  });

  it("groups an unregistered repository's worktrees and subdirectories as one folder", () => {
    // Nothing registered: every session is inferred, and keyed on the raw cwd each worktree -- the
    // in-repo `.claude/worktrees/x` one and the one elsewhere on disk -- was a project of its own.
    const result = tree({
      sessions: [
        session("main", { cwd: "C:/work/api", repoRoot: "C:/work/api" }),
        session("inside", { cwd: "C:/work/api/.claude/worktrees/fix", repoRoot: "C:/work/api" }),
        session("outside", { cwd: "E:/wt/api-feature", repoRoot: "C:/work/api" }),
        session("deep", { cwd: "C:/work/api/packages/x", repoRoot: "C:/work/api" }),
      ],
    });
    expect(names(result)).toEqual(["api"]);
    expect(rows(result)[0]!.sort()).toEqual(["deep", "inside", "main", "outside"]);
  });

  it("lists a registered project with no sessions, but never an inferred one", () => {
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre"), project("p-idle", "idle", "C:/work/idle")],
      sessions: [session("a", { cwd: "C:/work/cadre" }), session("b", { cwd: "C:/scratch/loose" })],
    });
    // `loose` is inferred and has a session, so it is listed; `idle` is registered and empty, and is
    // listed because the `+` that starts its first chat lives on its heading.
    expect(names(result).sort()).toEqual(["cadre", "idle", "loose"]);
    const idle = result.groups.find((group) => group.name === "idle")!;
    expect(idle.sessions).toEqual([]);
    expect(idle.sessionCount).toBe(0);
  });

  /**
   * **Archived conversations leave the list**, which is the whole of what filing one is for.
   *
   * `done` used to be a sink: the row stayed where its own recency put it, greyed and struck
   * through, so the list was exactly as long afterwards. The count is what replaces it -- the only
   * thing on screen saying the archive is not empty.
   */
  it("takes archived sessions out of the groups and counts them instead", () => {
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      sessions: [session("live"), session("filed", { done: true })],
    });
    expect(rows(result)).toEqual([["live"]]);
    expect(result.archivedCount).toBe(1);
    // Not counted against the horizon's "the window is hiding everything" case either: an archived
    // conversation is not being hidden by a window, and offering to widen one would not bring it back.
    expect(result.heldCount).toBe(1);
  });

  /**
   * A project whose every conversation is filed **draws no heading**, unless it is registered.
   *
   * The buckets come from the chat-list model, which mints one only for an entry that holds
   * sessions -- so a bucket that filters down to nothing is exactly this case, and keeping it left a
   * heading with no rows under it: the archive leaking back into the list it was meant to leave. A
   * registered project keeps its empty group for its own reason, which is that the `+` starting its
   * first chat lives there.
   */
  it("draws no heading for an inferred folder whose sessions are all archived", () => {
    const result = tree({
      sessions: [session("filed", { cwd: "D:/scratch/loose", done: true })],
    });
    expect(result.groups).toEqual([]);
    expect(result.archivedCount).toBe(1);
  });

  it("still lists a registered project whose sessions are all archived", () => {
    // It has a `+` on it, so it is where the next conversation starts -- which is a claim about the
    // project rather than about what happens to be in it.
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      sessions: [session("filed", { cwd: "C:/work/cadre", done: true })],
    });
    expect(names(result)).toEqual(["cadre"]);
    expect(rows(result)).toEqual([[]]);
  });

  it("keeps an archived session out of the pinned band, pin or no pin", () => {
    // Archiving wins over pinning, and the pin is deliberately *not* cleared: unarchiving puts the
    // row back where its owner left it rather than quietly dropping a preference they set.
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      sessions: [session("live"), session("filed", { done: true })],
      pinnedSessions: { [sessionPinKey("m-1", "filed")]: true },
    });
    expect(result.pinnedSessions).toEqual([]);
    expect(result.archivedCount).toBe(1);
  });

  it("hoists pinned sessions without removing them from their group", () => {
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      sessions: [session("a"), session("b")],
      pinnedSessions: { [sessionPinKey("m-1", "b")]: true },
    });
    expect(result.pinnedSessions.map((s) => s.sessionId)).toEqual(["b"]);
    expect(rows(result)[0]).toContain("b");
  });

  it("sorts a pinned project above a more recently active one", () => {
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre"), project("p-arkive", "arkive", "C:/work/arkive")],
      sessions: [
        session("a", { cwd: "C:/work/cadre", modifiedAt: "2026-06-15T11:00:00.000Z" }),
        session("b", { cwd: "C:/work/arkive", modifiedAt: "2026-06-15T10:00:00.000Z" }),
      ],
      pinnedProjects: { [projectPinKey("p-arkive")]: true },
    });
    expect(names(result)).toEqual(["arkive", "cadre"]);
  });

  it("counts what the horizon hid, and keeps the open session regardless", () => {
    const stale = { modifiedAt: "2026-01-01T00:00:00.000Z", startedAt: "2026-01-01T00:00:00.000Z" };
    const result = tree({
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      sessions: [session("old", stale), session("older", stale)],
      keepSessionId: "old",
      view: { window: "7d" },
    });
    const group = result.groups[0]!;
    expect(group.sessions.map((s) => s.sessionId)).toEqual(["old"]);
    // Pre-horizon, so narrowing the window never reads as sessions having been lost.
    expect(group.sessionCount).toBe(2);
  });

  it("shows only the selected machine, and nothing at all without one", () => {
    const over = {
      machines: [machine("m-1", "Studio"), machine("m-2", "Laptop")],
      projects: [project("p-cadre", "cadre", "C:/work/cadre"), project("p-two", "other", "C:/other", "m-2")],
      sessions: [session("a"), session("b", { machineId: "m-2", cwd: "C:/other" })],
    };
    expect(rows(tree({ ...over, machineId: "m-1" }))).toEqual([["a"]]);
    expect(rows(tree({ ...over, machineId: "m-2" }))).toEqual([["b"]]);
    expect(tree({ ...over, machineId: undefined }))
      .toEqual({ pinnedSessions: [], groups: [], naming: false, heldCount: 0, archivedCount: 0 });
  });
});

describe("entryKeyForSession", () => {
  const model = () => buildChatListModel({
    machines: [machine("m-1", "Studio")],
    projects: [project("p-cadre", "cadre", "C:/work/cadre")],
    worktrees: new Map([["p-cadre", [worktree("p-cadre", "C:/work/cadre-sidebar", "feat/sidebar")]]]),
    sessions: [session("a", { cwd: "C:/work/cadre" }), session("b", { cwd: "C:/work/cadre-sidebar" })],
    transcripts: new Map(),
  });

  it("reads the project straight out of the model's own buckets", () => {
    expect(entryKeyForSession(model(), "a", "m-1")).toBe("p-cadre");
    // The worktree session resolves to the *same* project, which is the whole point of the fold:
    // focusing it must not re-root the explorer at a look-alike project of its own.
    expect(entryKeyForSession(model(), "b", "m-1")).toBe("p-cadre");
  });

  it("has no answer for no session, or one the model is not carrying", () => {
    expect(entryKeyForSession(model(), undefined, "m-1")).toBeUndefined();
    expect(entryKeyForSession(model(), "nobody", "m-1")).toBeUndefined();
    expect(entryKeyForSession(model(), "a", undefined)).toBeUndefined();
  });

  it("does not answer with another machine's session of the same id", () => {
    // Session ids are minted per daemon, so two machines can carry the same one -- which is why
    // `sessionPins` keys on the pair. Matching on the id alone derived the project of whichever
    // machine was bucketed first and re-rooted the explorer at the wrong checkout.
    const both = buildChatListModel({
      machines: [machine("m-1", "Studio"), machine("m-2", "Laptop")],
      projects: [project("p-cadre", "cadre", "C:/work/cadre"), project("p-arkive", "arkive", "D:/arkive", "m-2")],
      sessions: [
        session("s1", { machineId: "m-1", cwd: "C:/work/cadre" }),
        session("s1", { machineId: "m-2", cwd: "D:/arkive" }),
      ],
      transcripts: new Map(),
    });
    expect(entryKeyForSession(both, "s1", "m-1")).toBe("p-cadre");
    expect(entryKeyForSession(both, "s1", "m-2")).toBe("p-arkive");
  });
});

describe("resolveActiveMachine", () => {
  const host = (machineId: string, name: string, online: boolean): HostGroup =>
    ({ machineId, name, online, sessions: [], paths: [], known: true, seeded: false });

  it("keeps the stored machine while the roster still has it", () => {
    const hosts = [host("m-1", "Studio", true), host("m-2", "Laptop", true)];
    expect(resolveActiveMachine(hosts, "m-2")?.machineId).toBe("m-2");
  });

  it("falls back to the first online machine, then to any, then to nothing", () => {
    const hosts = [host("m-off", "Attic", false), host("m-on", "Studio", true)];
    // Stored names a machine that is gone: the selection is lost, never the list.
    expect(resolveActiveMachine(hosts, "vanished")?.machineId).toBe("m-on");
    expect(resolveActiveMachine(hosts, undefined)?.machineId).toBe("m-on");
    expect(resolveActiveMachine([host("m-off", "Attic", false)], undefined)?.machineId).toBe("m-off");
    expect(resolveActiveMachine([], undefined)).toBeUndefined();
  });
});

describe("grouping by folder", () => {
  it("files a session running under a checkout beneath that checkout", () => {
    // A heading here is a *checkout*, not any directory somebody has `cd`-ed into: splitting one
    // checkout into a heading per subdirectory is the flat list again with extra chrome on it.
    const result = tree({
      view: { groupBy: "folder" },
      projects: [project("p-cadre", "cadre", "C:/work/cadre")],
      sessions: [
        session("root", { cwd: "C:/work/cadre" }),
        session("deep", { cwd: "C:/work/cadre/packages/client" }),
      ],
    });
    expect(names(result)).toEqual(["cadre"]);
    expect(rows(result)).toEqual([["root", "deep"]]);
  });

  it("keeps two projects sharing one directory apart", () => {
    // One folder can be registered under two projects -- there is no unique index on the claim --
    // and a heading keyed on the path alone merged them, so every action on one addressed the other.
    const result = tree({
      view: { groupBy: "folder" },
      projects: [project("p-a", "alpha", "C:/shared"), project("p-b", "beta", "C:/shared")],
      sessions: [
        session("x", { cwd: "C:/shared", projectId: "p-a" }),
        session("y", { cwd: "C:/shared", projectId: "p-b" }),
      ],
    });
    expect(result.groups).toHaveLength(2);
    expect(result.groups.map((group) => group.entryKey).sort()).toEqual(["p-a", "p-b"]);
  });

  it("lists an idle folder of a project, and no worktree heading", () => {
    // The project branch lists an idle project because that is where the `+` starting its first
    // chat lives; by folder, an idle *folder* of a multi-folder project stays listed for the same
    // reason. A worktree is not a folder, so it has no heading of its own (#914).
    const result = tree({
      view: { groupBy: "folder" },
      projects: [
        project("p-cadre", "cadre", "C:/work/cadre"),
        { ...project("p-docs", "docs", "C:/work/docs"), parentProjectId: "p-cadre" },
      ],
      worktrees: new Map([["p-cadre", [worktree("p-cadre", "C:/work/cadre-sidebar", "feat/sidebar")]]]),
      sessions: [session("only", { cwd: "C:/work/cadre" })],
    });
    expect(names(result).sort()).toEqual(["cadre", "docs"]);
    const idle = result.groups.find((group) => group.name === "docs")!;
    expect(idle.sessions).toEqual([]);
    expect(idle.entryKey).toBe("p-cadre");
  });
});

describe("foldersForEntry", () => {
  it("puts the project's own checkout first, drops another machine's, and lists no worktree", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio"), machine("m-2", "Laptop")],
      sessions: [],
      projects: [project("p-cadre", "cadre", "C:/work/cadre"), project("p-cadre-2", "cadre", "D:/elsewhere", "m-2")],
      worktrees: new Map([["p-cadre", [
        worktree("p-cadre", "C:/work/cadre-sidebar", "feat/sidebar"),
        worktree("p-cadre", "C:/work/cadre", "main", true),
      ]]]),
      transcripts: new Map(),
    });
    const entry = model.entries.find((e) => e.key === "p-cadre")!;
    // #914: a worktree is part of the checkout it was cut from, not a folder of its own.
    const folders = foldersForEntry(entry, "m-1");
    expect(folders.map((f) => f.path)).toEqual(["C:/work/cadre"]);
    expect(folders.map((f) => f.name)).toEqual(["cadre"]);
  });
});
