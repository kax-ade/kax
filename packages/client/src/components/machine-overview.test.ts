import { describe, expect, it } from "vitest";
import type { MachineInfo, SessionSummary } from "@cadre/protocol";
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
    class: "app-managed",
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
