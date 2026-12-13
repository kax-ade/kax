import type { ProjectInfo, SessionSummary } from "./types";

export function pathKey(path: string) {
  const normalized = path.replace(/\\/g, "/").replace(/^\/\/\?\/UNC\//i, "//")
    .replace(/^\/\/[?.]\//, "").replace(/\/+$/, "");
  return /^[a-z]:|^\/\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** A session never registers a folder. Match the daemon's registry on its own machine. */
export function registeredProject(session: Pick<SessionSummary, "machineId" | "cwd" | "projectId">, projects: readonly ProjectInfo[]) {
  const local = projects.filter(p => !p.machineId || p.machineId === session.machineId);
  const byId = session.projectId && local.find(p => (p.projectId || p.id) === session.projectId);
  if (byId) return projectRoot(byId, local);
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
  return match && projectRoot(match, local);
}

export function projectRoot(folder: ProjectInfo, projects: readonly ProjectInfo[]) {
  if (!folder.parentProjectId) return folder;
  return projects.find(p => p.machineId === folder.machineId && p.projectId === folder.parentProjectId) ?? folder;
}

export function projectKey(p: ProjectInfo) {
  return JSON.stringify([p.machineId, p.projectId || p.id || p.path || p.repoRoot]);
}

export function projectEntries(folders: readonly ProjectInfo[]) {
  const roots = folders.filter(p => projectRoot(p, folders) === p);
  return roots.map(root => ({
    root, key: projectKey(root),
    folders: [root, ...folders.filter(p => p !== root && projectRoot(p, folders) === root)],
  }));
}

export type ProjectEntry = ReturnType<typeof projectEntries>[number];
