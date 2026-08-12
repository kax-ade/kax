import { describe, expect, it } from "vitest";
import type { MachineInfo, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { groupSessionsByMachine } from "./machine-overview.js";

function machine(machineId: string, online: boolean, capabilities: MachineInfo["capabilities"] = []): MachineInfo {
  return {
    machineId,
    name: machineId,
    online,
    capabilities,
    lastSeenAt: "2026-06-15T09:30:00.000Z",
  };
}

function session(sessionId: string, machineId: string): SessionSummary {
  return {
    sessionId,
    machineId,
    vendor: "claude",
    cwd: `/work/${sessionId}`,
    name: sessionId,
    status: "running",
    startedAt: "2026-06-15T09:30:00.000Z",
    lastSeq: 0,
    state: "alive" as const,
  };
}

describe("groupSessionsByMachine", () => {
  it("orders online machines first while preserving input order within each state", () => {
    const groups = groupSessionsByMachine(
      [machine("lab", false), machine("studio", true), machine("laptop", true), machine("archive", false)],
      [],
    );

    expect(groups.map((group) => group.machine.machineId)).toEqual(["studio", "laptop", "lab", "archive"]);
    expect(groups.every((group) => group.sessions.length === 0)).toBe(true);
  });

  it("matches sessions to machines and preserves unknown-machine sessions in trailing groups", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true, ["claude"]), machine("lab", false, ["codex"])],
      [
        session("s-studio", "studio"),
        session("s-unknown-1", "missing-a"),
        session("s-lab", "lab"),
        session("s-unknown-2", "missing-a"),
        session("s-unknown-3", "missing-b"),
      ],
    );

    expect(groups.map((group) => group.machine.machineId)).toEqual(["studio", "lab", "missing-a", "missing-b"]);
    expect(groups[0]!.sessions.map((item) => item.sessionId)).toEqual(["s-studio"]);
    expect(groups[1]!.sessions.map((item) => item.sessionId)).toEqual(["s-lab"]);
    expect(groups[2]!.machine).toMatchObject({ machineId: "missing-a", name: "Unknown machine", online: false });
    expect(groups[2]!.sessions.map((item) => item.sessionId)).toEqual(["s-unknown-1", "s-unknown-2"]);
    expect(groups[3]!.sessions.map((item) => item.sessionId)).toEqual(["s-unknown-3"]);
  });
});

function project(projectId: string, machineId: string, name: string): ProjectInfo {
  return {
    projectId,
    machineId,
    name,
    path: `/work/${name}`,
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
  };
}

function sessionIn(sessionId: string, machineId: string, projectId?: string) {
  return { ...session(sessionId, machineId), ...(projectId === undefined ? {} : { projectId }) };
}

describe("grouping sessions by project", () => {
  it("splits a machine's sessions by project instead of one flat list", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [
        sessionIn("s-api-1", "studio", "p-api"),
        sessionIn("s-web", "studio", "p-web"),
        sessionIn("s-api-2", "studio", "p-api"),
      ],
      [project("p-api", "studio", "api"), project("p-web", "studio", "web")],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["api", "web"]);
    expect(groups[0]!.projects[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-api-1", "s-api-2"]);
    expect(groups[0]!.projects[1]!.sessions.map((s) => s.sessionId)).toEqual(["s-web"]);
  });

  it("collects sessions with no project into a trailing group rather than hiding them", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [sessionIn("s-loose", "studio"), sessionIn("s-api", "studio", "p-api")],
      [project("p-api", "studio", "api")],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["api", "s-loose"]);
    expect(groups[0]!.projects.at(-1)!.projectId).toBeNull();
    expect(groups[0]!.projects.at(-1)!.sessions.map((s) => s.sessionId)).toEqual(["s-loose"]);
  });

  // Two machines can hold projects of the same name; a session must not be filed under the other's.
  it("never files a session under another machine's project of the same id", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true), machine("lab", true)],
      [sessionIn("s-lab", "lab", "p-shared")],
      [project("p-shared", "studio", "shared")],
    );

    const lab = groups.find((g) => g.machine.machineId === "lab")!;
    expect(lab.projects.map((p) => p.name)).toEqual(["s-lab"]);
  });

  it("shows no project headings for a machine with no sessions", () => {
    const groups = groupSessionsByMachine([machine("studio", true)], [], [project("p-api", "studio", "api")]);

    expect(groups[0]!.projects).toEqual([]);
  });
});

describe("recovering the project from the working directory", () => {
  // Mirrored sessions carry no projectId and are the majority on a working machine; filing them all
  // under "No project" reproduces the flat list this grouping exists to replace.
  it("groups a project-less session by the project containing its cwd", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [{ ...session("s-mirror", "studio"), cwd: "/work/api/src" }],
      [project("p-api", "studio", "api")],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["api"]);
  });

  it("matches regardless of separator or case, as the filesystem here does", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [{ ...session("s-win", "studio"), cwd: "C:\\Work\\API\\packages" }],
      [{ ...project("p-api", "studio", "api"), path: "c:/work/api" }],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["api"]);
  });

  it("does not treat a sibling sharing a prefix as inside the project", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [{ ...session("s-sibling", "studio"), cwd: "/work/api-scratch" }],
      [project("p-api", "studio", "api")],
    );

    // Its own directory group, not filed under "api".
    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["api-scratch"]);
    expect(groups[0]!.projects[0]!.projectId).toBeNull();
  });

  it("prefers the innermost project when one nests inside another", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [{ ...session("s-nested", "studio"), cwd: "/work/api/vendor/tool/src" }],
      [project("p-api", "studio", "api"), { ...project("p-tool", "studio", "tool"), path: "/work/api/vendor/tool" }],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["tool"]);
  });

  it("still prefers an explicit projectId over the path", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [{ ...session("s-explicit", "studio"), cwd: "/work/api/src", projectId: "p-web" }],
      [project("p-api", "studio", "api"), project("p-web", "studio", "web")],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["web"]);
  });
});

describe("grouping when nothing is registered", () => {
  // The state the app actually starts in: no projects added, every session mirrored. Before this,
  // all of them landed in one "No project" bucket, which is the flat list all over again.
  it("groups by directory when no projects are registered at all", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [
        { ...session("s-a", "studio"), cwd: "C:/Users/me/projects/cadre" },
        { ...session("s-b", "studio"), cwd: "C:/Users/me/projects/cadre" },
        { ...session("s-c", "studio"), cwd: "C:/Users/me/projects/other" },
      ],
      [],
    );

    expect(groups[0]!.projects.map((p) => p.name)).toEqual(["cadre", "other"]);
    expect(groups[0]!.projects[0]!.sessions).toHaveLength(2);
    expect(groups[0]!.projects[1]!.sessions).toHaveLength(1);
  });
});
