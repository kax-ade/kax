import { describe, expect, it } from "vitest";
import type {
  MachineInfo,
  OrgCheckoutInfo,
  OrgProjectNode,
  OrgTree,
  ProjectInfo,
  SessionEventMsg,
  SessionSummary,
} from "@cadre/protocol";
import {
  NO_PROJECT_KEY,
  ORG_PROJECT_PREFIX,
  UNTITLED_SESSION,
  applyMachineSessionView,
  buildChatListModel,
  categorizeHosts,
  lastActivityAt,
  relativeTime,
  sessionTitle,
} from "./session-list.js";
import type { MachineSessionView } from "../store/machineSessionView.js";
import type { HostGroup } from "./session-list.js";

function machine(machineId: string, name: string, online = true): MachineInfo {
  return { machineId, name, online, capabilities: [], lastSeenAt: "2026-06-15T09:00:00.000Z" };
}

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "",
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive" as const,
    ...over,
  };
}

function project(projectId: string, name: string, path: string, machineId = "m-1"): ProjectInfo {
  return {
    projectId,
    machineId,
    name,
    path,
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
  };
}

function transcript(sessionId: string, events: { kind: SessionEventMsg["event"]["kind"]; data: unknown; ts: string }[]): [string, SessionEventMsg[]] {
  return [sessionId, events.map((event, seq) => ({ type: "session.event", sessionId, seq, ts: event.ts, event: { kind: event.kind, data: event.data } }))];
}

function checkout(
  projectId: string,
  machineId: string,
  path: string,
  daemonProjectId: string | null,
): OrgCheckoutInfo {
  return {
    checkoutId: `co-${projectId}-${machineId}`,
    projectId,
    machineId,
    path,
    daemonProjectId,
    createdAt: "2026-06-25T00:00:00.000Z",
  };
}

function orgProject(projectId: string, workspaceId: string, name: string, checkouts: OrgCheckoutInfo[]): OrgProjectNode {
  return { projectId, workspaceId, name, createdAt: "2026-06-25T00:00:00.000Z", checkouts };
}

function orgTree(workspaces: { workspaceId: string; name: string; projects: OrgProjectNode[] }[]): OrgTree {
  return {
    workspaces: workspaces.map((workspace) => ({
      ...workspace,
      role: "owner" as const,
      createdAt: "2026-06-25T00:00:00.000Z",
    })),
  };
}

/**
 * One logical project, checked out on two machines, each checkout registered with its own daemon -
 * which is what a relay `project.list.result` actually returns.
 */
function spannedTree(): OrgTree {
  return orgTree([{
    workspaceId: "ws-core",
    name: "Core",
    projects: [orgProject("op-cadre", "ws-core", "cadre", [
      checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a"),
      checkout("op-cadre", "m-2", "D:/work/cadre", "daemon-b"),
    ])],
  }]);
}

const SPANNED_PROJECTS: ProjectInfo[] = [
  project("daemon-a", "cadre", "C:/work/cadre", "m-1"),
  project("daemon-b", "cadre", "D:/work/cadre", "m-2"),
];

const SPANNED_SESSIONS: SessionSummary[] = [
  session("s-1", { machineId: "m-1", projectId: "daemon-a", cwd: "C:/work/cadre" }),
  session("s-2", { machineId: "m-2", projectId: "daemon-b", cwd: "D:/work/cadre" }),
];

const SPANNED_MACHINES = [machine("m-1", "Studio"), machine("m-2", "Laptop")];

/**
 * A row that came out of the offline snapshot.
 *
 * The assertion that matters is `known: false`, because that is what already does the work — it
 * files the row under OFFLINE and refuses the `+`, so a cached machine inherits the treatment a
 * synthetic one gets rather than needing a second condition threaded through every reader. `seeded`
 * is what earns the row a date to show; see `HostGroup.seeded`.
 */
describe("buildChatListModel with cached machines", () => {
  it("treats a seeded machine as not known, and says it is cached", () => {
    const model = buildChatListModel({
      machines: SPANNED_MACHINES,
      seededMachines: new Set(["m-1"]),
      sessions: SPANNED_SESSIONS,
      projects: SPANNED_PROJECTS,
      transcripts: new Map(),
      org: spannedTree(),
      workspaceId: "ws-core",
    });
    const cached = model.hosts.find((host) => host.machineId === "m-1")!;
    expect(cached.known).toBe(false);
    expect(cached.seeded).toBe(true);
    // And its neighbour is untouched: the set is per machine, not per context.
    const live = model.hosts.find((host) => host.machineId === "m-2")!;
    expect(live.known).toBe(true);
    expect(live.seeded).toBe(false);
  });

  it("files a cached machine under offline whatever the snapshot said about its liveness", () => {
    const model = buildChatListModel({
      // `online: true` is what a snapshot taken while the relay was answering records - and it is
      // exactly the claim that has since stopped being checkable.
      machines: SPANNED_MACHINES,
      seededMachines: new Set(["m-1", "m-2"]),
      sessions: SPANNED_SESSIONS,
      projects: SPANNED_PROJECTS,
      transcripts: new Map(),
      org: spannedTree(),
      workspaceId: "ws-core",
    });
    const { online, offline } = categorizeHosts(model.hosts);
    expect(online).toEqual([]);
    expect(offline.map((host) => host.machineId).sort()).toEqual(["m-1", "m-2"]);
  });

  it("reports nothing seeded when no set is supplied, which is every existing caller", () => {
    const model = buildChatListModel({
      machines: SPANNED_MACHINES,
      sessions: SPANNED_SESSIONS,
      projects: SPANNED_PROJECTS,
      transcripts: new Map(),
      org: spannedTree(),
      workspaceId: "ws-core",
    });
    expect(model.hosts.every((host) => host.seeded === false)).toBe(true);
  });
});

