import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { localProjectOf } from "../folderClaims.js";
import { normalizePath, sessionFolder } from "../machine-overview.js";
import { isHere as isHereRule } from "./projectSource.js";
import type { DiscoveredFolder, ProjectEntry } from "../session-list.js";

/**
 * What the local workspace's "Add folder…" offers for one project (#914): every folder on the
 * machine that is **not already in it**.
 *
 * Two kinds, in one list, because to the reader they are one kind -- "a folder I work in":
 *
 * - the detected folders sessions have run in that nothing has registered (`discovered`), which is
 *   what the detected-folders dialog has always listed;
 * - the folders of every *other* local project, because moving a folder between projects is the
 *   whole of what the gesture adds. One folder, one project: adding one of these moves it.
 *
 * Counts for a registered folder are read off the sessions directly, because a folder filed under a
 * project has no entry -- and so no count -- of its own.
 */
export function addableFolders(input: {
  entry: ProjectEntry;
  machineId: string;
  projects: Iterable<ProjectInfo>;
  discovered: readonly DiscoveredFolder[];
  sessions: Iterable<SessionSummary>;
}): DiscoveredFolder[] {
  const { entry, machineId } = input;
  // This list is only ever the local workspace's, so the rule is the local one — the two spellings
  // of this machine (`projectSource.ts`), not a sixth copy of it.
  const here = (id: string) => isHereRule("local", machineId, id);
  const projects = [...input.projects].filter((project) => here(project.machineId));
  const sessions = [...input.sessions].filter((session) => here(session.machineId));
  const own = new Set(entry.checkouts.map((held) => held.project.projectId));
  const ownPath = entry.path === undefined ? undefined : normalizePath(entry.path);

  const out: DiscoveredFolder[] = [];
  const seen = new Set<string>();
  for (const project of projects) {
    const root = localProjectOf(project, projects);
    if (own.has(project.projectId) || own.has(root.projectId)) continue;
    const path = normalizePath(project.path);
    if (path === ownPath || seen.has(path)) continue;
    seen.add(path);
    let sessionCount = 0;
    let lastActiveAt = "";
    for (const session of sessions) {
      const folder = normalizePath(sessionFolder(session));
      if (folder !== path && !folder.startsWith(`${path}/`)) continue;
      sessionCount += 1;
      const at = session.modifiedAt ?? session.startedAt;
      if (at > lastActiveAt) lastActiveAt = at;
    }
    out.push({ machineId, path: project.path, name: project.name, sessionCount, lastActiveAt });
  }
  for (const folder of input.discovered) {
    if (!here(folder.machineId)) continue;
    const path = normalizePath(folder.path);
    if (path === ownPath || seen.has(path)) continue;
    seen.add(path);
    out.push(folder);
  }
  return out;
}
