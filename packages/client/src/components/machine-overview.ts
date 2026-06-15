import type { MachineInfo, SessionSummary } from "@cadre/protocol";

export interface MachineGroup {
  machine: MachineInfo;
  sessions: SessionSummary[];
}

export function groupSessionsByMachine(machines: MachineInfo[], sessions: SessionSummary[]): MachineGroup[] {
  const knownSessions = new Map(machines.map((machine) => [machine.machineId, [] as SessionSummary[]]));
  const unknownSessions = new Map<string, SessionSummary[]>();

  for (const session of sessions) {
    const group = knownSessions.get(session.machineId);
    if (group) {
      group.push(session);
      continue;
    }

    const unknownGroup = unknownSessions.get(session.machineId) ?? [];
    unknownGroup.push(session);
    unknownSessions.set(session.machineId, unknownGroup);
  }

  const groups = machines.map((machine) => ({ machine, sessions: knownSessions.get(machine.machineId) ?? [] }));
  const orderedGroups = [...groups.filter((group) => group.machine.online), ...groups.filter((group) => !group.machine.online)];

  for (const [machineId, machineSessions] of unknownSessions) {
    orderedGroups.push({
      machine: { machineId, name: "Unknown machine", online: false, capabilities: [], lastSeenAt: "" },
      sessions: machineSessions,
    });
  }

  return orderedGroups;
}