describe("buildChatListModel with an org tree", () => {
  it("gives one entry to a project whose checkouts span two machines, with both hosts under it", () => {
    const model = buildChatListModel({
      machines: SPANNED_MACHINES,
      sessions: SPANNED_SESSIONS,
      projects: SPANNED_PROJECTS,
      transcripts: new Map(),
      org: spannedTree(),
      workspaceId: "ws-core",
    });

    expect(model.entries.map((entry) => [entry.key, entry.name])).toEqual([[`${ORG_PROJECT_PREFIX}op-cadre`, "cadre"]]);
    expect(model.entries[0]!.sessionCount).toBe(2);
    expect(model.active?.key).toBe(`${ORG_PROJECT_PREFIX}op-cadre`);
    expect(model.hosts.map((host) => host.name)).toEqual(["Studio", "Laptop"]);
    expect(model.hosts.flatMap((host) => host.sessions.map((s) => s.sessionId))).toEqual(["s-1", "s-2"]);
  });

  /**
   * A machine that only a session names is a report, not an offer.
   *
   * `groupSessionsByMachine` invents a host for a `machineId` the roster does not have, so those
   * sessions are visible rather than silently dropped. It carries no capabilities and there is nobody
   * to ask whether this user owns it, so the row must not claim the project can be *started* there -
   * which is what `known` is read for: a virtual project offers a `+` on a real machine only.
   */
  it("matches unresolved declared projects by checkout path", () => {
    const org = spannedTree();
    org.workspaces[0]!.projects[0]!.checkouts[0]!.daemonProjectId = null;
    const model = buildChatListModel({ machines: SPANNED_MACHINES,
      sessions: [SPANNED_SESSIONS[0]!], projects: [], transcripts: new Map(),
      org, workspaceId: "ws-core" });
    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-1"]);
  });

  it("recovers each chat under an attached folder without importing other chats from its old daemon group", () => {
    const org = spannedTree();
    org.workspaces[0]!.projects[0]!.checkouts = [checkout("op-cadre", "m-1", "D:/cadre", null)];
    const sessions = [
      session("outside", { projectId: "old-id", cwd: "D:/private" }),
      session("attached", { projectId: "old-id", cwd: "D:/cadre/packages/client" }),
      session("automated-attached", { projectId: "old-id", cwd: "D:/cadre/test", automated: true }),
      session("same-path-other-machine", { machineId: "m-2", projectId: "old-id", cwd: "D:/cadre/packages/client" }),
    ];
    const input = { machines: SPANNED_MACHINES, sessions, org, workspaceId: "ws-core", contextKind: "relay" as const,
      transcripts: new Map(), automated: { show: false } };
    for (const projects of [[], [project("old-id", "Old root", "D:/", "m-1")]]) {
      const model = buildChatListModel({ ...input, projects });
      expect(model.entries.map(({ key, sessionCount }) => [key, sessionCount])).toEqual([[`${ORG_PROJECT_PREFIX}op-cadre`, 1]]);
      expect(model.buckets.flatMap(({ sessions: rows }) => rows.map((row) => row.sessionId))).toEqual(["attached"]);
      expect(model.unlistedSessions).toEqual(new Set(["outside", "same-path-other-machine"]));
    }
  });

  it("moves a chat into a newly claimed nested folder and back when the claim is removed", () => {
    const org = spannedTree();
    const workspace = org.workspaces[0]!;
    workspace.projects.push({
      projectId: "op-client", workspaceId: workspace.workspaceId, name: "Client",
      createdAt: workspace.createdAt, checkouts: [],
    });
    const input = {
      machines: SPANNED_MACHINES, projects: SPANNED_PROJECTS,
      sessions: [session("client-chat", { projectId: "daemon-a", cwd: "C:/work/cadre/packages/client" })],
      workspaceId: workspace.workspaceId, contextKind: "relay" as const, transcripts: new Map(),
    };
    const location = () => buildChatListModel({ ...input, org }).buckets.find(({ sessions }) =>
      sessions.some(({ sessionId }) => sessionId === "client-chat"))?.entryKey;
    expect(location()).toBe(`${ORG_PROJECT_PREFIX}op-cadre`);
    workspace.projects[1]!.checkouts.push(checkout("op-client", "m-1", "C:/work/cadre/packages/client", null));
    expect(location()).toBe(`${ORG_PROJECT_PREFIX}op-client`);
    workspace.projects[1]!.checkouts = [];
    expect(location()).toBe(`${ORG_PROJECT_PREFIX}op-cadre`);
  });

  it("excludes unresolved declared projects belonging to another workspace by path", () => {
    const org = spannedTree();
    org.workspaces[0]!.projects[0]!.checkouts[0]!.daemonProjectId = null;
    org.workspaces.push({ workspaceId: "ws-other", name: "Other", role: "owner",
      createdAt: "2026-06-25T00:00:00.000Z", projects: [] });
    const model = buildChatListModel({ machines: SPANNED_MACHINES,
      sessions: [SPANNED_SESSIONS[0]!], projects: [], transcripts: new Map(),
      org, workspaceId: "ws-other" });
    expect(model.hosts.flatMap((host) => host.sessions)).toEqual([]);
  });

  it("shows saved sessions by checkout id before project snapshots arrive", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-early", { projectId: "daemon-a", cwd: "/different/actual/root" })],
      projects: [],
      transcripts: new Map(),
      org: spannedTree(),
      workspaceId: "ws-core",
    });
    expect(model.hosts.find((host) => host.machineId === "m-1")?.sessions.map((s) => s.sessionId)).toEqual(["s-early"]);
  });

  it("marks a host the roster does not name, so nothing offers to spawn on it", () => {
    const org = spannedTree();
    org.workspaces[0]!.projects[0]!.checkouts.push(checkout("op-cadre", "m-gone", "C:/work/cadre", null));
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        ...SPANNED_SESSIONS.slice(0, 1),
        session("s-ghost", { machineId: "m-gone", projectId: "daemon-a", cwd: "C:/work/cadre" }),
      ],
      projects: SPANNED_PROJECTS,
      transcripts: new Map(),
      org,
      workspaceId: "ws-core",
    });

    /*
      Three rows: the roster's own, the off-roster machine with a session, and `m-2` -- another
      checkout, whose machine this fixture deliberately keeps off the roster. That last one is the
      "nothing already known is hidden" rule and is named by its id, which is what tells it apart
      from the ghost: a checkout is somewhere else knowing the machine exists.
    */
    expect(model.hosts.map((host) => [host.name, host.known])).toEqual([
      ["Studio", true], ["m-gone", false], ["m-2", false],
    ]);
    // Still listed with its session, which is the whole reason the synthetic group exists.
    expect(model.hosts[1]!.sessions.map((session) => session.sessionId)).toEqual(["s-ghost"]);
  });

  /**
   * The other half of #404, which named a *checkout's* machine by its id and left a *session's*
   * alone.
   *
   * The reported symptom is a row reading "Unknown machine" under a project. That is a machine id
   * a session named and the roster does not carry - genuinely absent, because `GET /machines` is
   * ownership OR share OR workspace membership and a checkout can point at a box in none of the
   * three. Nothing on the client narrows the roster further, so the id is the best identity there
   * is, and printing it is the difference between "which machine?" and "that one, and I may not
   * use it".
   *
   * Deliberately without an org tree: #404's fix ran through `candidates`, which is the *active
   * project's checkouts*, so a machine no checkout names never reached it.
   */
  it("names a session's off-roster machine by its id with no tree to help", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-here", { machineId: "m-1", cwd: "C:/work/cadre" }),
        session("s-ghost", { machineId: "DESKTOP-2ULEA0L", cwd: "C:/work/cadre" }),
      ],
      projects: [],
      transcripts: new Map(),
      activeKey: "cwd:c:/work/cadre",
    });

    expect(model.hosts.map((host) => [host.machineId, host.name, host.known])).toEqual([
      ["m-1", "Studio", true], ["DESKTOP-2ULEA0L", "DESKTOP-2ULEA0L", false],
    ]);
    expect(model.hosts[1]!.sessions.map((held) => held.sessionId)).toEqual(["s-ghost"]);
  });

  // Both lookups have to apply the same precedence. The path index guarded this; the id index did
  // not, so an inactive workspace visited later overwrote the live entry with `null` and took the
  // active project's sessions off the list with it.
  it("keeps the active workspace's project when another workspace claims the same checkout", () => {
    const org = orgTree([
      {
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a")])],
      },
      {
        workspaceId: "ws-other",
        name: "Other",
        projects: [orgProject("op-fork", "ws-other", "fork", [checkout("op-fork", "m-1", "C:/work/cadre", "daemon-a")])],
      },
    ]);

    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { machineId: "m-1", projectId: "daemon-a", cwd: "C:/work/cadre" })],
      projects: [project("daemon-a", "cadre", "C:/work/cadre", "m-1")],
      transcripts: new Map(),
      org,
      workspaceId: "ws-core",
    });

    expect(model.entries.map((entry) => entry.key)).toEqual([`${ORG_PROJECT_PREFIX}op-cadre`]);
    expect(model.entries[0]!.sessionCount).toBe(1);
    expect(model.hosts.flatMap((host) => host.sessions.map((s) => s.sessionId))).toEqual(["s-1"]);
  });

  // The reported defect, exactly: selecting either per-machine entry scoped the list to one host.
  it("no longer offers one entry per machine, whichever daemon project id is persisted", () => {
    for (const activeKey of ["daemon-a", "daemon-b"]) {
      const model = buildChatListModel({
        machines: SPANNED_MACHINES,
        sessions: SPANNED_SESSIONS,
        projects: SPANNED_PROJECTS,
        transcripts: new Map(),
        org: spannedTree(),
        workspaceId: "ws-core",
        activeKey,
      });

      expect(model.entries.filter((entry) => entry.name === "cadre")).toHaveLength(1);
      // A key that no longer resolves still falls back to the first entry, sessions and all.
      expect(model.active?.key).toBe(`${ORG_PROJECT_PREFIX}op-cadre`);
      expect(model.hosts.map((host) => host.name)).toEqual(["Studio", "Laptop"]);
    }
  });

  it("matches a checkout the daemon has not registered by its path", () => {
    const model = buildChatListModel({
      machines: SPANNED_MACHINES,
      sessions: [
        session("s-1", { machineId: "m-1", projectId: "daemon-a", cwd: "C:/work/cadre" }),
        // No projectId and no ProjectInfo on m-2: the checkout path is the only link there is.
        session("s-2", { machineId: "m-2", cwd: "D:/work/cadre/packages/relay" }),
      ],
      projects: [project("daemon-a", "cadre", "C:/work/cadre", "m-1")],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [
          checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a"),
          checkout("op-cadre", "m-2", "D:/work/cadre", null),
        ])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.entries).toHaveLength(1);
    expect(model.entries[0]!.sessionCount).toBe(2);
    expect(model.hosts.map((host) => host.name)).toEqual(["Studio", "Laptop"]);
  });

  /**
   * Requirement 2, and the case the old model had no answer for: an org project is created with no
   * path at all (`createOrgProject` takes a name), so until somebody checks it out there is nothing
   * to key a host on. Listing the workspace's machines anyway is what gives each one a row - and a
   * `+` - and `paths: []` is the honest report that nothing is registered on them yet.
   */
  it("lists every machine in the workspace for a project with no checkouts at all", () => {
    const model = buildChatListModel({
      machines: SPANNED_MACHINES,
      sessions: [],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.active?.key).toBe("org:op-cadre");
    expect(model.hosts.map((host) => [host.name, host.paths.length, host.sessions.length]))
      .toEqual([["Studio", 0, 0], ["Laptop", 0, 0]]);
  });

  /**
   * The gap `indexOrg` leaves. It attaches a checkout to the entry only when the checkout names a
   * `daemonProjectId` *and* that machine reported the project, so a checkout on a machine that is
   * offline - or simply has not answered `project.list` yet - is absent from `entry.checkouts`
   * entirely. Reading the org project's own records as well is what keeps that path offerable: it is
   * a real directory on a real machine, and the spawn registers it when it is chosen.
   */
  it("offers a checkout on a machine that never reported the project", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio"), machine("m-2", "Laptop", false)],
      sessions: [],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [
          checkout("op-cadre", "m-2", "D:/work/cadre", null),
        ])],
      }]),
      workspaceId: "ws-core",
    });

    const laptop = model.hosts.find((host) => host.machineId === "m-2");
    expect(laptop?.online).toBe(false);
    expect(laptop?.paths.map((option) => option.path)).toEqual(["D:/work/cadre"]);
    // Nothing resolved it, so the dialog has no vcs capabilities to offer - and says so by omission
    // rather than by inventing a project record.
    expect(laptop?.paths[0]!.project).toBeUndefined();
    expect(laptop?.paths[0]!.checkout?.checkoutId).toBe("co-op-cadre-m-2");
  });

  /**
   * The row a fresh local install must have (design 2026-09-06 D7).
   *
   * Nothing has run here, nothing is registered, and the roster's one machine still gets a row —
   * because that row's *name* is the only route into machine settings (`MachineSection`), so
   * without it the whole surface was unreachable on the machine that most needs it.
   */
  it("lists the one machine of a local workspace even with nothing running on it", () => {
    const model = buildChatListModel({
      machines: [machine("local", "This machine")],
      sessions: [],
      projects: [],
      transcripts: new Map(),
    });

    expect(model.hosts.map((host) => host.machineId)).toEqual(["local"]);
    expect(model.hosts[0]!.sessions).toEqual([]);
    // `known`, so the row's `+` and its settings route are both offered rather than refused.
    expect(model.hosts[0]!.known).toBe(true);
  });

  it("does not invent a row for a machine only a session named", () => {
    /*
      The synthetic group `groupSessionsByMachine` appends for an id the roster does not carry. It
      has nothing to configure and no `+` that could work, so the local arm must not pick it up —
      and the roster arm must still list the real machine beside it.
    */
    const model = buildChatListModel({
      machines: [machine("local", "This machine")],
      sessions: [session("s-1", { machineId: "ghost", cwd: "C:/elsewhere" })],
      projects: [],
      transcripts: new Map(),
    });

    const ghost = model.hosts.find((host) => host.machineId === "ghost");
    expect(ghost?.known).not.toBe(true);
    expect(model.hosts.find((host) => host.machineId === "local")?.known).toBe(true);
  });

  /**
   * A machine scoped to another workspace is not a place this project can run, so it gets no row and
   * no `+`. `machineForWorkspace` is the filter, and the reason is that offering the row would be
   * offering a spawn the relay would refuse.
   */
  it("leaves out a machine that belongs to another workspace", () => {
    const model = buildChatListModel({
      machines: [
        { ...machine("m-1", "Studio"), workspaceId: "ws-core" } as MachineInfo,
        { ...machine("m-3", "Elsewhere"), workspaceId: "ws-other" } as MachineInfo,
      ],
      sessions: [],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.hosts.map((host) => host.name)).toEqual(["Studio"]);
  });

  it("offers only the active workspace's projects, and hides the other workspace's sessions", () => {
    const tree = orgTree([
      {
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a")])],
      },
      {
        workspaceId: "ws-side",
        name: "Side",
        projects: [orgProject("op-api", "ws-side", "api", [checkout("op-api", "m-1", "D:/scratch/api", "daemon-api")])],
      },
    ]);
    const input = {
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-1", { machineId: "m-1", projectId: "daemon-a" }),
        session("s-2", { machineId: "m-1", projectId: "daemon-api", cwd: "D:/scratch/api" }),
      ],
      projects: [project("daemon-a", "cadre", "C:/work/cadre"), project("daemon-api", "api", "D:/scratch/api")],
      transcripts: new Map(),
      org: tree,
    };

    const core = buildChatListModel({ ...input, workspaceId: "ws-core" });
    expect(core.entries.map((entry) => entry.name)).toEqual(["cadre"]);
    expect(core.entries[0]!.sessionCount).toBe(1);
    expect(core.hosts.flatMap((host) => host.sessions.map((s) => s.sessionId))).toEqual(["s-1"]);

    // Switching workspace switches the offer; neither leaks into the other as a stray directory.
    const side = buildChatListModel({ ...input, workspaceId: "ws-side" });
    expect(side.entries.map((entry) => entry.name)).toEqual(["api"]);
    expect(side.hosts.flatMap((host) => host.sessions.map((s) => s.sessionId))).toEqual(["s-2"]);
  });

  it("falls back to the first workspace when the active one names nothing", () => {
    const model = buildChatListModel({
      machines: SPANNED_MACHINES,
      sessions: SPANNED_SESSIONS,
      projects: SPANNED_PROJECTS,
      transcripts: new Map(),
      org: spannedTree(),
      workspaceId: "ws-removed",
    });

    expect(model.entries.map((entry) => entry.name)).toEqual(["cadre"]);
    expect(model.hosts).toHaveLength(2);
  });

  it("leaves a registered sub-project of a checkout as its own entry", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-1", { machineId: "m-1", projectId: "daemon-a" }),
        // Registered in its own right: it must not disappear inside the checkout that contains it.
        session("s-2", { machineId: "m-1", projectId: "daemon-relay", cwd: "C:/work/cadre/packages/relay" }),
        // Inside the checkout and registered to nothing narrower: it belongs to the org project.
        session("s-3", { machineId: "m-1", cwd: "C:/work/cadre/docs" }),
      ],
      projects: [
        project("daemon-a", "cadre", "C:/work/cadre"),
        project("daemon-relay", "relay", "C:/work/cadre/packages/relay"),
      ],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a")])],
      }]),
      workspaceId: "ws-core",
      activeKey: `${ORG_PROJECT_PREFIX}op-cadre`,
    });

    expect(model.entries.map((entry) => [entry.name, entry.sessionCount])).toEqual([["cadre", 2], ["relay", 1]]);
    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-1", "s-3"]);
  });

  it("still shows work the tree says nothing about, as a directory and as Not in project", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-1", { machineId: "m-1", projectId: "daemon-a" }),
        session("s-2", { machineId: "m-1", cwd: "D:/scratch/api" }),
        session("s-3", { machineId: "m-1", cwd: "" }),
      ],
      projects: [project("daemon-a", "cadre", "C:/work/cadre")],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a")])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.entries.map((entry) => [entry.name, entry.kind])).toEqual([
      ["cadre", "registered"],
      ["api", "inferred"],
      ["Not in project", "none"],
    ]);
  });

  /**
   * A checkout on a machine you cannot act on is still a checkout, and its machine is still named.
   *
   * The relay lists a machine to every member of its workspace (`ListMachinesForUser`), whatever the
   * per-machine role grid then says that member may *do* there -- so a `none` machine arrives on the
   * roster, name included. Nothing may drop it: the row is where the reader learns the box exists
   * and that it is out of reach, and hiding it turns a permission into a missing project.
   */
  it("names a machine the reader has no access to, from the roster it already holds", () => {
    const model = buildChatListModel({
      machines: [machine("m-lab", "Lab Box")],
      sessions: [],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [
          checkout("op-cadre", "m-lab", "C:/work/cadre", null),
        ])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.hosts.map((host) => [host.name, host.known])).toEqual([["Lab Box", true]]);
    expect(model.hosts[0]!.paths.map((option) => option.path)).toEqual(["C:/work/cadre"]);
  });

  /**
   * ...and a checkout whose machine the roster does not carry at all is still listed.
   *
   * It used to vanish: `hosts` is built by walking `groupSessionsByMachine`, whose groups are the
   * roster plus whatever a session names, so a checkout naming neither produced no row -- the org
   * tree said the project was checked out somewhere and the sidebar showed nowhere. The machine id is
   * a worse label than a name and a far better one than silence, and it is the same fallback
   * `ProjectActions` already uses.
   */
  it("lists a checkout's machine even when the roster has no row for it", () => {
    const model = buildChatListModel({
      machines: [],
      sessions: [],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [
          checkout("op-cadre", "m-lab", "C:/work/cadre", null),
        ])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.hosts.map((host) => [host.machineId, host.name, host.known, host.online])).toEqual([
      ["m-lab", "m-lab", false, false],
    ]);
    expect(model.hosts[0]!.paths.map((option) => option.path)).toEqual(["C:/work/cadre"]);
  });

  /**
   * And a machine the tree has named is called by its id, not by a placeholder.
   *
   * `groupSessionsByMachine` used to invent "Unknown machine" for a `machineId` only a *session*
   * mentions; this case fixed the half where an org checkout mentions it too. It now names *every*
   * off-roster row by its id, so this test and the one above have become two readings of one rule -
   * kept because they enter it from opposite ends, a checkout with a session and a checkout without.
   */
  it("does not call a checkout's machine unknown just because the roster lost it", () => {
    const model = buildChatListModel({
      machines: [],
      sessions: [session("s-lab", { machineId: "m-lab", cwd: "C:/work/cadre" })],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [
          checkout("op-cadre", "m-lab", "C:/work/cadre", null),
        ])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.hosts.map((host) => host.name)).toEqual(["m-lab"]);
    expect(model.hosts[0]!.sessions.map((held) => held.sessionId)).toEqual(["s-lab"]);
  });

  /**
   * A machine this client has met before is called by **name**, even with the roster empty.
   *
   * The tier above the id, and the reported defect: a sidebar row reading a raw cuid for a machine
   * whose name the client had already seen and discarded. Off-roster is ordinary — offline, moved
   * workspace, a roster fetch predating an enrolment — so the id was standing in for an answer that
   * existed.
   */
  it("names an off-roster machine from the remembered names before falling back to its id", () => {
    const model = buildChatListModel({
      machines: [],
      machineNames: { "m-lab": "r1b's machine" },
      sessions: [session("s-lab", { machineId: "m-lab", cwd: "C:/work/cadre" })],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [orgProject("op-cadre", "ws-core", "cadre", [
          checkout("op-cadre", "m-lab", "C:/work/cadre", null),
        ])],
      }]),
      workspaceId: "ws-core",
    });

    expect(model.hosts.map((host) => host.name)).toEqual(["r1b's machine"]);
  });

  /**
   * And a **live roster entry still wins**, because the cache is a fallback and not a source of
   * truth: a machine renamed on the relay must not keep reading as whatever this client saw last.
   */
  it("prefers the roster's name over a remembered one", () => {
    const model = buildChatListModel({
      machines: [machine("m-lab", "Renamed on the relay")],
      machineNames: { "m-lab": "the old name" },
      sessions: [session("s-lab", { machineId: "m-lab", cwd: "C:/work/cadre" })],
      projects: [],
      transcripts: new Map(),
    });

    expect(model.hosts.map((host) => host.name)).toEqual(["Renamed on the relay"]);
  });
});

