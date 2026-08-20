import type { OrgTree, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { claimFor } from "../folderClaims.js";
import { NO_DIRECTORY_KEY, groupSessionsByMachine, normalizePath } from "../machine-overview.js";

/**
 * Folders on one machine that something is running in and nobody has registered.
 *
 * These are the quick-add candidates in machine settings (design 2026-08-21 §3.4): a mirrored
 * `claude` run in a directory the user never told CADRE about is the single most common way a folder
 * becomes interesting, and offering it as one click beats making the user browse to a path they can
 * already see in the chat list.
 *
 * **This duplicates work track A is doing in `session-list.ts`.** `buildChatListModel` computes the
 * same set on its way to the `inferred` project entries and §3.3 says it will expose it as a
 * selector. When that lands, this module should be deleted and its callers pointed at it -- the
 * derivation here exists only so that the two tracks did not have to serialise on one file, and it is
 * built out of the same `machine-overview` primitives so the two answers cannot drift on the
 * interesting part (which folders count as unregistered).
 */
export interface DiscoveredFolder {
  /**
   * The path as the *machine* spells it, taken from a session's `cwd` rather than reconstructed
   * from the normalized group key. `normalizePath` lowercases and rewrites separators, which is
   * right for comparison and wrong for anything that gets sent back to the daemon or shown to a
   * person: `c:/users/admin/repo` is not what they typed.
   */
  path: string;
  /** How many sessions are running there, so the row says why it is being offered. */
  sessionCount: number;
}

/**
 * The unregistered folders on `machineId`, in the order their sessions appear.
 *
 * Grouping is delegated to `groupSessionsByMachine` rather than reimplemented, which buys the two
 * rules that are easy to get wrong: a session inside a *subtree* of a registered project belongs to
 * that project (longest-prefix match, on a path boundary), and sessions with no usable `cwd` fall
 * into one bucket that is not a folder at all.
 *
 * A one-element machine roster is passed deliberately. The full roster is not needed -- the caller
 * only ever asks about one machine -- and synthesising the row means this also answers for a machine
 * that no roster lists, which is exactly the case where nothing is registered.
 */
export function discoveredFolders(
  machineId: string,
  input: { sessions: Iterable<SessionSummary>; projects: Iterable<ProjectInfo>; org: OrgTree | undefined },
): DiscoveredFolder[] {
  const sessions = [...input.sessions].filter((session) => session.machineId === machineId);
  if (sessions.length === 0) return [];
  const projects = [...input.projects];

  const [group] = groupSessionsByMachine(
    [{ machineId, name: machineId, online: false, capabilities: [], lastSeenAt: "" }],
    sessions,
    projects,
  );
  if (group === undefined) return [];

  const found: DiscoveredFolder[] = [];
  const seen = new Set<string>();
  for (const project of group.projects) {
    // A group with a project id is registered by construction; the no-directory bucket is not a
    // folder anyone can add.
    if (project.projectId !== null) continue;
    if (project.key === NO_DIRECTORY_KEY) continue;
    const path = project.sessions[0]?.cwd;
    if (path === undefined || path === "") continue;

    /*
     * Registered *anywhere the viewer can see*, not merely registered as a daemon project. An org
     * checkout can name a path whose `daemonProjectId` is still null -- registered on the relay by
     * someone else, never registered on this machine -- and `groupSessionsByMachine` knows nothing
     * about the org tree, so it would still file those sessions under an unregistered directory.
     * Offering an Add for a folder the workspace already holds would put the user through the
     * move-confirm for a folder that is already exactly where they want it.
     */
    if (claimFor(machineId, path, { projects, org: input.org }).kind !== "free") continue;

    const key = normalizePath(path);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ path, sessionCount: project.sessions.length });
  }
  return found;
}
