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
    expect(groups[2]!.machine).toMatchObject({ machineId: "missing-a", name: "missing-a" });
    expect(groups[2]!.sessions.map((item) => item.sessionId)).toEqual(["s-unknown-1", "s-unknown-2"]);
    expect(groups[3]!.sessions.map((item) => item.sessionId)).toEqual(["s-unknown-3"]);
  });

  /**
   * The id is the name when there is no name.
   *
   * This used to read "Unknown machine" - a label invented here and carried to every surface that
   * renders a group, which told the reader nothing at all about a machine whose identity was sitting
   * in the very destructuring that built the row. An id is a worse label than a name and an enormously
   * better one than a shrug: it is what the permissions dialog is keyed on, what `ProjectActions`
   * already falls back to, and what lets somebody say *which* box a session is running on when they
   * have no access to it.
   */
  it("names a machine only a session mentions by its id, never a placeholder", () => {
    const groups = groupSessionsByMachine([machine("studio", true)], [session("s-ghost", "DESKTOP-2ULEA0L")]);

    const ghost = groups.find((group) => group.machine.machineId === "DESKTOP-2ULEA0L");
    expect(ghost?.machine.name).toBe("DESKTOP-2ULEA0L");
    expect(groups.map((group) => group.machine.name)).not.toContain("Unknown machine");
  });

  /**
   * ...and it does not claim the machine is down.
   *
   * `MachineInfo.online` is a required boolean, so a synthesized row has to carry one - but "nobody
   * told us" is not "the relay says offline", and a reader has no way to tell those apart from the
   * field alone. `known` is the fact the field cannot express, so every consumer reads one answer
   * rather than each re-deriving it from a roster it may not have.
   */
  it("says the roster never supplied a machine rather than reporting it offline", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true), machine("lab", false)],
      [session("s-ghost", "missing-a")],
    );

    expect(groups.map((group) => [group.machine.machineId, group.known])).toEqual([
      ["studio", true], ["lab", true], ["missing-a", false],
    ]);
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
  it("retains declared projects before the machine project roster arrives", () => {
    const groups = groupSessionsByMachine(
      [machine("studio", true)],
      [sessionIn("s-first", "studio", "p-api"), sessionIn("s-second", "studio", "p-api")],
      [],
    );
    expect(groups[0]!.projects).toHaveLength(1);
    expect(groups[0]!.projects[0]!.projectId).toBe("p-api");
    expect(groups[0]!.projects[0]!.sessions).toHaveLength(2);
  });

  it("uses the current local registration after a chat's original folder was removed", () => {
    const sessions = [{ ...sessionIn("s-first", "studio", "p-retired"), cwd: "/work/api/src" }];
    const groups = groupSessionsByMachine(
      [machine("studio", true)], sessions,
      [{ ...project("p-current", "studio", "api"), path: "/work/api" }], new Map(), true,
    );
    expect(groups[0]!.projects.map(({ projectId }) => projectId)).toEqual(["p-current"]);
    const removed = groupSessionsByMachine([machine("studio", true)], sessions, [], new Map(), true);
    expect(removed[0]!.projects.map(({ projectId }) => projectId)).toEqual([null]);
  });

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

describe("the seed id, after a machine has learned its real one", () => {
  /**
   * A session an older client spawned on this very machine, filed under the row rather than beside
   * it.
   *
   * The daemon stamps its *own* work with the id it states on `daemon.info.result`, but a spawned
   * session carries whatever the client asked with (`ops.rs` copies `command.machine_id` verbatim),
   * and every client built before the row learned its real id asked with `"local"`. Without the
   * fold, adopting a cuid files that history under a synthesized off-roster machine called `local` -
   * the same defect the adoption removes, pointed the other way.
   */
  it("folds sessions an older client stamped `local` into the one machine on the roster", () => {
    const groups = groupSessionsByMachine(
      [machine("m-cuid", true)],
      [session("s-mirrored", "m-cuid"), session("s-legacy", "local")],
    );

    expect(groups).toHaveLength(1);
    expect(groups[0]!.known).toBe(true);
    expect(groups[0]!.sessions.map((s) => s.sessionId)).toEqual(["s-mirrored", "s-legacy"]);
  });

  /**
   * And only for the shape that can mean it. Two machines cannot both be "the local one", so a
   * `local`-stamped session among several rows stays where guessing cannot mis-attribute it.
   */
  it("leaves the seed alone when the roster holds more than one machine", () => {
    const groups = groupSessionsByMachine(
      [machine("m-cuid", true), machine("studio", true)],
      [session("s-legacy", "local")],
    );

    expect(groups.map((g) => g.machine.machineId)).toEqual(["m-cuid", "studio", "local"]);
    expect(groups.find((g) => g.machine.machineId === "local")!.known).toBe(false);
  });
});

/**
 * The sidebar groups every session against every project root, and on a machine with a thousand
 * sessions it did that by re-normalizing every root for every session: ten seconds of main thread
 * after a reconnect, during which nothing else in the window - opening a conversation included -
 * could run. The roots are now normalized once per grouping, which this pins by counting how often
 * a project's path is read.
 */
describe("grouping cost", () => {
  it("reads each project path a bounded number of times, however many sessions there are", () => {
    let reads = 0;
    const project = (id: string, path: string): ProjectInfo => {
      const info = { projectId: id, name: id, machineId: "m", vcs: "none" } as unknown as ProjectInfo;
      Object.defineProperty(info, "path", { enumerable: true, get: () => { reads += 1; return path } });
      return info;
    };
    const projects = Array.from({ length: 20 }, (_, i) => project(`p${i}`, `/work/p${i}`));
    const sessions = Array.from({ length: 1_000 }, (_, i) => ({ ...session(`s${i}`, "m"), cwd: `/work/p${i % 20}/src` }));
    const groups = groupSessionsByMachine([machine("m", true)], sessions, projects, new Map(), true);
    // Every session still lands in its project.
    expect(groups[0]!.projects.map((g) => g.sessions.length).reduce((a, b) => a + b, 0)).toBe(1_000);
    expect(groups[0]!.projects.every((g) => g.projectId !== null)).toBe(true);
    // Once per root for the whole grouping. Before the fix it was at least sessions x projects.
    expect(reads).toBe(projects.length);
  });
});