describe("buildChatListModel entries", () => {
  it("lists registered projects first, then inferred directories, then Not in project", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-1", { projectId: "p-1" }),
        session("s-2", { cwd: "D:/scratch/api" }),
        session("s-3", { cwd: "" }),
      ],
      projects: [project("p-1", "cadre", "C:/work/cadre")],
      transcripts: new Map(),
    });

    expect(model.entries.map((entry) => [entry.name, entry.kind])).toEqual([
      ["cadre", "registered"],
      ["api", "inferred"],
      ["Not in project", "none"],
    ]);
    expect(model.entries[0]!.path).toBe("C:/work/cadre");
    expect(model.entries[1]!.path).toBe("D:/scratch/api");
  });

  it("lists a subagent under its parent's surfaces, not as a row of its own", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-1", { projectId: "p-1" }),
        session("s-1a", { projectId: "p-1", parentSessionId: "s-1" }),
        // Its parent is not in this roster, so this one keeps its row - hiding it would leave no
        // way to reach a running process.
        session("s-orphan", { projectId: "p-1", parentSessionId: "s-gone" }),
      ],
      projects: [project("p-1", "cadre", "C:/work/cadre")],
      transcripts: new Map(),
    });

    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-1", "s-orphan"]);
    expect(model.entries[0]!.sessionCount).toBe(2);
  });

  it("keeps a registered project with no sessions - it is what the user set up", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [],
      projects: [project("p-1", "cadre", "C:/work/cadre")],
      transcripts: new Map(),
    });

    expect(model.entries.map((entry) => entry.key)).toEqual(["p-1"]);
    expect(model.entries[0]!.sessionCount).toBe(0);
    expect(model.active?.key).toBe("p-1");
    /*
      The machine is listed although it has no sessions, and this is the change that moved the `+`
      onto the machine row: a host is now "a machine this project could run on", not "a machine this
      project is already running on". Without it a project with nothing in it had no row to hang a
      spawn control from, which is why the old project-level button had to guess a checkout.
    */
    expect(model.hosts.map((host) => [host.machineId, host.sessions.length])).toEqual([["m-1", 0]]);
    expect(model.hosts[0]!.paths.map((option) => option.path)).toEqual(["C:/work/cadre"]);
    expect(model.hosts[0]!.paths[0]!.project?.projectId).toBe("p-1");
  });

  it("folds a second machine's checkout of the same path into the registered project", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio"), machine("m-2", "Laptop")],
      sessions: [session("s-1", { projectId: "p-1" }), session("s-2", { machineId: "m-2" })],
      projects: [project("p-1", "cadre", "C:/work/cadre")],
      transcripts: new Map(),
      activeKey: "p-1",
    });

    expect(model.entries.map((entry) => entry.name)).toEqual(["cadre"]);
    expect(model.hosts.map((host) => host.name)).toEqual(["Studio", "Laptop"]);
  });

  it("counts a directory's sessions across machines under one entry", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio"), machine("m-2", "Laptop")],
      sessions: [session("s-1"), session("s-2", { machineId: "m-2" })],
      projects: [],
      transcripts: new Map(),
    });

    expect(model.entries).toHaveLength(1);
    expect(model.entries[0]!.sessionCount).toBe(2);
    expect(model.hosts.map((host) => host.name)).toEqual(["Studio", "Laptop"]);
  });
});

