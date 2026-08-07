import type { MachineInfo, ProjectInfo, SessionSummary } from "@cadre/protocol";

/**
 * Sessions belonging to one project on one machine. `projectId` is `null` for the trailing group of
 * sessions that name no project — a mirrored session picked up from a transcript, or one spawned in
 * a directory nobody has added — which are common enough that hiding them would lose work.
 */
export interface ProjectGroup {
  projectId: string | null;
  name: string;
  sessions: SessionSummary[];
}

export interface MachineGroup {
  machine: MachineInfo;
  /** Every session on the machine, flat, in input order. */
  sessions: SessionSummary[];
  /** The same sessions split by project; empty when the machine has none. */
  projects: ProjectGroup[];
}

const UNKNOWN_MACHINE = "Unknown machine";
const NO_PROJECT = "No project";

/**
 * Split a machine's sessions by project, in the order the projects were listed, project-less ones
 * last.
 *
 * Grouping by machine alone put everything under one heading — and with a single local daemon,
 * which is the normal case now, that means *every* session in one flat list. The project is the
 * axis a person actually navigates by.
 */
function byProject(sessions: SessionSummary[], projects: ProjectInfo[]): ProjectGroup[] {
  if (sessions.length === 0) return [];

  const named = new Map<string, ProjectGroup>();
  for (const project of projects) {
    named.set(project.projectId, { projectId: project.projectId, name: project.name, sessions: [] });
  }

  const groups: ProjectGroup[] = [];
  let orphans: ProjectGroup | undefined;

  for (const session of sessions) {
    const existing = session.projectId === undefined ? undefined : named.get(session.projectId);
    if (existing) {
      // Pushed on first use so the order follows the sessions, and a project with nothing running
      // does not take up a heading here — the sidebar is where the full project list lives.
      if (existing.sessions.length === 0) groups.push(existing);
      existing.sessions.push(session);
      continue;
    }
    // A projectId naming a project we have not been told about is treated as no project rather than
    // invented: a bare id is not something worth showing a person.
    orphans ??= { projectId: null, name: NO_PROJECT, sessions: [] };
    orphans.sessions.push(session);
  }

  if (orphans) groups.push(orphans);
  return groups;
}

export function groupSessionsByMachine(
  machines: MachineInfo[],
  sessions: SessionSummary[],
  projects: ProjectInfo[] = [],
): MachineGroup[] {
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

  // Only the machine's own projects: two machines can hold projects with the same name, and a
  // session must never be filed under another machine's copy.
  const forMachine = (machineId: string) => projects.filter((project) => project.machineId === machineId);

  const withProjects: MachineGroup[] = orderedGroups.map((group) => ({
    ...group,
    projects: byProject(group.sessions, forMachine(group.machine.machineId)),
  }));

  for (const [machineId, machineSessions] of unknownSessions) {
    withProjects.push({
      machine: { machineId, name: UNKNOWN_MACHINE, online: false, capabilities: [], lastSeenAt: "" },
      sessions: machineSessions,
      projects: byProject(machineSessions, forMachine(machineId)),
    });
  }

  return withProjects;
}
