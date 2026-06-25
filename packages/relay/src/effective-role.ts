import type { MachineShareInfo } from "@cadre/protocol";
import type { RelayStore, WorkspaceRole } from "./store.js";
import type { ShareRow } from "./store.js";

export interface RoleScope {
  workspaceId?: string;
  projectId?: string;
  machineId?: string;
  sessionId?: string;
}

/** Most-specific-wins. Returns null when no layer grants. */
export async function effectiveRole(store: RelayStore, userId: string, scope: RoleScope): Promise<WorkspaceRole | null> {
  // 1. session grant - not in U2 (session-layer grants live on the daemon).
  //    For relay-side reads, we only consult layers 2-4.
  if (scope.machineId) {
    const share = await store.findShare(scope.machineId, userId);
    if (share) return shareToWorkspaceRole(share.role);
    const machine = await store.findMachine(scope.machineId);
    if (machine?.ownerUserId === userId) return "owner";
    if (machine?.workspaceId && !scope.workspaceId) scope = { ...scope, workspaceId: machine.workspaceId };
  }
  if (scope.projectId) {
    const member = await store.findProjectMember(scope.projectId, userId);
    if (member) return member.role;
    if (!scope.workspaceId) {
      const project = await store.findWorkspaceProject(scope.projectId);
      if (project) scope = { ...scope, workspaceId: project.workspaceId };
    }
  }
  if (scope.workspaceId) {
    const member = await store.findWorkspaceMember(scope.workspaceId, userId);
    if (member) return member.role;
  }
  return null;
}

function shareToWorkspaceRole(role: ShareRow["role"]): WorkspaceRole {
  return role === "collaborator" ? "member" : "viewer";
}

/** Map the 4-tier resolver result to the daemon's 3-tier role for `forwarder.setDefaultRole`. */
export function toDaemonShareRole(role: WorkspaceRole): "collaborator" | "observer" {
  switch (role) {
    case "viewer": return "observer";
    default: return "collaborator";
  }
}

export function canManage(role: WorkspaceRole | null): boolean {
  return role === "owner" || role === "admin";
}
export function canWrite(role: WorkspaceRole | null): boolean {
  return role === "owner" || role === "admin" || role === "member";
}
export function canRead(role: WorkspaceRole | null): boolean {
  return role !== null;
}

/** Derived view of "who can talk to this machine, at what role" - for the daemon's setDefaultRole. */
export async function computeMachineShares(store: RelayStore, machineId: string): Promise<MachineShareInfo[]> {
  const machine = await store.findMachine(machineId);
  if (!machine) return [];
  const owner = await store.findUserById(machine.ownerUserId);
  const out = new Map<string, MachineShareInfo>(); // userId -> info (last-write-wins by precedence)
  if (machine.workspaceId) {
    const members = await store.listWorkspaceMembers(machine.workspaceId);
    for (const m of members) {
      if (m.userId === machine.ownerUserId) continue;
      const user = await store.findUserById(m.userId);
      if (!user?.publicKey) continue;
      out.set(m.userId, {
        machineId, userId: m.userId,
        role: toDaemonShareRole(m.role),
        publicKey: user.publicKey, displayName: user.displayName,
      });
    }
  }
  const explicit = await store.listShares(machineId);
  for (const s of explicit) {
    const user = await store.findUserById(s.userId);
    if (!user?.publicKey) continue;
    out.set(s.userId, { machineId, userId: s.userId, role: s.role, publicKey: user.publicKey, displayName: user.displayName });
  }
  return [...out.values()];
}