/**
 * Design 2026-08-21 §3.3 / D3: a relay workspace's project list is that workspace's projects, and an
 * unclaimed folder is a *candidate* rather than one of them.
 *
 * The pair of contexts is tested over one identical input, deliberately: the interesting claim is not
 * "relay hides it" but "the same folders that are entries locally are not entries in a relay
 * workspace and are still reported", and only one shared fixture can say that.
 */
/**
 * What the machine settings page is handed, and why the order and the exclusions are part of the
 * answer rather than a rendering detail.
 *
 * `LocalFoldersSection` draws this list whole, one row per folder with an Add beside it. On a machine
 * somebody has actually used, "every unclaimed folder any mirrored session ever ran in" is not a
 * handful - the machine that prompted these cases had seventeen, led by a drive root and a temp
 * directory, in whatever order the grouping pass happened to emit them.
 */
describe("buildChatListModel discovered folders", () => {
  const machines = [machine("m-1", "Studio")];
  const input = {
    machines,
    projects: [],
    transcripts: new Map(),
    contextKind: "local" as const,
  };

  /**
   * One `claude` run from `D:\` is enough to put the volume in this list forever, and the row it
   * makes is a blank name over a bare drive letter with an Add that offers to register the whole
   * disk. A root has no last segment for `folderName` to show, which is what makes this structural
   * rather than a guess about which of somebody's directories are the serious ones.
   */
  it("does not offer a filesystem root as a folder anybody works in", () => {
    const model = buildChatListModel({
      ...input,
      sessions: [
        session("s-root", { machineId: "m-1", cwd: "D:\\" }),
        session("s-real", { machineId: "m-1", cwd: "D:/work/cadre" }),
      ],
    });

    expect(model.discovered.map((folder) => folder.path)).toEqual(["D:/work/cadre"]);
  });

  /**
   * Busiest first, so the folder the reader actually works in leads the list instead of being as
   * likely to come fourteenth as first. The path breaks ties, so the order is stable across renders
   * rather than reshuffling as counts move.
   */
  it("orders the folders busiest first, then by path", () => {
    const model = buildChatListModel({
      ...input,
      sessions: [
        session("s-1", { machineId: "m-1", cwd: "D:/zeta" }),
        session("s-2", { machineId: "m-1", cwd: "D:/alpha" }),
        session("s-3", { machineId: "m-1", cwd: "D:/busy" }),
        session("s-4", { machineId: "m-1", cwd: "D:/busy" }),
        session("s-5", { machineId: "m-1", cwd: "D:/busy" }),
      ],
    });

    expect(model.discovered.map((folder) => [folder.path, folder.sessionCount])).toEqual([
      ["D:/busy", 3],
      ["D:/alpha", 1],
      ["D:/zeta", 1],
    ]);
  });

  /**
   * The newest activity across a folder's sessions, by the same clock the chat list sorts on --
   * `modifiedAt` over `startedAt`, and a live event newer than either. This is what the detected
   * folders dialog sorts "Last used" by, and a folder whose one recent session sat behind two old
   * ones would otherwise read as stale.
   */
  it("stamps each folder with its newest activity, not its first session's", () => {
    const model = buildChatListModel({
      ...input,
      sessions: [
        session("s-old", { machineId: "m-1", cwd: "D:/busy", startedAt: "2026-06-01T00:00:00.000Z" }),
        session("s-new", { machineId: "m-1", cwd: "D:/busy", startedAt: "2026-06-02T00:00:00.000Z", modifiedAt: "2026-06-10T12:00:00.000Z" }),
        session("s-mid", { machineId: "m-1", cwd: "D:/busy", startedAt: "2026-06-05T00:00:00.000Z" }),
        session("s-live", { machineId: "m-1", cwd: "D:/quiet", startedAt: "2026-06-03T00:00:00.000Z", modifiedAt: "2026-06-03T00:00:00.000Z" }),
      ],
      liveEventAt: new Map([["s-live", "2026-06-20T08:00:00.000Z"]]),
    });

    expect(model.discovered.map((folder) => [folder.path, folder.lastActiveAt])).toEqual([
      ["D:/busy", "2026-06-10T12:00:00.000Z"],
      ["D:/quiet", "2026-06-20T08:00:00.000Z"],
    ]);
  });
});

describe("buildChatListModel workspace scoping", () => {
  const machines = [machine("m-1", "Studio"), machine("m-2", "Laptop")];
  const sessions = [
    session("s-1", { machineId: "m-1", projectId: "daemon-a", cwd: "C:/work/cadre" }),
    // Two unclaimed folders: one on each machine, so the per-machine half of `discovered` is real.
    session("s-2", { machineId: "m-1", cwd: "D:/scratch/api" }),
    session("s-3", { machineId: "m-2", cwd: "D:/scratch/api" }),
    session("s-4", { machineId: "m-2", cwd: "E:/tmp/probe" }),
  ];
  const input = {
    machines,
    sessions,
    projects: [project("daemon-a", "cadre", "C:/work/cadre", "m-1")],
    transcripts: new Map(),
    org: orgTree([{
      workspaceId: "ws-core",
      name: "Core",
      projects: [orgProject("op-cadre", "ws-core", "cadre", [checkout("op-cadre", "m-1", "C:/work/cadre", "daemon-a")])],
    }]),
    workspaceId: "ws-core",
  };

  it("offers unclaimed folders as projects in a local context", () => {
    const model = buildChatListModel({ ...input, contextKind: "local" });

    expect(model.entries.filter((entry) => entry.kind === "inferred").map((entry) => entry.name))
      .toEqual(["api", "probe"]);
  });

  it("builds no inferred entry in a relay workspace", () => {
    const model = buildChatListModel({ ...input, contextKind: "relay" });

    expect(model.entries.some((entry) => entry.kind === "inferred")).toBe(false);
    // The workspace's own project survives, so this is scoping rather than an emptied list.
    expect(model.entries.map((entry) => entry.key)).toEqual([`${ORG_PROJECT_PREFIX}op-cadre`]);
  });

  it("does not turn a daemon-only folder into a workspace project or list its chats there", () => {
    const local = project("daemon-local", "Local only", "D:/local", "m-1");
    const model = buildChatListModel({
      ...input,
      contextKind: "relay",
      projects: [...input.projects, local, project("unused-local", "Unused local", "D:/unused", "m-2")],
      sessions: [
        ...sessions,
        session("local-chat", { projectId: local.projectId, cwd: local.path }),
        session("automated-local", { projectId: local.projectId, cwd: local.path, automated: true }),
        session("unknown-project", { projectId: "gone", cwd: "D:/gone" }),
      ],
      activeKey: local.projectId,
      automated: { show: false },
    });

    expect(model.entries.map((entry) => entry.key)).toEqual([`${ORG_PROJECT_PREFIX}op-cadre`]);
    expect(model.active?.checkouts.map(({ project }) => project.projectId)).toEqual(["daemon-a"]);
    expect(model.buckets.flatMap(({ sessions }) => sessions.map((s) => s.sessionId))).toEqual(["s-1"]);
    for (const id of ["local-chat", "automated-local", "unknown-project"]) {
      expect(model.unlistedSessions.has(id)).toBe(true);
    }
  });

  it("keeps the pathless catch-all when a relay workspace hides automated chats", () => {
    const model = buildChatListModel({
      ...input,
      contextKind: "relay",
      sessions: [
        session("manual-pathless", { cwd: "" }),
        session("automated-pathless", { cwd: "", automated: true }),
      ],
      automated: { show: false },
    });

    expect(model.buckets.map(({ entryKey, sessions: rows }) =>
      [entryKey, rows.map((row) => row.sessionId)])).toEqual([[NO_PROJECT_KEY, ["manual-pathless"]]]);
    expect(model.unlistedSessions.has("automated-pathless")).toBe(false);
  });

  it("reports the unclaimed folders per machine in both contexts, so they can still be offered", () => {
    const at = "2026-06-15T09:00:00.000Z";
    const expected = [
      { machineId: "m-1", path: "D:/scratch/api", name: "api", sessionCount: 1, lastActiveAt: at },
      { machineId: "m-2", path: "D:/scratch/api", name: "api", sessionCount: 1, lastActiveAt: at },
      { machineId: "m-2", path: "E:/tmp/probe", name: "probe", sessionCount: 1, lastActiveAt: at },
    ];

    expect(buildChatListModel({ ...input, contextKind: "relay" }).discovered).toEqual(expected);
    // Identical locally: one folder is one candidate whether or not it is also an entry. Note the
    // *entries* fold the two machines' `D:/scratch/api` into one and these do not - registering a
    // folder addresses a machine, so an offer that lost which one would send the command elsewhere.
    expect(buildChatListModel({ ...input, contextKind: "local" }).discovered).toEqual(expected);
  });

  it("defaults to the local rule, so a caller that says nothing gets what it got before", () => {
    expect(buildChatListModel(input).entries.filter((entry) => entry.kind === "inferred")).toHaveLength(2);
  });

  it("leaves a relay session in an unclaimed folder listed nowhere - the accepted consequence", () => {
    const model = buildChatListModel({ ...input, contextKind: "relay", activeKey: `${ORG_PROJECT_PREFIX}op-cadre` });

    // s-2/s-3/s-4 are in no entry, so no host row carries them. s-1 is the workspace project's.
    expect(model.hosts.flatMap((host) => host.sessions.map((s) => s.sessionId))).toEqual(["s-1"]);
  });

  /*
    The leak the entries filter alone does not close, found in review.

    A persisted `activeProjectKey` survives whichever context wrote it, so a relay workspace can open
    with `cwd:…` selected. The loop matched that entry's sessions into `hosts` regardless, and the
    `active` fallback at the bottom only re-runs the pass when there is *an entry to fall back to* -
    so a workspace whose entries come out empty returned sessions under a heading the switcher does
    not show and `active` cannot resolve to.
  */
  it("returns no hosts for a suppressed folder even when the workspace has no entries at all", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { machineId: "m-1", cwd: "D:/scratch/api" })],
      projects: [],
      transcripts: new Map(),
      org: orgTree([{ workspaceId: "ws-core", name: "Core", projects: [] }]),
      workspaceId: "ws-core",
      contextKind: "relay",
      activeKey: "cwd:d:/scratch/api",
    });

    expect(model.entries).toEqual([]);
    expect(model.active).toBeUndefined();
    expect(model.hosts).toEqual([]);
    // Still a candidate for registration, which is the whole point of keeping the set.
    expect(model.discovered.map((folder) => folder.path)).toEqual(["D:/scratch/api"]);
  });

  it("keeps a synthetic machine's folder out of the offer - there is nowhere to send the add", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { machineId: "ghost", cwd: "D:/scratch/api" })],
      projects: [],
      transcripts: new Map(),
    });

    // Still listed as an entry locally - the session is real and must be visible - but not offered.
    expect(model.entries.map((entry) => entry.kind)).toEqual(["inferred"]);
    expect(model.discovered).toEqual([]);
  });

  /*
    The two cases below moved here from a second derivation of this set that machine settings carried
    while the two tracks landed in parallel. They are the reason there is now only one: an org
    checkout claims a folder even with no daemon project behind it, and it claims a *subtree* of it on
    a path boundary - and a copy of the rule would have drifted on exactly those.
  */
  it("does not offer a folder an org checkout claims with no daemon project behind it", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { machineId: "m-1", cwd: "D:/scratch/api" })],
      projects: [],
      transcripts: new Map(),
      // Different case and separators from the session's cwd: the same folder, spelled the way a
      // relay stored it.
      org: orgTree([
        {
          workspaceId: "ws-core",
          name: "Core",
          projects: [orgProject("op-1", "ws-core", "api", [checkout("op-1", "m-1", "d:\\scratch\\API", null)])],
        },
      ]),
      workspaceId: "ws-core",
      contextKind: "relay",
    });

    expect(model.discovered).toEqual([]);
  });

  it("does not offer a subtree of an org checkout, but does offer a sibling sharing its prefix", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-deep", { machineId: "m-1", cwd: "D:/scratch/api/packages/client" }),
        session("s-near", { machineId: "m-1", cwd: "D:/scratch/api-tools" }),
      ],
      projects: [],
      transcripts: new Map(),
      org: orgTree([
        {
          workspaceId: "ws-core",
          name: "Core",
          projects: [orgProject("op-1", "ws-core", "api", [checkout("op-1", "m-1", "D:/scratch/api", null)])],
        },
      ]),
      workspaceId: "ws-core",
      contextKind: "relay",
    });

    // `api-tools` is not inside `api`: a prefix has to end on a path boundary.
    expect(model.discovered.map((folder) => folder.path)).toEqual(["D:/scratch/api-tools"]);
  });
});

