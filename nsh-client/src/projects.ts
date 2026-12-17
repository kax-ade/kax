import type { ProjectInfo, SessionSummary, RemoteMachineInfo } from "./types";
import type { OrgWorkspaceNode } from "../../packages/protocol/src/relay";

export type SharedWorkspace = Omit<OrgWorkspaceNode, "createdAt"> & {
  createdAt?: string;
  pinnedPrivate?: boolean;
  trustUnknown?: boolean;
};
export const writable = (workspace: SharedWorkspace) => ["owner","admin","member"].includes(workspace.role);

/** Keep the workspace project even when no machines have checked it out yet. */
export function sharedFolders(workspace: SharedWorkspace): ProjectInfo[] {
  return workspace.projects.flatMap(p => {
    const identity = {workspaceId:workspace.workspaceId, sharedId:p.projectId, name:p.name};
    const root: ProjectInfo = {...identity, sharedRoot:true};
    return [root, ...p.checkouts.map(c => ({...identity, machineId:c.machineId, path:c.path,
      checkoutId:c.checkoutId, projectId:c.daemonProjectId ?? undefined}))];
  });
}

// Older rosters have no workspace field. An explicit assignment limits the
// machine to that workspace, even if a stale grant still permits writes.
export function projectMachines(machines: readonly RemoteMachineInfo[], workspaceId?:string) {
  return machines.filter(m=>m.online && (!workspaceId || !m.workspaceId || m.workspaceId===workspaceId));
}

export function pathKey(path: string) {
  const normalized = path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/[?.]\//, "").replace(/\/+$/, "");
  return /^[a-z]:|^\/\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Legacy checkouts may lack a daemon id. Only a unique registration on
 * this same machine can supply it, including for destructive actions. */
export function checkoutRegistration(rows: readonly ProjectInfo[],machine:string,path:string,id?:string|null) {
  if (!machine) return;
  if (id) return rows.find(p=>p.machineId===machine && p.projectId===id);
  if (!path.trim()) return;
  const key=pathKey(path);
  const matching=rows.filter(p=>p.machineId===machine && p.projectId && p.path && pathKey(p.path)===key);
  return matching.length===1?matching[0]:undefined;
}

/** A session never registers a folder. Match the daemon's registry on its own machine. */
export function registeredProject(session: Pick<SessionSummary, "machineId" | "cwd" | "projectId">, projects: readonly ProjectInfo[]) {
  const folder = registeredFolder(session,projects);
  return folder && projectRoot(folder,projects);
}

export function registeredFolder(session: Pick<SessionSummary, "machineId" | "cwd" | "projectId">, projects: readonly ProjectInfo[],workspaceId?:string) {
  const local = projects.filter(p => !p.machineId || p.machineId === session.machineId);
  const byId = session.projectId && local.find(p => (p.projectId || p.id) === session.projectId);
  // Shared checkouts can move after a chat starts. Match Tauri's orgPartitions:
  // reject a foreign claim before considering paths, but allow a more specific
  // checkout to supersede a stale ID within this workspace.
  if (byId && !byId.sharedId) return byId;
  if (byId && workspaceId && byId.workspaceId!==workspaceId) return;
  const cwd = pathKey(session.cwd || "");
  let match: ProjectInfo | undefined;
  let longest = 0;
  for (const project of local) {
    const root = pathKey(project.path || project.repoRoot || "");
    if (root.length > longest && (cwd === root || cwd.startsWith(root + "/"))) {
      match = project;
      longest = root.length;
    }
  }
  if (match && workspaceId && match.workspaceId!==workspaceId) return;
  return match || byId || undefined;
}

export function projectRoot(folder: ProjectInfo, projects: readonly ProjectInfo[]) {
  if (folder.sharedId) return projects.find(p => p.sharedRoot && p.sharedId === folder.sharedId && p.workspaceId === folder.workspaceId) ?? folder;
  if (!folder.parentProjectId) return folder;
  return projects.find(p => p.machineId === folder.machineId && p.projectId === folder.parentProjectId) ?? folder;
}

export function projectKey(p: ProjectInfo) {
  if (p.sharedId) return JSON.stringify(["shared",p.workspaceId,p.sharedId]);
  return JSON.stringify([p.machineId, p.projectId || p.id || p.path || p.repoRoot]);
}

export function projectEntries(folders: readonly ProjectInfo[]) {
  const roots = folders.filter(p => projectRoot(p, folders) === p);
  return roots.map(root => ({
    root, key: projectKey(root),
    folders: folders.filter(p => !p.sharedRoot && projectRoot(p, folders) === root).sort((a,b) => Number(b === root) - Number(a === root)),
  }));
}

export type ProjectEntry = ReturnType<typeof projectEntries>[number];
