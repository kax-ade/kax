import type { ProjectInfo, SessionSummary } from "./types";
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

export function pathKey(path: string) {
  const normalized = path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/[?.]\//, "").replace(/\/+$/, "");
  return /^[a-z]:|^\/\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** A session never registers a folder. Match the daemon's registry on its own machine. */
export function registeredProject(session: Pick<SessionSummary, "machineId" | "cwd" | "projectId">, projects: readonly ProjectInfo[]) {
  const folder = registeredFolder(session,projects);
  return folder && projectRoot(folder,projects);
}

export function registeredFolder(session: Pick<SessionSummary, "machineId" | "cwd" | "projectId">, projects: readonly ProjectInfo[]) {
  const local = projects.filter(p => !p.machineId || p.machineId === session.machineId);
  const byId = session.projectId && local.find(p => (p.projectId || p.id) === session.projectId);
  if (byId) return byId;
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
  return match;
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