describe("buildChatListModel hosts", () => {
  it("hides sessions outside the selected project", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { projectId: "p-1" }), session("s-2", { cwd: "D:/scratch/api" })],
      projects: [project("p-1", "cadre", "C:/work/cadre")],
      transcripts: new Map(),
      activeKey: "p-1",
    });

    expect(model.hosts).toHaveLength(1);
    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-1"]);
  });

  it("falls back to the first entry when the persisted key names nothing", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1")],
      projects: [],
      transcripts: new Map(),
      activeKey: "p-removed",
    });

    expect(model.active?.name).toBe("cadre");
    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-1"]);
  });

  it("orders a host's sessions by most recent activity, transcripts beating startedAt", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-old", [{ kind: "assistant_text", data: { text: "hi" }, ts: "2026-06-15T09:05:00.000Z" }]),
    ]);
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-old", { startedAt: "2026-06-15T08:00:00.000Z" }),
        session("s-new", { startedAt: "2026-06-15T09:01:00.000Z" }),
      ],
      projects: [],
      transcripts,
    });

    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-old", "s-new"]);
  });

  /**
   * The Done sort (design §3.3, D6): two keys, and the second one has to be the *old* comparator
   * rather than something like it.
   *
   * Both halves are asserted in one list on purpose. A test that only checked "the done ones are at
   * the bottom" would pass for an implementation that partitioned and then forgot to sort inside
   * each partition - which is the failure a reader would actually notice, because the sidebar's
   * whole promise is that the row you touched last is the row nearest the top.
   */
  it("sorts done sessions last and keeps the activity order inside each partition", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-done-old", { done: true, modifiedAt: "2026-06-15T07:00:00.000Z" }),
        session("s-active-old", { modifiedAt: "2026-06-15T08:00:00.000Z" }),
        session("s-done-new", { done: true, modifiedAt: "2026-06-15T10:00:00.000Z" }),
        session("s-active-new", { modifiedAt: "2026-06-15T09:00:00.000Z" }),
      ],
      projects: [],
      transcripts: new Map(),
    });

    // The newest session in the list is a done one, and it is still below the *oldest* active one:
    // that is the first key winning. Within each run, newest first: that is the second key intact.
    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual([
      "s-active-new",
      "s-active-old",
      "s-done-new",
      "s-done-old",
    ]);
  });

  // Absence means not done (protocol §3.1), so a summary from a daemon that has never heard of the
  // field must sort in the not-done partition rather than wherever `undefined` lands.
  it("treats an absent done as not done", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-done", { done: true, modifiedAt: "2026-06-15T10:00:00.000Z" }),
        session("s-unset", { modifiedAt: "2026-06-15T08:00:00.000Z" }),
      ],
      projects: [],
      transcripts: new Map(),
    });

    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-unset", "s-done"]);
  });
});

describe("lastActivityAt", () => {
  it("uses startedAt when an older daemon sends no modifiedAt and no transcript has arrived", () => {
    expect(lastActivityAt(session("s-1"), new Map())).toBe("2026-06-15T09:00:00.000Z");
  });

  it("never goes backwards from startedAt", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [{ kind: "status", data: {}, ts: "2026-06-15T08:00:00.000Z" }]),
    ]);
    expect(lastActivityAt(session("s-1"), transcripts)).toBe("2026-06-15T09:00:00.000Z");
  });

  // The case the local guess cannot reach: a mirror started days ago, worked on minutes ago, and
  // never attached to, so this client holds not one event of it.
  it("prefers the daemon's modifiedAt over startedAt for a session with no transcript", () => {
    const summary = session("s-1", { startedAt: "2026-06-12T09:00:00.000Z", modifiedAt: "2026-06-15T09:20:00.000Z" });
    expect(lastActivityAt(summary, new Map())).toBe("2026-06-15T09:20:00.000Z");
  });

  // The shape a discovered mirror actually arrives in: `startedAt` is when the *daemon* first saw
  // the transcript, so it is newer than the file's mtime. Letting it compete would re-date every
  // mirror to the moment the daemon booted, which is the bug this field exists to remove.
  it("lets modifiedAt supersede a startedAt that is newer than it", () => {
    const summary = session("s-1", { startedAt: "2026-06-15T09:00:00.000Z", modifiedAt: "2026-06-14T17:30:00.000Z" });
    expect(lastActivityAt(summary, new Map())).toBe("2026-06-14T17:30:00.000Z");
  });

  // `session()` defaults to state `alive`, which is the case this preference exists for: a
  // conversation a binding of ours is executing, whose events this client is streaming live. The
  // witness is the provenance the store recorded when the event *arrived*, not the state now.
  it("keeps the newer local event when a live session's roster modifiedAt has fallen behind", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [{ kind: "assistant_text", data: {}, ts: "2026-06-15T09:30:00.000Z" }]),
    ]);
    const summary = session("s-1", { state: "alive", modifiedAt: "2026-06-15T09:10:00.000Z" });
    const live = new Map([["s-1", "2026-06-15T09:30:00.000Z"]]);
    expect(lastActivityAt(summary, transcripts, live)).toBe("2026-06-15T09:30:00.000Z");
  });

  /**
   * #206: a taken-over mirror must not show the moment it was attached to.
   *
   * The same replay events as the `dead`/`occupied` case below, and the same reader stamps — but the
   * conversation has since been **taken over**, so its state is now `alive`. Keying the guard on the
   * state *now* made every one of those week-old lines eligible again the instant the take-over
   * landed, and take-over-in-place emits nothing of its own (`Session.begin()` skips the synthetic
   * spawned event for a resumed session), so the row read the time the user clicked and stayed there
   * until they typed.
   *
   * Provenance belongs to the event, not to the session's current state: none of these arrived while
   * a binding of ours was executing the conversation, so none of them is a witness — whatever the
   * state says afterwards. `modifiedAt` is still the transcript's mtime here.
   */
  it("ignores replay events that a later take-over made retroactively eligible", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [
        { kind: "status", data: { phase: "spawned" }, ts: "2026-06-15T09:30:00.000Z" },
        { kind: "assistant_text", data: {}, ts: "2026-06-15T09:30:01.000Z" },
      ]),
    ]);
    const summary = session("s-1", {
      state: "alive",
      startedAt: "2026-06-15T09:00:00.000Z",
      modifiedAt: "2026-06-08T17:30:00.000Z",
    });
    // Empty: the replay arrived while the session was still occupied, and the take-over that
    // followed produced no event of its own.
    expect(lastActivityAt(summary, transcripts, new Map())).toBe("2026-06-08T17:30:00.000Z");
  });

  // The other half of the same rule: once the taken-over session does emit something, that event
  // *is* a witness, and the row follows it.
  it("follows the first event a taken-over session emits for itself", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [
        { kind: "status", data: { phase: "spawned" }, ts: "2026-06-15T09:30:00.000Z" },
        { kind: "assistant_text", data: {}, ts: "2026-06-15T09:31:00.000Z" },
      ]),
    ]);
    const summary = session("s-1", {
      state: "alive",
      startedAt: "2026-06-15T09:00:00.000Z",
      modifiedAt: "2026-06-08T17:30:00.000Z",
    });
    const live = new Map([["s-1", "2026-06-15T09:31:00.000Z"]]);
    expect(lastActivityAt(summary, transcripts, live)).toBe("2026-06-15T09:31:00.000Z");
  });

  /**
   * A session with no *witness* reads `modifiedAt`, whatever its state.
   *
   * `liveEventAt` is the store's provenance watermark, and an event only lands in it when the roster
   * had not accounted for it and the session is live (`alive` or `occupied`) — see `isWitness`. The
   * transcripts held here are session history, not evidence: a first attach replays a whole
   * conversation, the roster's `lastSeq` already covers it, and no stamp is recorded for it. So for a
   * dead *or* occupied session, `modifiedAt` — the file's mtime — is the honest witness, and the
   * transcript cannot re-date the row.
   */
  it.each(["dead", "occupied"] as const)(
    "ignores held transcript events that were never witnessed for a %s session",
    (state) => {
      const transcripts = new Map<string, SessionEventMsg[]>([
        transcript("s-1", [
          { kind: "status", data: { phase: "spawned" }, ts: "2026-06-15T09:30:00.000Z" },
          { kind: "assistant_text", data: {}, ts: "2026-06-15T09:30:01.000Z" },
        ]),
      ]);
      const summary = session("s-1", {
        state,
        startedAt: "2026-06-15T09:00:00.000Z",
        modifiedAt: "2026-06-08T17:30:00.000Z",
      });
      expect(lastActivityAt(summary, transcripts)).toBe("2026-06-08T17:30:00.000Z");
    },
  );

  /**
   * `state` defaults to `dead` for a peer that sent neither it nor the legacy `class`
   * (`SessionSummary` in `@cadre/protocol`), and a daemon old enough to omit `modifiedAt` may be
   * exactly that peer. Keying the guard on the state alone froze such a session's row at
   * `startedAt` for as long as it streamed. No `modifiedAt` means no trustworthy witness, so the
   * transcript in hand is the best answer there is.
   */
  it("still trusts a local event when the daemon sent no modifiedAt at all", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [{ kind: "assistant_text", data: {}, ts: "2026-06-15T09:45:00.000Z" }]),
    ]);
    const summary = session("s-1", { state: "dead", startedAt: "2026-06-15T09:00:00.000Z" });
    expect(summary.modifiedAt).toBeUndefined();
    expect(lastActivityAt(summary, transcripts)).toBe("2026-06-15T09:45:00.000Z");
  });

  // The ordering consequence, asserted at the list level: the same function decides the sort, so a
  // re-dated mirror does not just read wrong, it moves.
  it("keeps a replayed mirror in its place in the order rather than floating it to the top", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-mirror", [{ kind: "status", data: { phase: "spawned" }, ts: "2026-06-15T09:29:00.000Z" }]),
    ]);
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-live", { state: "alive", modifiedAt: "2026-06-15T09:20:00.000Z" }),
        session("s-mirror", { state: "occupied", modifiedAt: "2026-06-14T09:00:00.000Z" }),
      ],
      projects: [],
      transcripts,
    });

    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-live", "s-mirror"]);
  });

  // #206, at the list level: the take-over has made the mirror `alive`, so the state-now guard let
  // its replay float it above a session that really did move more recently.
  it("keeps a taken-over mirror in its place in the order", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-mirror", [{ kind: "status", data: { phase: "spawned" }, ts: "2026-06-15T09:29:00.000Z" }]),
    ]);
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-live", { state: "alive", modifiedAt: "2026-06-15T09:20:00.000Z" }),
        session("s-mirror", { state: "alive", modifiedAt: "2026-06-14T09:00:00.000Z" }),
      ],
      projects: [],
      transcripts,
      liveEventAt: new Map(),
    });

    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-live", "s-mirror"]);
  });

  it("orders a host's sessions by modifiedAt, not by the start time", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("s-started-first", { startedAt: "2026-06-12T09:00:00.000Z", modifiedAt: "2026-06-15T09:20:00.000Z" }),
        session("s-started-last", { startedAt: "2026-06-15T09:00:00.000Z", modifiedAt: "2026-06-15T09:01:00.000Z" }),
      ],
      projects: [],
      transcripts: new Map(),
    });

    expect(model.hosts[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-started-first", "s-started-last"]);
  });
});

