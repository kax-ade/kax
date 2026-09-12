import type { SessionEventMsg, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { folderName, normalizePath } from "./machine-overview.js";
import { applyMachineSessionView, lastActivityAt, type ChatListModel, type ProjectEntry } from "./session-list.js";
import type { MachineSessionView } from "../store/machineSessionView.js";
import { projectPinKey } from "../store/pins.js";
import { sessionPinKey } from "../store/sessionPins.js";

/**
 * **The sidebar's display tree**: one machine's sessions, under the projects or folders they belong
 * to, with the pinned ones hoisted above.
 *
 * # Why this is a separate module from `session-list.ts`
 *
 * `buildChatListModel` answers a *project-scoped* question — "the active project, and the machines
 * it runs on" — and a great deal of its size is org-tree resolution that has nothing to do with
 * layout. This module asks the transpose ("this machine, and the projects on it") and owns nothing
 * but the shape of the list. Keeping them apart is what lets the grouping rules below be tested
 * without constructing an org tree, and keeps `session-list.test.ts` measuring what it always did.
 *
 * It consumes {@link ChatListModel.buckets}, which is the same walk's own working set rather than a
 * second derivation of it. So there is exactly one place that decides which entry a session belongs
 * to, and this file cannot drift from it.
 *
 * # Project and folder are two readings of one tree, not two trees
 *
 * A daemon `ProjectInfo` is per-machine *and per-path*, so on the daemon's own terms a project is
 * indistinguishable from a folder. What makes them different is the records that say one project
 * spans several directories — `WorktreeInfo.projectId`, and `OrgCheckoutInfo` under an
 * `OrgProjectNode`. Both ship today; neither was being read for grouping.
 *
 * So `groupBy: "project"` folds a repo's worktrees under its name, and `groupBy: "folder"` gives
 * each directory its own heading. On a machine with no worktrees and no relay the two are the same
 * list, which is correct rather than a degenerate case: there is genuinely nothing to fold.
 */

export interface SidebarFolder {
  /** As the machine spells it — what a reader copies out of the card. */
  path: string;
  /** The last segment, which is what the folder headings show. */
  name: string;
}

export interface SidebarGroup {
  /** Stable across renders and unique within the tree. */
  key: string;
  /** Which reading produced this heading. Governs whether `folders` can hold more than one. */
  kind: "project" | "folder";
  name: string;
  /**
   * Every directory this heading stands for.
   *
   * Exactly one for a folder group. For a project group: its own checkout, its worktrees, and any
   * org checkouts — deduplicated by normalized path and **ordered with the project's own path
   * first**, because the card reads top-down and the primary checkout is the one a reader is
   * looking for.
   */
  folders: SidebarFolder[];
  /** The chat-list entry this heading acts on — what `Edit project`, `Share…` and `+` address. */
  entry?: ProjectEntry;
  /** Present even when `entry` is not: a folder group under an entry the model did not carry. */
  entryKey: string;
  /** Filtered by the horizon and ordered by the view's sort. */
  sessions: SessionSummary[];
  /**
   * How many sessions this heading holds **before** the horizon hid any.
   *
   * The card reports this rather than `sessions.length`, because "2 sessions" beside a list showing
   * none is the horizon's doing and the card is not the place to re-explain it — and a count that
   * shrank when the reader narrowed a window would read as sessions having been lost.
   */
  sessionCount: number;
  pinned: boolean;
}

export interface SidebarTree {
  /**
   * Pinned sessions across the whole machine, hoisted out of their groups.
   *
   * **Not removed from the groups below.** A pin is a shortcut, not a move: a reader who pinned the
   * session they are working in still expects to find it under its project, and taking it out of
   * the group would also make the group's count disagree with its rows.
   */
  pinnedSessions: SessionSummary[];
  groups: SidebarGroup[];
  /**
   * The daemon is still deriving titles for at least one of this machine's conversations.
   *
   * Reported here because `applyMachineSessionView` holds those rows back — so by the time the
   * groups exist the evidence is gone, and the list's empty state would explain their absence with
   * the *horizon's* sentence ("nothing in the last 7 days") beside a button offering to widen a
   * window that is not what hid them.
   */
  naming: boolean;
  /**
   * How many sessions this machine holds **before** the horizon, across every group.
   *
   * What tells "this machine is empty" apart from "the window is hiding everything": the first
   * wants no explanation, the second wants the offer to widen.
   */
  heldCount: number;
}

export interface SidebarTreeInput {
  model: ChatListModel;
  /** The selected machine. `undefined` yields an empty tree rather than every machine's rows. */
  machineId?: string;
  view: MachineSessionView;
  /** Keyed by daemon project id, as the store holds it. */
  worktrees: Map<string, WorktreeInfo[]>;
  transcripts: Map<string, SessionEventMsg[]>;
  liveEventAt?: Map<string, string>;
  now: number;
  /** The open session, kept regardless of the horizon. See `applyMachineSessionView`. */
  keepSessionId?: string;
  pinnedSessions?: Readonly<Record<string, true>>;
  pinnedProjects?: Readonly<Record<string, true>>;
}

function time(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function toFolder(path: string): SidebarFolder {
  return { path, name: folderName(path) };
}

/**
 * Every directory one entry stands for, primary checkout first.
 *
 * Three sources, and none of them is complete on its own:
 *
 * - `entry.checkouts` — the daemon projects this entry resolved to, one per machine;
 * - `worktrees` — what the daemon reported for those project ids, which is where a *sibling*
 *   worktree comes from. `projectIdForCwd` cannot find those by path: it matches prefixes and
 *   refuses `/work/cadre-sidebar` against `/work/cadre` on purpose, so without this record a
 *   worktree is a look-alike project rather than part of the one it was cut from;
 * - `orgProject.checkouts` — the relay's view, which names checkouts on machines that have not
 *   registered (or not yet reported) the directory.
 *
 * Scoped to `machineId` for the first two, because this is one machine's list and another box's
 * checkout of the same project is not a folder on *this* one. Org checkouts are filtered the same
 * way for the same reason.
 */
export function foldersForEntry(
  entry: ProjectEntry,
  machineId: string,
  worktrees: Map<string, WorktreeInfo[]>,
): SidebarFolder[] {
  const seen = new Set<string>();
  const folders: SidebarFolder[] = [];

  function add(path: string | undefined): void {
    if (!path) return;
    const key = normalizePath(path);
    if (!key || seen.has(key)) return;
    seen.add(key);
    folders.push(toFolder(path));
  }

  for (const held of entry.checkouts) {
    if (held.project.machineId !== machineId) continue;
    // The checkout's path when the relay named one, else the daemon's — `pathOption`'s own rule.
    add(held.checkout?.path ?? held.project.path);
  }
  for (const held of entry.checkouts) {
    if (held.project.machineId !== machineId) continue;
    for (const worktree of worktrees.get(held.project.projectId) ?? []) add(worktree.path);
  }
  for (const checkout of entry.orgProject?.checkouts ?? []) {
    if (checkout.machineId !== machineId) continue;
    add(checkout.path);
  }
  // An entry with no checkout on this machine at all still has the path the model gave it — an
  // inferred directory is exactly that case, and it is the only folder it will ever have.
  if (folders.length === 0) add(entry.path);
  return folders;
}

/** Sessions of this machine whose pin is set, most recently active first. */
function pinnedFor(input: SidebarTreeInput, sessions: SessionSummary[]): SessionSummary[] {
  const pins = input.pinnedSessions ?? {};
  return sessions
    .filter((session) => pins[sessionPinKey(session.machineId, session.sessionId)] === true)
    .sort((a, b) =>
      time(lastActivityAt(b, input.transcripts, input.liveEventAt))
      - time(lastActivityAt(a, input.transcripts, input.liveEventAt)));
}

/**
 * Order the headings: pinned first, then by the group's own most recent activity.
 *
 * Activity rather than name, because a sidebar is a place you return to rather than look things up
 * in alphabetically — the same reason the rows inside a group are ordered that way. The name breaks
 * ties so the list holds still across renders instead of reshuffling when two groups are idle.
 *
 * Measured on the **unfiltered** sessions, so narrowing the horizon reorders nothing: a group whose
 * every row the window hid keeps its position rather than sinking to the bottom and taking its
 * heading with it.
 */
function orderGroups(groups: SidebarGroup[], input: SidebarTreeInput, activityOf: Map<string, number>): SidebarGroup[] {
  return groups.sort((a, b) => {
    const pinRank = Number(b.pinned) - Number(a.pinned);
    if (pinRank !== 0) return pinRank;
    const byActivity = (activityOf.get(b.key) ?? 0) - (activityOf.get(a.key) ?? 0);
    if (byActivity !== 0) return byActivity;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.key.localeCompare(b.key);
  });
}

/**
 * Which project entry a session belongs to — **the derivation behind the active project.**
 *
 * Read straight out of {@link ChatListModel.buckets} rather than re-resolved from the cwd, which is
 * what makes it exact: the buckets are the model's own assignment, so this cannot disagree with the
 * heading the session is drawn under. Re-running `projectIdForCwd` here would be a second
 * implementation of org-checkout resolution and would differ from the first the moment either moved.
 *
 * `undefined` when nothing holds the session: it is on a machine the model is not carrying, or the
 * roster has not arrived yet. The caller treats that as "no active project", which is the same state
 * a plugin tab produces, so there is one empty case rather than two.
 */
export function entryKeyForSession(model: ChatListModel, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined;
  for (const bucket of model.buckets) {
    if (bucket.sessions.some((session) => session.sessionId === sessionId)) return bucket.entryKey;
  }
  return undefined;
}

export function buildSidebarTree(input: SidebarTreeInput): SidebarTree {
  const { model, machineId, view, worktrees, transcripts, liveEventAt, now, keepSessionId } = input;
  if (machineId === undefined) return { pinnedSessions: [], groups: [], naming: false, heldCount: 0 };

  const entries = new Map(model.entries.map((entry) => [entry.key, entry]));
  const buckets = model.buckets.filter((bucket) => bucket.machineId === machineId);
  const projectPins = input.pinnedProjects ?? {};
  const everySession = buckets.flatMap((bucket) => bucket.sessions);

  /** Newest activity per group key, taken before the horizon filters anything. See `orderGroups`. */
  const activityOf = new Map<string, number>();
  function witness(key: string, sessions: SessionSummary[]): void {
    let newest = activityOf.get(key) ?? 0;
    for (const session of sessions) {
      newest = Math.max(newest, time(lastActivityAt(session, transcripts, liveEventAt)));
    }
    activityOf.set(key, newest);
  }

  const groups = new Map<string, SidebarGroup>();

  if (view.groupBy === "project") {
    for (const bucket of buckets) {
      const entry = entries.get(bucket.entryKey);
      const key = `project:${bucket.entryKey}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          kind: "project",
          name: entry?.name ?? (folderName(bucket.sessions[0]?.cwd ?? "") || bucket.entryKey),
          folders: entry ? foldersForEntry(entry, machineId, worktrees) : [],
          entry,
          entryKey: bucket.entryKey,
          sessions: [],
          sessionCount: 0,
          pinned: projectPins[projectPinKey(bucket.entryKey)] === true,
        };
        groups.set(key, group);
      }
      group.sessions.push(...bucket.sessions);
      group.sessionCount += bucket.sessions.length;
      witness(key, bucket.sessions);
    }
    /*
      And every project checked out here that is holding no sessions.

      A project somebody deliberately registered is part of the machine's structure whether or not
      anything is running in it, and it is where the `+` that starts the first session lives. The old
      switcher listed those for the same reason (`buildChatListModel`: "registered projects are
      listed whether or not anything runs in them"), so dropping them here would lose a project the
      moment its last conversation aged past the horizon.

      Registered only. An inferred directory *is* its sessions — with none left there is nothing to
      have inferred it from, and listing one would be inventing a heading out of a stale entry.
    */
    for (const entry of model.entries) {
      if (entry.kind !== "registered") continue;
      const key = `project:${entry.key}`;
      if (groups.has(key)) continue;
      const folders = foldersForEntry(entry, machineId, worktrees);
      const here = entry.checkouts.some((held) => held.project.machineId === machineId)
        || entry.orgProject?.checkouts.some((checkout) => checkout.machineId === machineId) === true;
      if (!here) continue;
      groups.set(key, {
        key, kind: "project", name: entry.name, folders, entry, entryKey: entry.key,
        sessions: [], sessionCount: 0, pinned: projectPins[projectPinKey(entry.key)] === true,
      });
      activityOf.set(key, 0);
    }
  } else {
    for (const bucket of buckets) {
      const entry = entries.get(bucket.entryKey);
      for (const session of bucket.sessions) {
        /*
          The session's own directory, not the project's.

          Which is the whole of what "group by folder" means: a session running in a worktree is
          filed under that worktree even though the project it belongs to owns several. `cwd` is
          also the only directory a session actually states, so this reading needs no records beyond
          the sessions themselves — it is the one that still works when the worktree listing has not
          arrived.
        */
        const normalized = normalizePath(session.cwd);
        const key = `folder:${normalized || bucket.entryKey}`;
        let group = groups.get(key);
        if (!group) {
          group = {
            key,
            kind: "folder",
            name: folderName(session.cwd) || entry?.name || bucket.entryKey,
            folders: session.cwd ? [toFolder(session.cwd)] : [],
            entry,
            entryKey: bucket.entryKey,
            sessions: [],
            sessionCount: 0,
            // A folder inherits its project's pin: the pin is on the project, and a reader who
            // pinned one and then switched grouping should not find it unpinned.
            pinned: projectPins[projectPinKey(bucket.entryKey)] === true,
          };
          groups.set(key, group);
        }
        group.sessions.push(session);
        group.sessionCount += 1;
        witness(key, [session]);
      }
    }
  }

  for (const group of groups.values()) {
    group.sessions = applyMachineSessionView(
      group.sessions, view, transcripts, liveEventAt, now, keepSessionId, input.pinnedSessions ?? {},
    );
  }

  return {
    pinnedSessions: pinnedFor(input, everySession),
    groups: orderGroups([...groups.values()], input, activityOf),
    naming: everySession.some((session) => session.titlePending === true),
    heldCount: everySession.length,
  };
}
