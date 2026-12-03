import type { SessionEventMsg, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { folderName, normalizePath, sessionFolder } from "./machine-overview.js";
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
   * How many of this machine's conversations are **archived**, and therefore in none of the groups.
   *
   * Archiving takes a session out of the list rather than sinking it to the bottom, which is the
   * whole of what the gesture is for -- a list a reader can finish. That makes this count the only
   * thing on screen saying the archive is not empty, and the only way somebody learns where the
   * conversation they just filed went.
   */
  archivedCount: number;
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
  /** Include idle workspace projects; "local" limits them to the local daemon's binding. */
  workspaceProjects?: "all" | "local";
  boundLocalMachineId?: string;
}

function time(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function toFolder(path: string): SidebarFolder {
  return { path, name: folderName(path) };
}

/**
 * Every folder one entry stands for on one machine, its own checkout first.
 *
 * Two sources, and neither is complete on its own:
 *
 * - `entry.checkouts` — the daemon projects this entry resolved to: one per machine for a shared
 *   project, and in the local workspace every folder filed under the project (#914);
 * - `orgProject.checkouts` — the relay's view, which names checkouts on machines that have not
 *   registered (or not yet reported) the directory.
 *
 * **A worktree is not a folder** (#914). It used to be listed here, which gave every linked worktree
 * a heading of its own when grouping by folder and a row of its own in the project card: one
 * repository shown as several folders, which is the split the owner reported. A worktree's sessions
 * are filed under the checkout it was cut from instead (see {@link buildSidebarTree}'s `folderFor`),
 * and starting a chat in one is the composer's "run in" choice, not a folder.
 *
 * Scoped to `machineId`, because this is one machine's list and another box's checkout of the same
 * project is not a folder on *this* one.
 */
export function foldersForEntry(entry: ProjectEntry, machineId: string): SidebarFolder[] {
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
  for (const checkout of entry.orgProject?.checkouts ?? []) {
    if (checkout.machineId !== machineId) continue;
    add(checkout.path);
  }
  // An entry with no checkout on this machine at all still has the path the model gave it — an
  // inferred directory is exactly that case, and it is the only folder it will ever have.
  if (folders.length === 0 && !entry.orgProject) add(entry.path);
  return folders;
}

const baseCollator = new Intl.Collator(undefined, { sensitivity: "base" });
const keyCollator = new Intl.Collator();

/** Sessions of this machine whose pin is set, most recently active first. */
function pinnedFor(input: SidebarTreeInput, sessions: SessionSummary[]): SessionSummary[] {
  const pins = input.pinnedSessions ?? {};
  const pinned = sessions.filter((session) => pins[sessionPinKey(session.machineId, session.sessionId)] === true);
  if (pinned.length <= 1) return pinned;
  const atMs = new Map<string, number>();
  for (const s of pinned) atMs.set(s.sessionId, time(lastActivityAt(s, input.transcripts, input.liveEventAt)));
  return pinned.sort((a, b) => (atMs.get(b.sessionId) ?? 0) - (atMs.get(a.sessionId) ?? 0));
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
    return baseCollator.compare(a.name, b.name) || keyCollator.compare(a.key, b.key);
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
export function entryKeyForSession(
  model: ChatListModel,
  sessionId: string | undefined,
  /**
   * The machine that session is on — **half of its identity**, and not optional in practice.
   *
   * A session id is minted per daemon, so two machines can carry the same one; `sessionPins` keys on
   * the pair for exactly this reason. Scanning on the id alone would derive the project of whichever
   * machine's bucket happened to be built first, and re-root the explorer at the wrong checkout.
   *
   * Deliberately the *session's* machine rather than the sidebar's: a session tab can be open on a
   * machine the sidebar is not currently scoped to, and the project the editor is in is a fact about
   * the tab, not about the list beside it.
   */
  machineId: string | undefined,
): string | undefined {
  if (sessionId === undefined || machineId === undefined) return undefined;
  for (const bucket of model.buckets) {
    if (bucket.machineId !== machineId) continue;
    if (bucket.sessions.some((session) => session.sessionId === sessionId)) return bucket.entryKey;
  }
  return undefined;
}

export function buildSidebarTree(input: SidebarTreeInput): SidebarTree {
  const { model, machineId, view, worktrees, transcripts, liveEventAt, now, keepSessionId } = input;
  if (machineId === undefined && input.workspaceProjects === undefined) {
    return { pinnedSessions: [], groups: [], naming: false, heldCount: 0, archivedCount: 0 };
  }

  const entries = new Map(model.entries.map((entry) => [entry.key, entry]));
  const visible = (entry?: ProjectEntry) =>
    input.workspaceProjects !== "local"
    || !entry?.orgProject
    || input.boundLocalMachineId === undefined
    || foldersForEntry(entry, input.boundLocalMachineId).length > 0;
  const machineBuckets = model.buckets.filter((bucket) => bucket.machineId === machineId);
  /*
    **Archived conversations leave the list**, rather than sorting to the bottom of it.

    `done` used to be a sink: the row stayed, greyed and struck through, at whatever place its own
    recency gave it among its peers. That is a fair treatment of "finished" while a list is short,
    and it is why the sort in `applyMachineSessionView` still knows about it -- but it never made
    the list *finishable*, which is the whole of what a reader filing a conversation is asking for.

    Filtered here, ahead of every bucket, so nothing downstream has to remember: the groups, the
    counts, the pinned band and the horizon's own empty state all see a machine without them.
  */
  const liveBuckets = machineBuckets
    .map((bucket) => ({ ...bucket, sessions: bucket.sessions.filter((session) => session.done !== true) }))
    /*
      **A bucket emptied by archiving is dropped, not kept as an empty heading.**

      `buildChatListModel` only mints a bucket for an entry that holds sessions, so one that filters
      down to nothing is a project whose every conversation is now filed -- and a heading with no
      rows under it is the archive leaking back into the list it was meant to leave. A *registered*
      project still draws an empty group, from the pass below and for its own reason: that is where
      the `+` starting its first chat lives. An inferred directory has no such claim; it is only
      ever the sessions that were in it.
    */
    .filter((bucket) => bucket.sessions.length > 0);
  const buckets = liveBuckets.filter((bucket) => visible(entries.get(bucket.entryKey)));
  const projectPins = input.pinnedProjects ?? {};
  const everySession = buckets.flatMap((bucket) => bucket.sessions);
  const archivedCount = machineBuckets.reduce(
    (total, bucket) => total + bucket.sessions.filter((session) => session.done === true).length,
    0,
  );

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
          folders: entry && machineId !== undefined ? foldersForEntry(entry, machineId) : [],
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
      if (entry.kind !== "registered" || !visible(entry)) continue;
      const key = `project:${entry.key}`;
      if (groups.has(key)) continue;
      const folders = machineId === undefined ? [] : foldersForEntry(entry, machineId);
      const here = entry.checkouts.some((held) => held.project.machineId === machineId)
        || entry.orgProject?.checkouts.some((checkout) => checkout.machineId === machineId) === true;
      if (!here && !(input.workspaceProjects && entry.orgProject)) continue;
      groups.set(key, {
        key, kind: "project", name: entry.name, folders, entry, entryKey: entry.key,
        sessions: [], sessionCount: 0, pinned: projectPins[projectPinKey(entry.key)] === true,
      });
      activityOf.set(key, 0);
    }
  } else {
    /**
     * The folder roots each entry owns, resolved once per entry.
     *
     * A heading in this mode is a **checkout**, not a directory a session happened to run in. Those
     * are different things: a session in `…/cadre/packages/client` is working in the `cadre`
     * checkout, and giving it a heading of its own would split one checkout into as many headings as
     * it has subdirectories somebody has ever `cd`-ed into.
     */
    const rootsByEntry = new Map<string, SidebarFolder[]>();
    const normalizedRootsByEntry = new Map<string, { root: string; value: SidebarFolder }[]>();
    const worktreeRootsByEntry = new Map<string, { root: string; value: SidebarFolder }[]>();
    const rootsFor = (entryKey: string): SidebarFolder[] => {
      const held = rootsByEntry.get(entryKey);
      if (held) return held;
      const entry = entries.get(entryKey);
      const roots = entry && machineId !== undefined ? foldersForEntry(entry, machineId) : [];
      rootsByEntry.set(entryKey, roots);
      return roots;
    };
    const normalizedRootsFor = (entryKey: string): { root: string; value: SidebarFolder }[] => {
      const held = normalizedRootsByEntry.get(entryKey);
      if (held) return held;
      const out = rootsFor(entryKey)
        .map((folder) => ({ root: normalizePath(folder.path), value: folder }))
        .filter((item) => item.root.length > 0);
      normalizedRootsByEntry.set(entryKey, out);
      return out;
    };
    /**
     * Each worktree path of an entry -> the folder it was cut from, for daemons that predate
     * `SessionSummary.repoRoot`: the worktree listing is the only other thing that can place a
     * worktree outside the repository directory.
     */
    const normalizedWorktreeRootsFor = (entryKey: string): { root: string; value: SidebarFolder }[] => {
      const held = worktreeRootsByEntry.get(entryKey);
      if (held) return held;
      const entry = entries.get(entryKey);
      const out: { root: string; value: SidebarFolder }[] = [];
      const entryRoots = normalizedRootsFor(entryKey);
      for (const heldCheckout of entry?.checkouts ?? []) {
        if (heldCheckout.project.machineId !== machineId) continue;
        const own = normalizePath(heldCheckout.checkout?.path ?? heldCheckout.project.path);
        const folder = entryRoots.find((candidate) => candidate.root === own)?.value;
        if (folder === undefined) continue;
        for (const worktree of worktrees.get(heldCheckout.project.projectId) ?? []) {
          const root = normalizePath(worktree.path);
          if (root.length > 0) out.push({ root, value: folder });
        }
      }
      worktreeRootsByEntry.set(entryKey, out);
      return out;
    };
    /** The innermost of pre-normalized `roots` containing `path`, by the boundary rule `projectIdForCwd` uses. */
    const innermost = <T>(path: string, roots: { root: string; value: T }[]): T | undefined => {
      if (roots.length === 0) return undefined;
      const target = normalizePath(path);
      let best: { value: T; length: number } | undefined;
      for (const { root, value } of roots) {
        if (target !== root && !target.startsWith(`${root}/`)) continue;
        if (!best || root.length > best.length) best = { value, length: root.length };
      }
      return best?.value;
    };
    /**
     * The folder of this entry a session is filed under: the innermost folder containing its cwd,
     * else the one containing the repository the daemon resolved it to (a linked worktree outside
     * the repository, #914), else the one a listed worktree was cut from, else its own folder.
     */
    const folderFor = (entryKey: string, session: SessionSummary): SidebarFolder => {
      const roots = normalizedRootsFor(entryKey);
      return innermost(session.cwd, roots)
        ?? (session.repoRoot === undefined ? undefined : innermost(session.repoRoot, roots))
        ?? innermost(session.cwd, normalizedWorktreeRootsFor(entryKey))
        ?? toFolder(sessionFolder(session));
    };
    /*
      Keyed on the **entry and the folder**, JSON-encoded, not on the path alone.

      One directory can be registered under two projects -- there is no unique index on a folder
      claim -- and a path-only key merged those into one heading whose actions all addressed
      whichever project was bucketed first, silently operating on the other project's sessions.
    */
    const folderKey = (entryKey: string, folder: SidebarFolder): string =>
      `folder:${JSON.stringify([entryKey, normalizePath(folder.path)])}`;

    const ensure = (entryKey: string, folder: SidebarFolder): SidebarGroup => {
      const key = folderKey(entryKey, folder);
      let group = groups.get(key);
      if (!group) {
        const entry = entries.get(entryKey);
        group = {
          key,
          kind: "folder",
          name: folder.name || entry?.name || entryKey,
          folders: [folder],
          entry,
          entryKey,
          sessions: [],
          sessionCount: 0,
          // A folder inherits its project's pin: the pin is on the project, and a reader who pinned
          // one and then switched grouping should not find it unpinned.
          pinned: projectPins[projectPinKey(entryKey)] === true,
        };
        groups.set(key, group);
        activityOf.set(key, 0);
      }
      return group;
    };

    for (const bucket of buckets) {
      for (const session of bucket.sessions) {
        const group = ensure(bucket.entryKey, folderFor(bucket.entryKey, session));
        group.sessions.push(session);
        group.sessionCount += 1;
        witness(group.key, [session]);
      }
    }
    /*
      And every checkout of a registered project on this machine that is holding no sessions.

      The project branch lists an idle *project* for the same reason -- it is where the `+` that
      starts its first chat lives -- and reading the same machine by folder must not make an idle
      folder of a multi-folder project disappear. A worktree is not a folder (see
      `foldersForEntry`), so it gets no heading here either.
    */
    for (const entry of model.entries) {
      if (entry.kind !== "registered" || !visible(entry)) continue;
      const roots = rootsFor(entry.key);
      if (roots.length > 0) {
        for (const folder of roots) ensure(entry.key, folder);
      } else if (input.workspaceProjects && entry.orgProject &&
        !buckets.some((bucket) => bucket.entryKey === entry.key)) {
        const key = `project:${entry.key}`;
        groups.set(key, {
          key, kind: "project", name: entry.name, folders: [], entry, entryKey: entry.key,
          sessions: [], sessionCount: 0, pinned: projectPins[projectPinKey(entry.key)] === true,
        });
      }
    }
  }

  for (const group of groups.values()) {
    group.sessions = applyMachineSessionView(
      group.sessions, view, transcripts, liveEventAt, now, keepSessionId, input.pinnedSessions ?? {},
    );
  }

  return {
    pinnedSessions: pinnedFor(input, liveBuckets.flatMap((bucket) => bucket.sessions)),
    groups: orderGroups([...groups.values()], input, activityOf),
    naming: everySession.some((session) => session.titlePending === true),
    heldCount: everySession.length,
    archivedCount,
  };
}