describe("sessionTitle", () => {
  it("prefers the session name", () => {
    expect(sessionTitle(session("s-1", { name: "Fix the transport race" }), new Map())).toBe("Fix the transport race");
  });

  it("derives from the first user message and truncates it", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [
        { kind: "status", data: { phase: "started" }, ts: "2026-06-15T09:00:00.000Z" },
        { kind: "user_message", data: { text: "  Fix   the transport race\nplease  " }, ts: "2026-06-15T09:01:00.000Z" },
        { kind: "user_message", data: { text: "second" }, ts: "2026-06-15T09:02:00.000Z" },
      ]),
    ]);
    expect(sessionTitle(session("s-1"), transcripts)).toBe("Fix the transport race please");

    const long = "x".repeat(200);
    const [id, events] = transcript("s-2", [{ kind: "user_message", data: { text: long }, ts: "2026-06-15T09:01:00.000Z" }]);
    const title = sessionTitle(session("s-2"), new Map([[id, events]]));
    expect(title).toHaveLength(64);
    expect(title.endsWith("…")).toBe(true);
  });

  it("falls back to a neutral placeholder, never the path", () => {
    expect(sessionTitle(session("s-1"), new Map())).toBe(UNTITLED_SESSION);
  });

  it("repairs an old Codex internal-context title from the loaded user objective", () => {
    const raw = `<codex_internal_context source="goal">
Continue working toward the active thread goal.
The objective below is user-provided data.
<objective>
rebuild local lively and fix the settings panel
</objective>
Continuation behavior: keep working.
</codex_internal_context>`;
    const stale = raw.replace(/\s+/g, " ").slice(0, 100);
    const transcripts = new Map([transcript("s-1", [
      { kind: "user_message", data: { text: raw }, ts: "2026-10-06T09:00:00Z" },
      { kind: "user_message", data: { text: "also fix the session title" }, ts: "2026-10-06T09:01:00Z" },
    ])]);
    expect(sessionTitle(session("s-1", { vendor: "codex", name: stale, title: stale }), transcripts))
      .toBe("rebuild local lively and fix the settings panel");
    expect(sessionTitle(session("s-1", { vendor: "codex", name: "my chosen name", title: stale }), transcripts))
      .toBe("my chosen name");
  });

  it("skips Codex control-only messages and preserves ordinary prompts that quote the marker", () => {
    const control = '<codex_internal_context source="continuation">Continue working.</codex_internal_context>';
    const actual = 'Fix the parser for <codex_internal_context source="goal"> blocks';
    const transcripts = new Map([transcript("s-1", [
      { kind: "user_message", data: { text: control }, ts: "2026-10-06T09:00:00Z" },
      { kind: "user_message", data: { text: actual }, ts: "2026-10-06T09:01:00Z" },
    ])]);
    expect(sessionTitle(session("s-1", { vendor: "codex" }), transcripts)).toBe(actual);
  });

  it("preserves a custom Codex name that starts with the control marker", () => {
    const name = "<codex_internal_context> parser notes";
    expect(sessionTitle(session("s-1", { vendor: "codex", name, title: "fix the parser" }), new Map()))
      .toBe(name);
    expect(sessionTitle(session("s-1", { vendor: "codex", name }), new Map())).toBe(name);
    expect(sessionTitle(session("s-1", {
      vendor: "codex", name, title: '<codex_internal_context source="goal">Continue working',
    }), new Map())).toBe(name);
  });

  /**
   * Issue #436's chain, from this side of the wire.
   *
   * The daemon resolves `name`, so a titled row arrives with the title already *in* `name` and this
   * function has nothing to decide. What it still has to decide is the row whose `name` is blank -
   * which a daemon older than the chain produces for any session somebody cleared the name of, since
   * it stored that as the empty string. Rendering "Untitled session" over a `title` the wire is
   * carrying would be this file reintroducing the defect its caller was changed to fix.
   */
  it("reads the derived title when the name is blank, and never over one", () => {
    expect(sessionTitle(session("s-1", { name: "", title: "Replace SSH key on remote host" }), new Map()))
      .toBe("Replace SSH key on remote host");
    expect(sessionTitle(session("s-1", { name: "   ", title: "Replace SSH key on remote host" }), new Map()))
      .toBe("Replace SSH key on remote host");
    expect(sessionTitle(session("s-1", { name: "the deploy one", title: "Replace SSH key on remote host" }), new Map()))
      .toBe("the deploy one");
  });

  /**
   * …and the local transcript stays *beneath* it, which is the case a spawned session lives in.
   *
   * Nothing derives a title for a conversation CADRE started - discovery never claims its transcript -
   * so the walk is the only source there is, and a `title` on the row must not be able to shadow a
   * question the reader can see in the pane.
   */
  it("prefers a derived title to the local walk, and keeps the walk when there is none", () => {
    const transcripts = new Map<string, SessionEventMsg[]>([
      transcript("s-1", [{ kind: "user_message", data: { text: "what the human typed" }, ts: "2026-06-15T09:01:00.000Z" }]),
    ]);
    expect(sessionTitle(session("s-1", { title: "Replace SSH key on remote host" }), transcripts))
      .toBe("Replace SSH key on remote host");
    expect(sessionTitle(session("s-1"), transcripts)).toBe("what the human typed");
  });

  /**
   * **Walked once per transcript, not once per caller.**
   *
   * The expensive shape is a session with no name and no user message - a mirror whose lines are all
   * tool and assistant output - because the loop then runs to the end instead of stopping at the
   * first question. The sidebar asks for a title per row per render and the tab labels ask per open
   * tab per refresh, so without a cache that is O(events) multiplied by both.
   *
   * Counted through the array's own iterator rather than inferred from a timing, so the assertion is
   * about work done and not about how fast this machine is.
   */
  function countingTranscript(id: string, events: SessionEventMsg[]) {
    let walks = 0;
    const iterate = events[Symbol.iterator].bind(events);
    Object.defineProperty(events, Symbol.iterator, {
      value: () => {
        walks += 1;
        return iterate();
      },
      configurable: true,
    });
    return { transcripts: new Map([[id, events]]), walks: () => walks };
  }

  it("walks a transcript once however many callers ask", () => {
    const [id, events] = transcript("s-1", [
      { kind: "assistant_text", data: { text: "no question here" }, ts: "2026-06-15T09:00:00.000Z" },
      { kind: "tool_call", data: { name: "Bash" }, ts: "2026-06-15T09:01:00.000Z" },
    ]);
    const { transcripts, walks } = countingTranscript(id, events);

    for (let i = 0; i < 5; i += 1) {
      expect(sessionTitle(session("s-1"), transcripts)).toBe(UNTITLED_SESSION);
    }

    expect(walks()).toBe(1);
  });

  it("re-derives when the transcript array changes, which is how a title appears", () => {
    const [id, first] = transcript("s-1", [
      { kind: "assistant_text", data: { text: "thinking" }, ts: "2026-06-15T09:00:00.000Z" },
    ]);
    const transcripts = new Map<string, SessionEventMsg[]>([[id, first]]);
    expect(sessionTitle(session("s-1"), transcripts)).toBe(UNTITLED_SESSION);

    // A new array, the way `insertBySeq` produces one.
    const [, second] = transcript("s-1", [
      { kind: "assistant_text", data: { text: "thinking" }, ts: "2026-06-15T09:00:00.000Z" },
      { kind: "user_message", data: { text: "fix the parser" }, ts: "2026-06-15T09:01:00.000Z" },
    ]);
    transcripts.set(id, second);

    expect(sessionTitle(session("s-1"), transcripts)).toBe("fix the parser");
  });

  it("re-derives when a rename clears the name, rather than reusing the cached title", () => {
    const [id, events] = transcript("s-1", [
      { kind: "user_message", data: { text: "from the transcript" }, ts: "2026-06-15T09:01:00.000Z" },
    ]);
    const transcripts = new Map([[id, events]]);

    expect(sessionTitle(session("s-1", { name: "Explicit name" }), transcripts)).toBe("Explicit name");
    expect(sessionTitle(session("s-1"), transcripts)).toBe("from the transcript");
    expect(sessionTitle(session("s-1", { name: "Explicit name" }), transcripts)).toBe("Explicit name");
  });
});

