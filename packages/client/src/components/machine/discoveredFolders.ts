import type { OrgTree, ProjectInfo, SessionSummary } from "@cadre/protocol";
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
 * Every org checkout on this machine, as something `groupSessionsByMachine` will file sessions under.
 *
 * A checkout can name a path with no daemon project behind it -- registered on the relay by someone
 * else, never registered on this machine -- and the grouping knows nothing about the org tree, so
 * those folders would come back as "discovered" despite a workspace already holding them.
 *
 * Filtering them out afterwards with `claimFor` was the first attempt and it was subtly wrong: it
 * compares the candidate path alone, so an org checkout at `/repo` suppressed `/repo` and still
 * offered `/repo/packages/client`, where the identical *daemon* project would have claimed both.
 * Feeding them in as projects instead means the longest-boundary-prefix rule applies to org and
 * daemon claims identically, which is the point -- there is one rule and it lives in
 * `machine-overview`, not two spellings of it.
 *
 * The `as` is what it looks like: `byProject` reads `projectId`, `machineId`, `path` and `name` and
 * nothing else, and there is no honest `vcs` or `health` to invent for a checkout the machine has
 * never seen. The ids are prefixed so they cannot collide with a real daemon project id; nothing
 * outside this function ever sees them, because a session filed under one is a session this function
 * drops.
 */
function orgCheckoutsAsProjects(machineId: string, org: OrgTree | undefined): ProjectInfo[] {
  if (org === undefined) return [];
  const out: ProjectInfo[] = [];
  for (const workspace of org.workspaces) {
    for (const project of workspace.projects) {
      for (const checkout of project.checkouts) {
        if (checkout.machineId !== machineId) continue;
        out.push({
          projectId: `org-checkout:${checkout.checkoutId}`,
          machineId,
          name: project.name,
          path: checkout.path,
        } as unknown as ProjectInfo);
      }
    }
  }
  return out;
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
 *
 * The org search spans every workspace in the tree, not the active one, for the reason `claimFor`
 * gives: scoping it would offer a folder another workspace holds as free.
 */
export function discoveredFolders(
  machineId: string,
  input: { sessions: Iterable<SessionSummary>; projects: Iterable<ProjectInfo>; org: OrgTree | undefined },
): DiscoveredFolder[] {
  const sessions = [...input.sessions].filter((session) => session.machineId === machineId);
  if (sessions.length === 0) return [];
  const claimants = [...input.projects, ...orgCheckoutsAsProjects(machineId, input.org)];

  const [group] = groupSessionsByMachine(
    [{ machineId, name: machineId, online: false, capabilities: [], lastSeenAt: "" }],
    sessions,
    claimants,
  );
  if (group === undefined) return [];

  const found: DiscoveredFolder[] = [];
  const seen = new Set<string>();
  for (const project of group.projects) {
    // A group with a project id is claimed by construction -- by a daemon project or, via the
    // synthetic entries above, by an org checkout. The no-directory bucket is not a folder anyone
    // can add.
    if (project.projectId !== null) continue;
    if (project.key === NO_DIRECTORY_KEY) continue;
    const path = project.sessions[0]?.cwd;
    if (path === undefined || path === "") continue;

    const key = normalizePath(path);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ path, sessionCount: project.sessions.length });
  }
  return found;
}