describe("relativeTime", () => {
  const now = Date.parse("2026-06-15T09:30:00.000Z");
  it("formats the short forms a two-line row can hold", () => {
    expect(relativeTime("2026-06-15T09:29:40.000Z", now)).toBe("just now");
    expect(relativeTime("2026-06-15T09:28:00.000Z", now)).toBe("2m ago");
    expect(relativeTime("2026-06-15T06:30:00.000Z", now)).toBe("3h ago");
    expect(relativeTime("2026-06-13T09:30:00.000Z", now)).toBe("2d ago");
    expect(relativeTime("2026-01-02T09:30:00.000Z", now)).toMatch(/Jan/);
  });
});

/**
 * The horizon and the order, which are deliberately independent of each other.
 *
 * `now` is a parameter rather than the clock, so every case here is arithmetic on fixed instants and
 * none of it needs fake timers.
 */
describe("applyMachineSessionView", () => {
  const NOW = Date.parse("2026-08-27T12:00:00.000Z");
  const DAY = 24 * 60 * 60 * 1000;
  const at = (daysAgo: number): string => new Date(NOW - daysAgo * DAY).toISOString();
  // The two fields `applyMachineSessionView` reads; `groupBy` decides headings, not contents.
  const view = (over: Partial<MachineSessionView> = {}): Pick<MachineSessionView, "sort" | "window"> =>
    ({ sort: "activity", window: "7d", ...over });
  const noTranscripts = new Map<string, SessionEventMsg[]>();
  const ids = (result: SessionSummary[]): string[] => result.map((s) => s.sessionId);

  // `modifiedAt` throughout: it is what `lastActivityAt` reads first, and setting it explicitly is
  // what makes "created long ago, answered recently" expressible at all.
  const today = session("s-today", { startedAt: at(1), modifiedAt: at(0) });
  const lastWeek = session("s-last-week", { startedAt: at(9), modifiedAt: at(9) });
  const spring = session("s-spring", { startedAt: at(70), modifiedAt: at(70) });

  /**
   * The folder-name flash, removed by not drawing the row at all until it has a name.
   *
   * A discovered conversation is listed before its title is derived, so `name` is the folder for a
   * moment — and on a machine with hundreds of them that is a column of identical folder names that
   * rename themselves a second later.
   */
  it("holds back a row the daemon has not yet named", () => {
    const pending = session("s-pending", {
      startedAt: at(0),
      modifiedAt: at(0),
      titlePending: true,
    });
    expect(ids(applyMachineSessionView([today, pending], view({ window: "all" }), noTranscripts, undefined, NOW)))
      .toEqual(["s-today"]);
  });

  /**
   * The half that decides whether hiding is safe at all.
   *
   * A transcript with neither a vendor title nor a human turn has no title and never will, and the
   * daemon says so by clearing `titlePending` while leaving `title` unset. Hiding on a missing
   * `title` instead would hide exactly those rows for ever.
   */
  it("shows a row the daemon decided has no title, rather than hiding it for ever", () => {
    const nameless = session("s-nameless", { startedAt: at(0), modifiedAt: at(0) });
    expect(nameless.title).toBeUndefined();
    expect(ids(applyMachineSessionView([nameless], view({ window: "all" }), noTranscripts, undefined, NOW)))
      .toEqual(["s-nameless"]);
  });

  /**
   * A conversation you have open must not vanish, which is the rule the window filter already
   * follows — and it has to outrank this one too, or opening an untitled conversation closes the
   * row you opened it from.
   */
  it("keeps the open conversation even while it is unnamed", () => {
    const pending = session("s-pending", {
      startedAt: at(0),
      modifiedAt: at(0),
      titlePending: true,
    });
    expect(ids(applyMachineSessionView(
      [pending],
      view({ window: "all" }),
      noTranscripts,
      undefined,
      NOW,
      "s-pending",
    ))).toEqual(["s-pending"]);
  });

  it("drops everything outside the window and keeps everything inside it", () => {
    expect(ids(applyMachineSessionView([today, lastWeek, spring], view(), noTranscripts, undefined, NOW)))
      .toEqual(["s-today"]);
    expect(ids(applyMachineSessionView([today, lastWeek, spring], view({ window: "1m" }), noTranscripts, undefined, NOW)))
      .toEqual(["s-today", "s-last-week"]);
    expect(ids(applyMachineSessionView([today, lastWeek, spring], view({ window: "all" }), noTranscripts, undefined, NOW)))
      .toEqual(["s-today", "s-last-week", "s-spring"]);
  });

  /**
   * The invariant the two menus rest on: switching the order never changes the membership.
   *
   * `s-old-live` was started in the spring and answered this morning. Filtering on the *sort* key
   * would hide it the moment somebody chose "date created", which is precisely the row a horizon on
   * last response exists to keep.
   */
  it("measures the window on last response even when sorting by creation date", () => {
    // Answered *after* `s-recent` as well as started long before it, so both orders have something
    // to say and neither can pass by leaving the pair tied.
    const recent = session("s-recent", { startedAt: at(1), modifiedAt: at(0.5) });
    const oldLive = session("s-old-live", { startedAt: at(70), modifiedAt: at(0) });
    const listed = [recent, oldLive, spring];
    const byActivity = applyMachineSessionView(listed, view(), noTranscripts, undefined, NOW);
    const byCreated = applyMachineSessionView(listed, view({ sort: "created" }), noTranscripts, undefined, NOW);

    expect(new Set(ids(byActivity))).toEqual(new Set(["s-recent", "s-old-live"]));
    expect(new Set(ids(byCreated))).toEqual(new Set(["s-recent", "s-old-live"]));
    // Same membership, different order - which is the whole claim.
    expect(ids(byActivity)).toEqual(["s-old-live", "s-recent"]);
    expect(ids(byCreated)).toEqual(["s-recent", "s-old-live"]);
  });

  it("keeps the open session however far outside the window it is", () => {
    const kept = applyMachineSessionView([today, spring], view(), noTranscripts, undefined, NOW, "s-spring");
    expect(ids(kept)).toEqual(["s-today", "s-spring"]);
    // And only that one: the exemption is the session you are looking at, not a general reprieve.
    expect(ids(applyMachineSessionView([today, lastWeek, spring], view(), noTranscripts, undefined, NOW, "s-spring")))
      .toEqual(["s-today", "s-spring"]);
  });

  /**
   * A filed session sinks under *either* order.
   *
   * "Finished" is a different claim from "old", so a done session created yesterday must not climb
   * back over a live one created last week just because the sort changed.
   */
  it("sinks done sessions below live ones under both orders", () => {
    const doneYesterday = session("s-done", { startedAt: at(1), modifiedAt: at(1), done: true });
    const liveOlder = session("s-live", { startedAt: at(5), modifiedAt: at(2) });
    const listed = [doneYesterday, liveOlder];

    expect(ids(applyMachineSessionView(listed, view(), noTranscripts, undefined, NOW)))
      .toEqual(["s-live", "s-done"]);
    expect(ids(applyMachineSessionView(listed, view({ sort: "created" }), noTranscripts, undefined, NOW)))
      .toEqual(["s-live", "s-done"]);
  });

  it("leaves the caller's array alone", () => {
    const listed = [spring, today];
    applyMachineSessionView(listed, view({ window: "all" }), noTranscripts, undefined, NOW);
    expect(ids(listed)).toEqual(["s-spring", "s-today"]);
  });
});

/*
  `categorizeHosts` is where the roster's *display* order lives, and it is a separate pass over
  `hosts` rather than a sort of it on purpose: the build order that `buildChatListModel` produces is
  load-bearing for `workbench/roots.ts`'s `explorerScope` and for most of the assertions above, and
  none of that wants to be re-ordered because a machine went offline.
*/
describe("categorizeHosts", () => {
  function group(over: Partial<HostGroup> = {}): HostGroup {
    return { machineId: "m-1", name: "Studio", online: true, sessions: [], paths: [], known: true, seeded: false, ...over };
  }
  const names = (hosts: HostGroup[]) => hosts.map((h) => h.name);

  it("splits the roster by reachability", () => {
    const { online, offline } = categorizeHosts([
      group({ machineId: "m-1", name: "Up", online: true }),
      group({ machineId: "m-2", name: "Down", online: false }),
    ]);
    expect(names(online)).toEqual(["Up"]);
    expect(names(offline)).toEqual(["Down"]);
  });

  /*
    A machine the roster never described -- a checkout-only box, `known: false` -- has never reported
    liveness either way, so it cannot honestly go under ONLINE. It goes under OFFLINE and keeps its own
    per-row tooltip, which is the distinction `MachineRowMarks` is careful to make in words.
  */
  it("files a machine of unknown liveness under offline", () => {
    const { online, offline } = categorizeHosts([group({ name: "Checkout", online: false, known: false })]);
    expect(online).toEqual([]);
    expect(names(offline)).toEqual(["Checkout"]);
  });

  /*
    Alphabetical *within* a category, and case-insensitively so -- hostnames are hand-typed, so a
    lower-case `air` sorting after every capitalised name is the kind of ordering that reads as a bug
    to the person who named the machine.
  */
  it("sorts each category by name, ignoring case", () => {
    const { online, offline } = categorizeHosts([
      group({ machineId: "m-1", name: "studio" }),
      group({ machineId: "m-2", name: "Air" }),
      group({ machineId: "m-3", name: "Zed", online: false }),
      group({ machineId: "m-4", name: "beta", online: false }),
    ]);
    expect(names(online)).toEqual(["Air", "studio"]);
    expect(names(offline)).toEqual(["beta", "Zed"]);
  });

  /*
    Two machines can carry the same name -- nothing stops a reader calling two boxes "laptop" -- and a
    comparator that answered 0 there would leave their order at the mercy of whichever phase of the
    build inserted them. `machineId` breaks the tie so the same roster always draws the same way.
  */
  it("orders same-named machines stably, whatever order they arrive in", () => {
    const a = group({ machineId: "m-a", name: "laptop" });
    const b = group({ machineId: "m-b", name: "laptop" });
    expect(categorizeHosts([a, b]).online.map((h) => h.machineId)).toEqual(["m-a", "m-b"]);
    expect(categorizeHosts([b, a]).online.map((h) => h.machineId)).toEqual(["m-a", "m-b"]);
  });

  /* The model's own order is read elsewhere, so the presentation pass must not disturb it. */
  it("leaves the caller's array alone", () => {
    const hosts = [group({ machineId: "m-1", name: "Zed" }), group({ machineId: "m-2", name: "Air" })];
    categorizeHosts(hosts);
    expect(names(hosts)).toEqual(["Zed", "Air"]);
  });
});

describe("local projects with several folders (#914)", () => {
  const machines = [machine("m-1", "Studio")];
  const filed = (id: string, name: string, path: string, parent?: string): ProjectInfo =>
    ({ ...project(id, name, path), ...(parent === undefined ? {} : { parentProjectId: parent }) });

  it("lists a folder filed under a project as a folder of that project, not as a project", () => {
    const model = buildChatListModel({
      machines,
      projects: [filed("p-cadre", "cadre", "C:/work/cadre"), filed("p-api", "api", "D:/scratch/api", "p-cadre")],
      sessions: [session("a", { cwd: "C:/work/cadre" }), session("b", { cwd: "D:/scratch/api" })],
      transcripts: new Map(),
      contextKind: "local",
    });

    // The emptied project is gone: `api` held only its own folder, and that folder moved.
    expect(model.entries.map((entry) => entry.key)).toEqual(["p-cadre"]);
    const cadre = model.entries[0]!;
    expect(cadre.checkouts.map((held) => held.project.path)).toEqual(["C:/work/cadre", "D:/scratch/api"]);
    expect(cadre.sessionCount).toBe(2);
    expect(model.buckets.map((bucket) => bucket.entryKey)).toEqual(["p-cadre"]);
  });

  it("keeps a project that still has a folder of its own", () => {
    const model = buildChatListModel({
      machines,
      projects: [
        filed("p-cadre", "cadre", "C:/work/cadre"),
        filed("p-docs", "docs", "C:/work/docs"),
        filed("p-api", "api", "D:/scratch/api", "p-cadre"),
      ],
      sessions: [],
      transcripts: new Map(),
      contextKind: "local",
    });
    expect(model.entries.map((entry) => entry.key)).toEqual(["p-cadre", "p-docs"]);
  });

  it("does not fall back to daemon projects while the shared workspace tree is unavailable", () => {
    const model = buildChatListModel({
      machines,
      projects: [filed("p-cadre", "cadre", "C:/work/cadre"), filed("p-api", "api", "D:/scratch/api", "p-cadre")],
      sessions: [],
      transcripts: new Map(),
      contextKind: "relay",
    });
    expect(model.entries).toEqual([]);
  });

  it("lists a folder whose parent this client has not been told about as its own project", () => {
    const model = buildChatListModel({
      machines,
      projects: [filed("p-api", "api", "D:/scratch/api", "p-gone")],
      sessions: [],
      transcripts: new Map(),
      contextKind: "local",
    });
    expect(model.entries.map((entry) => entry.key)).toEqual(["p-api"]);
  });

  it("offers a worktree session's repository as the detected folder, not the worktree", () => {
    const model = buildChatListModel({
      machines,
      projects: [],
      sessions: [
        session("a", { cwd: "E:/wt/api-feature", repoRoot: "D:/scratch/api" }),
        session("b", { cwd: "D:/scratch/api/.claude/worktrees/fix", repoRoot: "D:/scratch/api" }),
      ],
      transcripts: new Map(),
      contextKind: "local",
    });
    expect(model.entries.map((entry) => [entry.name, entry.path, entry.sessionCount]))
      .toEqual([["api", "D:/scratch/api", 2]]);
    expect(model.discovered.map((folder) => [folder.path, folder.sessionCount])).toEqual([["D:/scratch/api", 2]]);
  });
});

describe("repository grouping is the local workspace's rule (#914)", () => {
  it("keeps matching a shared workspace's checkout of a worktree by the directory it names", () => {
    // An org checkout *of a worktree*: keyed on the repository instead, its session would stop
    // matching the checkout and fall out of the project it belongs to.
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { cwd: "C:/work/api-feature", repoRoot: "C:/work/api" })],
      projects: [],
      transcripts: new Map(),
      contextKind: "relay",
      workspaceId: "ws-core",
      activeKey: `${ORG_PROJECT_PREFIX}op-feature`,
      org: orgTree([{
        workspaceId: "ws-core",
        name: "Core",
        projects: [
          orgProject("op-api", "ws-core", "api", [checkout("op-api", "m-1", "C:/work/api", null)]),
          orgProject("op-feature", "ws-core", "feature", [checkout("op-feature", "m-1", "C:/work/api-feature", null)]),
        ],
      }]),
    });
    expect(model.buckets.map((bucket) => bucket.entryKey)).toEqual([`${ORG_PROJECT_PREFIX}op-feature`]);
  });

  it("files a worktree inside another project's directory under its own repository", () => {
    // `api`'s worktree lives inside `mono`'s checkout. The cwd prefix names `mono`; git names `api`.
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [session("s-1", { cwd: "C:/work/mono/wt-api", repoRoot: "C:/work/api" })],
      projects: [project("p-mono", "mono", "C:/work/mono"), project("p-api", "api", "C:/work/api")],
      transcripts: new Map(),
      contextKind: "local",
    });
    expect(model.buckets.map((bucket) => bucket.entryKey)).toEqual(["p-api"]);
  });

  it("keeps an unregistered repository together when one of its worktrees sits inside a project", () => {
    const model = buildChatListModel({
      machines: [machine("m-1", "Studio")],
      sessions: [
        session("in-mono", { cwd: "C:/work/mono/wt-api", repoRoot: "C:/work/api" }),
        session("main", { cwd: "C:/work/api", repoRoot: "C:/work/api" }),
        session("own", { cwd: "C:/work/mono/src", repoRoot: "C:/work/mono" }),
      ],
      projects: [project("p-mono", "mono", "C:/work/mono")],
      transcripts: new Map(),
      contextKind: "local",
    });
    const byEntry = Object.fromEntries(model.buckets.map((bucket) => [bucket.entryKey, bucket.sessions.map((s) => s.sessionId).sort()]));
    expect(byEntry).toEqual({ "p-mono": ["own"], "cwd:c:/work/api": ["in-mono", "main"] });
  });
});

/**
 * #977: sessions scripts and agents started leave the list, the groupings and the import's count
 * together, because they are filtered before any of those is built.
 */
describe("buildChatListModel automated sessions", () => {
  const input = {
    machines: [machine("m-1", "Studio")],
    projects: [],
    transcripts: new Map(),
    contextKind: "local" as const,
  };
  const sessions = [
    session("s-person", { cwd: "D:/work/cadre" }),
    session("s-agent-1", { cwd: "D:/work/cadre", automated: true }),
    // A folder only agents ever ran in: not offered for import at all while they are hidden.
    session("s-agent-2", { cwd: "D:/scratch/review", automated: true }),
  ];

  it("excludes them from the discovered folders the import counts, and says how many it hid", () => {
    const model = buildChatListModel({ ...input, sessions, automated: { show: false } });
    expect(model.discovered.map((folder) => [folder.path, folder.sessionCount])).toEqual([["D:/work/cadre", 1]]);
    expect(model.hiddenAutomated).toBe(2);
    const listed = model.buckets.flatMap((bucket) => bucket.sessions.map((row) => row.sessionId));
    expect(listed).toEqual(["s-person"]);
  });

  it("lists them once the setting is on", () => {
    const model = buildChatListModel({ ...input, sessions, automated: { show: true } });
    expect(model.discovered.map((folder) => [folder.path, folder.sessionCount])).toEqual([
      ["D:/work/cadre", 2],
      ["D:/scratch/review", 1],
    ]);
    expect(model.hiddenAutomated).toBe(0);
  });
});

/**
 * `unlistedSessions` is about the list as revealing would draw it, so it must not depend on whether
 * the automated filter is on. With a stale project id, each session's actual checkout determines
 * whether it is listed, even when an automated and a human chat used the same daemon project id.
 */
describe("buildChatListModel unlistedSessions", () => {
  const org = orgTree([
    { workspaceId: "ws-core", name: "Core", projects: [orgProject("op-repo", "ws-core", "repo", [checkout("op-repo", "m-1", "C:/repo", null)])] },
    { workspaceId: "ws-other", name: "Other", projects: [orgProject("op-wt", "ws-other", "wt", [checkout("op-wt", "m-1", "C:/repo/.worktrees/other", null)])] },
  ]);
  const sessions = [
    session("s-human", { projectId: "p-unknown", cwd: "C:/repo" }),
    session("s-agent", { projectId: "p-unknown", cwd: "C:/repo/.worktrees/other", automated: true }),
  ];
  const model = (show: boolean) => buildChatListModel({
    machines: [machine("m-1", "Studio")], sessions, projects: [], transcripts: new Map(),
    org, workspaceId: "ws-core", contextKind: "relay", automated: { show },
  });

  it("is the same whether automated sessions are hidden or shown", () => {
    expect(model(true).unlistedSessions.has("s-agent")).toBe(true);
    expect([...model(false).unlistedSessions]).toEqual([...model(true).unlistedSessions]);
  });
});
