import { sessionPinKey } from "../store/sessionPins.js";
import type {
  MachineInfo,
  OrgCheckoutInfo,
  OrgProjectNode,
  OrgTree,
  ProjectInfo,
  SessionEventMsg,
  SessionSummary,
  VcsHealth,
  WorktreeInfo,
} from "@cadre/protocol";
import {
  NO_DIRECTORY_KEY,
  groupSessionsByMachine,
  normalizePath,
  registrableFolder,
  sessionFolder,
  type ProjectGroup,
} from "./machine-overview.js";
import { machineSessionWindowSpan, type MachineSessionView } from "../store/machineSessionView.js";
import { topLevelSessions } from "../store/subagents.js";
import { partitionAutomated, type AutomatedFilter } from "../store/automated.js";
import {
  orgRecord,
  localRecord,
  type ProjectFolder,
  type ProjectRecord,
} from "./project/projectSource.js";
import { projectName, type LocalProjectNames } from "../store/localProjects.js";
import { t } from "../i18n/index.js";
import { codexTitleText, hasCodexControlName, isCodexInternalContext } from "./codex-title.js";

/**
 * The chat list's model: one project at a time, its sessions grouped by the machine they run on.
 *
 * The grouping itself is `machine-overview.ts`'s - machine, then project, with directories standing
 * in for projects nobody registered. This module only re-cuts that same tree the other way round
 * (project first, host second) and adds the two things a conversation list needs and the protocol
 * does not carry: a title and a last-activity time.
 */

/** A "Not in project" entry: sessions whose cwd names nothing we can turn into a folder. */
export const NO_PROJECT_KEY = "no-project";

export type ProjectEntryKind =
  /** A project the user added, from `state.projects`. */
  | "registered"
  /** A directory inferred from session cwds; nobody registered it. */
  | "inferred"
  /** The catch-all for sessions with no usable cwd. */
  | "none";

/**
 * One daemon-side checkout of an entry: the project a command addresses, and the
 * org record that scopes it when a relay tree named it.
 *
 * An entry has several of these exactly when one org project is checked out on
 * several machines - which is why the actions on the switcher have to be able to
 * ask *which* checkout rather than assuming one.
 */
export interface ProjectCheckout {
  project: ProjectInfo;
  checkout?: OrgCheckoutInfo;
}

export interface ProjectEntry {
  /** Stable across renders: a project id, a `cwd:` directory key, or `NO_PROJECT_KEY`. */
  key: string;
  name: string;
  /** The one place a path is shown. Absent for the "Not in project" entry. */
  path?: string;
  kind: ProjectEntryKind;
  sessionCount: number;
  /**
   * Every daemon project this entry stands for, so the switcher can spawn into
   * it, share its machine or reconnect it. Empty for an inferred directory and
   * for "Not in project": there is no project record to act on, and offering a
   * disabled control that can never enable is worse than offering none.
   */
  checkouts: ProjectCheckout[];
  /**
   * The org project this entry *is*, when a relay tree named it. What a checkout is written under.
   *
   * Superseded by {@link record}, which says the same thing for both kinds of project. Kept because
   * it is set directly by fixtures -- the projections in `projectFootprint.test.ts` and the panel
   * cases in `ProjectSettingsPage.test.tsx` build an entry by hand and put the relay's node on it --
   * and because a hand-built entry has no record to read. Nothing new should set it.
   */
  orgProject?: OrgProjectNode;
  /**
   * **The project, as both kinds of it are described** ({@link ProjectRecord}).
   *
   * Present on every entry `projectIndex` builds. Absent on a hand-built one, and every reader
   * therefore falls back to the fields it read before this existed -- see {@link ProjectRecord} for
   * why the two are one type rather than two branches at each site.
   */
  record?: ProjectRecord;
  /** The first non-`ok` health among the checkouts - what a "Reconnect" affordance keys on. */
  health: VcsHealth;
}

/**
 * One directory on one machine a session can be started in - what the `+` on a machine row offers.
 *
 * `project` is the daemon's own record and is what carries vcs capabilities, so a worktree can only
 * be offered when it is present. It is absent for a checkout the machine has not registered (or has
 * not reported yet), which is exactly the case `indexOrg` drops from {@link ProjectEntry.checkouts} -
 * the path is still worth offering, because the spawn can register it on the way.
 */
export interface SpawnPathOption {
  path: string;
  project?: ProjectInfo;
  /** The org record that scopes the path, when a relay tree named it. */
  checkout?: OrgCheckoutInfo;
}

/** The option a daemon project (with its org checkout, when there is one) stands for. */
export function pathOption(project: ProjectInfo, checkout?: OrgCheckoutInfo): SpawnPathOption {
  return { path: checkout?.path ?? project.path, project, checkout };
}

export interface HostGroup {
  machineId: string;
  name: string;
  online: boolean;
  /** Most recent activity first. */
  sessions: SessionSummary[];
  /**
   * Where a session could be started on this machine, for the active entry. May be empty - a machine
   * in the workspace with nothing checked out on it is listed anyway, because the whole point of a
   * virtual project is that the path is chosen per session rather than at creation.
   */
  paths: SpawnPathOption[];
  /**
   * Whether the roster actually names this machine.
   *
   * False for the synthetic group `groupSessionsByMachine` invents when a session names a machine the
   * roster does not have. Such a row is a report of sessions that exist, not an offer: it has no
   * capabilities, no owner to ask, and a `+` on it would aim a spawn at an id nothing can confirm.
   */
  known: boolean;
  /**
   * This row came from a **persisted snapshot**, or was live until the relay went away.
   *
   * Beside {@link known} rather than folded into it, because they are different sentences a reader
   * needs told differently. `known: false` is "the roster does not name this machine" — a synthetic
   * row, invented by a session or a checkout, about which nothing at all is known. This is "the
   * relay is unreachable, so what you are looking at is from the last time it answered", and it has
   * a *date* to give.
   *
   * Both file the row under OFFLINE and both refuse the `+`. Only this one earns a mark on the row.
   */
  seeded: boolean;
}

/**
 * **The machine roster, split by liveness and sorted by name** -- the order the chat list draws.
 *
 * A machine's liveness used to be a coloured dot in front of its name, six pixels of `bg-ok`. One
 * indent below it, every *session* row draws the same dot at the same size in the same green for an
 * unrelated fact. Two questions -- can I reach this box, is this chat running -- one mark, and no way
 * to tell from the column which one you were being answered. So liveness stopped being a mark and
 * became a **position**: two categories the reader can scan, and the dot that remains means exactly
 * one thing (design 2026-09-02).
 *
 * # Why this is a separate pass rather than a sort of `hosts`
 *
 * `hosts` is built in three phases -- the roster walk, then checkout-only machines, then the pending
 * offer -- and that insertion order is load-bearing for its *consumers*: `explorerScope` flattens it,
 * and `session-list.test.ts` reads it positionally in some twenty places. None of that cares how a
 * sidebar chooses to stack rows. Ordering for display is a presentation concern, so it is computed
 * from `hosts` rather than baked into it, and `hosts` keeps saying what it has always said.
 *
 * # Two buckets; setup is not a third liveness state
 *
 * A **synthetic or checkout-only** row (`known: false`) does go under OFFLINE, and this is the one
 * concession the split makes: the honest answer for it is "we were never told". The category is a
 * coarser statement than the row, and the row walks it back -- `MachineSection`s `<h3>` carries
 * "liveness unknown" as its `title` for exactly this bucket. That sentence is load-bearing, not
 * decoration: without it the heading is the only thing speaking and it reports a machine down that
 * nobody has reported at all. It went missing for a few hours when the liveness dot came off the row
 * and this paragraph went on promising it, so if the two ever disagree again, the row is what is
 * wrong. Grouping it with the machines you cannot reach right now is true in the sense the reader is
 * actually asking about.
 *
 * # `localeCompare`, and a tie-break that is not the name
 *
 * `sensitivity: "base"` so that case and accents do not shuffle a roster of hand-typed hostnames:
 * `desktop-a` belongs beside `DESKTOP-B`, not in a second alphabet after `Z`. Two machines really can
 * share a name -- two checkouts of the same box, a remembered name reused -- and `localeCompare`
 * returns 0 for those, which would leave their order at the mercy of the sort's stability and the
 * phase that happened to push them. `machineId` breaks the tie, so the rows hold still across
 * renders.
 */
export interface HostCategories {
  online: HostGroup[];
  offline: HostGroup[];
}

export function categorizeHosts(hosts: HostGroup[]): HostCategories {
  const online: HostGroup[] = [];
  const offline: HostGroup[] = [];
  for (const host of hosts) {
    (host.online ? online : offline).push(host);
  }
  const byName = (a: HostGroup, b: HostGroup) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.machineId.localeCompare(b.machineId);
  online.sort(byName);
  offline.sort(byName);
  return { online, offline };
}


/**
 * Whether a machine belongs to a workspace, from the client's point of view.
 *
 * The roster is per relay, not per workspace, and only some rows carry a `workspaceId` - a row
 * without one is not scoped and is offered everywhere, which is what a single-workspace relay looks
 * like. An unknown `workspaceId` (no org tree yet) admits everything for the same reason: filtering
 * on silence would empty the list on a perfectly healthy relay.
 */
export function machineForWorkspace(machine: MachineInfo, workspaceId: string | undefined): boolean {
  const scoped = machine as MachineInfo & { workspaceId?: string };
  return !scoped.workspaceId || !workspaceId || scoped.workspaceId === workspaceId;
}

/**
 * A folder sessions are running in that no project claims - the "discovered" half of the model.
 *
 * The same set `inferred` entries are built from, but reported **per machine** and separately from
 * the project list, because it answers a different question. The project list asks "what may the
 * window be scoped to", and in a relay workspace the answer is that workspace's projects and nothing
 * else (design 2026-08-21 §2 D3). This asks "which folders on this machine could be registered",
 * which is worth answering in *every* context: a relay machine's unclaimed folders are candidates
 * for a one-click add even though they are never projects (§3.4).
 *
 * Per machine, unlike an inferred entry. `inferred` folds two machines' identical paths into one
 * entry deliberately - two checkouts of a repo are one project on screen - but a folder is
 * registered *on a machine*, so an offer that lost which one would address the wrong box.
 */
export interface DiscoveredFolder {
  machineId: string;
  /** As the machine spells it: the session's own `cwd`, not a normalized form. */
  path: string;
  /** What to call it - the directory's own name, as `machine-overview` derived it. */
  name: string;
  /** How many sessions on this machine are running there. */
  sessionCount: number;
  /**
   * When something last happened in any of those sessions, by the clock the chat list itself sorts
   * on ({@link lastActivityAt}). What the detected-folders dialog means by "Last used": a folder
   * with one recent session behind two old ones is recent.
   */
  lastActiveAt: string;
}

/**
 * One machine's sessions for one project entry — the walk's own working set, published.
 *
 * {@link ChatListModel.hosts} answers "where does the *active* project run", which is the question a
 * project-scoped sidebar asks. A machine-scoped one asks the transpose: given this machine, what is
 * on it and which project does each piece belong to. The pass below already computes exactly that on
 * its way to `entry.sessionCount` and then throws away every triple but the active entry's, so this
 * reports what was already derived rather than deriving it a second way.
 *
 * Independent of `activeKey`, deliberately — which is what lets the `activeKey` fallback at the
 * bottom of {@link buildChatListModel} reuse the outer pass's buckets instead of taking the re-run's.
 */
export interface SessionBucket {
  machineId: string;
  /** The {@link ProjectEntry.key} these sessions belong to. */
  entryKey: string;
  /** In the order the grouping emitted them; the display tree applies its own sort. */
  sessions: SessionSummary[];
}

export interface ChatListModel {
  /**
   * Projects first - the active workspace's, when an org tree names them, else the daemon's
   * registered ones - then inferred directories, then "Not in project".
   *
   * Inferred directories are **absent in a relay context**; see {@link ChatListInput.contextKind}.
   */
  entries: ProjectEntry[];
  /** The selected entry, or the first one when the persisted key names nothing. */
  active?: ProjectEntry;
  /**
   * Every unclaimed folder sessions are running in, in every context - including the relay one
   * where none of them is an entry. See {@link DiscoveredFolder} for why this is a field rather
   * than "the inferred entries, filtered".
   *
   * **Busiest first**, then by path. The order is part of the answer rather than an implementation
   * detail: this is a candidate list a reader picks from, and `LocalFoldersSection` shows only the
   * head of it before asking, so a folder's position decides whether it is seen at all.
   */
  discovered: DiscoveredFolder[];
  /**
   * How many top-level sessions {@link ChatListInput.automated} left out — what the list's "N hidden"
   * line offers to reveal. `0` when nothing was hidden, including when nothing was asked.
   */
  hiddenAutomated: number;
  /**
   * Sessions in a folder this context does not list -- an unclaimed folder no import or kept list
   * brought in (`ChatListInput.inferredFolders`), or another workspace's project -- with every
   * subagent under them, whether or not the automated filter hid them too.
   *
   * What a count *about* the list must leave out: the foot's "N from scripts and agents hidden"
   * offers to reveal rows, and revealing one of these reveals nothing, because its folder is not
   * listed whatever the filter says.
   */
  unlistedSessions: ReadonlySet<string>;
  /**
   * The active entry's sessions, by host - and the hosts it could be started on, which is not the
   * same set. A machine is listed when it holds sessions in this project, when it holds a path the
   * project could be started in, or when the project is a relay one and the machine is in the
   * workspace: that last arm is what puts "every machine, including your own" under a project that
   * is nothing but a name. Machines with neither sessions nor paths are dropped for an inferred
   * directory, where there is no project to start anything in.
   */
  hosts: HostGroup[];
  /**
   * Every `(machine, entry)` pair that holds sessions, for the machine-scoped sidebar.
   *
   * Additive: no existing field changes meaning because this one exists. See {@link SessionBucket}.
   */
  buckets: SessionBucket[];
  /**
   * **Every machine this client knows of, unfiltered by any project** — what the machine switcher
   * lists.
   *
   * Not `hosts`, and the difference is load-bearing now that the active project is *derived* rather
   * than chosen. `hosts` answers "where does the active project run", so it is scoped to one entry:
   * in a relay context a machine holding sessions in some *other* project, with no checkout of the
   * active one, is correctly absent from it. Selecting a machine from that list would therefore have
   * made such a machine unreachable — and with nothing selected, "the active one" is whichever entry
   * the fallback happened to pick, so which machines vanished would have depended on something the
   * reader never chose.
   *
   * Same naming and the same `known`/`seeded` rules as `hosts`; only the listing test differs, and
   * `sessions` is every session on the machine rather than one project's.
   */
  rosterHosts: HostGroup[];
}

export interface ChatListInput {
  machines: MachineInfo[];
  /**
   * What each machine was last seen called, for the rows the roster does not cover.
   *
   * Optional so every existing caller and test keeps working with no remembered names at all — which
   * is the state this reduces to, the machine id. See `SettingsState.machineNames`.
   */
  machineNames?: Record<string, string>;
  /**
   * Machines whose row came from a **persisted snapshot** rather than from the relay.
   *
   * Optional and empty by default, which is every existing caller, fixture and screenshot. See
   * {@link HostGroup.seeded} for why this is beside `known` rather than folded into it.
   */
  seededMachines?: ReadonlySet<string>;
  sessions: SessionSummary[];
  projects: ProjectInfo[];
  /**
   * The daemon's worktree listing, keyed by project id — what folds a **sibling** checkout into the
   * project it was cut from instead of listing it as a look-alike of its own.
   *
   * Optional and empty by default: with no listing every project keeps only its own directory, which
   * is exactly what this module did before the field existed. See {@link projectIdForCwd}.
   */
  worktrees?: ReadonlyMap<string, WorktreeInfo[]>;
  /** Titles, and dating a session the daemon sent no `modifiedAt` for. */
  transcripts: Map<string, SessionEventMsg[]>;
  /**
   * Which of those events are witnesses to activity - the store's arrival-time watermark. Optional,
   * and omitting it dates every session from the daemon's own `modifiedAt`; see {@link lastActivityAt}.
   */
  liveEventAt?: Map<string, string>;
  activeKey?: string;
  /**
   * The relay context's org tree, when there is one. It, not `projects`, names the projects a relay
   * user picks between: `projects` holds one daemon `ProjectInfo` *per checkout*, so one logical
   * project with checkouts on two machines arrives as two entries with the same name.
   */
  org?: OrgTree;
  /** The active workspace. Falls back to the tree's first, the way the explorer does. */
  workspaceId?: string;
  /**
   * Which context the window is on, deciding whether unclaimed folders are offered as projects.
   *
   * `local` is the default: an unclaimed session directory may become an `inferred` entry, and
   * {@link ChatListInput.inferredFolders} decides which ones do. `relay` suppresses them, because a workspace's project list is that
   * workspace's projects and nothing else (design 2026-08-21 §2 D3). Unclaimed directories are
   * still reported as {@link ChatListModel.discovered}. Daemon projects can resolve workspace
   * checkouts, but don't become workspace projects on their own.
   *
   * **Asked of the context, never inferred from `org`.** Presence-of-tree is the tempting signal and
   * it is the wrong one: the tree is fetched asynchronously and cleared on a failed fetch, so it
   * reads a relay context as local for as long as the fetch is outstanding - which would flash every
   * unclaimed folder into the project list on connect and then take them away again. The looser
   * fallback rule this module keeps elsewhere (`indexOrg`'s `workspaces[0]`) only picks *between*
   * workspaces once a tree exists, so it has no equivalent hazard.
   *
   * Optional, defaulting to `local`, so a caller that says nothing gets exactly what it got before
   * this field existed. That is also the safer direction of the two: the failure mode of forgetting
   * it is extra rows in a relay list, not a machine's sessions silently disappearing.
   *
   * **The accepted consequence** (§3.3): a mirrored session in an unregistered folder on a relay
   * machine is listed nowhere in a relay workspace. It stays visible in the local context, and
   * registering the folder promotes it into the workspace.
   */
  contextKind?: "local" | "relay";
  /**
   * Which unclaimed folders a **local** context lists as `inferred` entries (#944).
   *
   * `"all"` is the behaviour before #944: every folder a session ran in became a project on its own.
   * A set lists only the entry keys in it -- the folders an install that upgraded was already
   * showing (see `SettingsState.localKeptFolders`) -- and an empty set lists none, which is what a
   * fresh install starts with: a local workspace holds what the user created or imported and
   * nothing else. A folder that is not listed is still reported in {@link ChatListModel.discovered},
   * which is what "Import all local sessions" and "Add folder…" offer from.
   *
   * Ignored in a relay context, which lists no inferred entry whatever this says (D3). Optional and
   * `"all"` by default so a caller that says nothing gets exactly what it got before the field
   * existed; the app passes the store's answer.
   */
  inferredFolders?: "all" | ReadonlySet<string>;
  /**
   * What to do with sessions scripts and agents started (#977). Applied **before** anything else
   * reads the roster, so the list, the project groupings, the discovered folders the import offers
   * and every count agree about what exists. Absent shows everything, for the same reason
   * `inferredFolders` defaults to `"all"`: a caller that says nothing gets what it got before.
   */
  automated?: AutomatedFilter;
  /**
   * **Local project names** — the one thing the machine's registry has no field for
   * (`store/localProjects.ts`).
   *
   * Optional and local-scoped: omitted — as it is for a relay context and for every existing test —
   * a local project is named after its root directory, which is what the daemon calls it and what
   * this drew before the map existed. Nothing else about the model changes: the folders a project
   * holds are still the daemon's `parentProjectId` filing, which is the single writer of membership.
   */
  localProjectNames?: LocalProjectNames;
}

/**
 * When a session was last worked on - the reference point `claude --resume` and `codex resume` use.
 *
 * The daemon's `modifiedAt` is the answer whenever it is there: it is the last emitted event while
 * a binding of the daemon's is executing the conversation, and the transcript file's mtime for one
 * that is dead or occupied, so it holds for sessions this client has never attached to. A daemon older than that field omits it, which is
 * why the two local candidates remain: the newest event of whatever transcript this client happens
 * to hold, and `startedAt` as the floor.
 *
 * `modifiedAt` *supersedes* `startedAt` rather than competing with it. For a discovered
 * conversation `startedAt` is when this daemon first saw the transcript, which is newer than the file's mtime -
 * so taking the newest of the two would re-date every mirror to the moment the daemon booted and
 * throw away the whole point of the field.
 *
 * A locally-observed event may still win, because `modifiedAt` only reaches the client on a roster
 * message (`session.list.result`, or the `session.lifecycle` a status change emits): for a session
 * this client is streaming, its own transcript is the fresher of the two, and saying otherwise
 * would make an attached session look staler than an unattached one.
 *
 * **Only an event the roster had not already accounted for, though** - `seq > lastSeq`, settled in
 * the store when the event arrived. A first attach replays a whole transcript as events this client
 * has never held, and preferring those re-dated the row to "just now" the moment the user clicked it
 * and bounced it to the top of the list, because this function also drives the sort. The seq rule is
 * what excludes them: the daemon sets `last_seq` when it emits, and a replay emits nothing, so the
 * roster's own count already covers every line of it. A re-delivery of an event the client already
 * holds is dropped before it can be considered at all.
 *
 * A mirror can assign fresh sequence numbers while backfilling an old conversation. Only events
 * explicitly carrying vendor time may date an occupied session. An unopened mirror still receives
 * the throttled modification-time updates that the daemon sends with its roster.
 *
 * The witness is still `liveEventAt` - the store's watermark, written when an event *arrives* - and
 * not `session.state` read here, for the reason #206 established: asking the state at render time
 * trusted every event retroactively, so a later **take-over** made a mirror's whole replay eligible
 * again and dated the row to the instant the user clicked. **Provenance belongs to the event, not to
 * the session's current state.**
 *
 * `liveEventAt` is optional, and its absence means "no event of this session is known to be a
 * witness". That is the safe direction: a caller that has no provenance to offer falls back to the
 * daemon's `modifiedAt`, which is a real observation, rather than to a transcript that may be
 * nothing but reader stamps.
 *
 * The `modifiedAt`-present condition is separate from provenance, because those are two different
 * claims. A peer older than the field sends no witness at all, and keying on the state alone froze
 * its genuinely live sessions at `startedAt` for as long as they streamed - so with no `modifiedAt`
 * the transcript in hand is the best answer available, provenance or not. It is deliberately *not*
 * provenance-checked, and cannot let the bug above back in through a current daemon: every summary
 * `cadred` publishes carries the field, both constructors setting it unconditionally
 * (`discovered_summary` falls back to `startedAt` when it has no mtime, `spawned_summary` to the
 * spawn instant, in `crates/cadre-daemon/src/state.rs`). A peer that omits it is one whose replay
 * discipline is unknown anyway, and freezing every live row is the worse of the two failures.
 *
 * **The one thing this cannot recover**, by construction rather than by omission: an event that
 * arrived *before* the roster said the session was live - relay lag delivering the event ahead of
 * its lifecycle summary - is never made a witness, and nothing later promotes it. It cannot be
 * repaired from the data, and the invariant above says why. Once a summary's `lastSeq` reaches that
 * event, the same summary's `modifiedAt` already covers it if the daemon dated the conversation from
 * it; so an event that is still *newer* than the `modifiedAt` of a summary that knows about it is
 * provably one the daemon refused - a reader stamp. Promoting on "live now, and the transcript holds
 * something newer" would therefore fire on exactly the contaminated events and nothing else, which is
 * #206 again. The cost of leaving it is bounded and self-correcting: the row shows the daemon's
 * `modifiedAt`, a real observation, until the next roster message carries the newer one - which for an
 * occupied session is the `mark_modified` refresh, at most one announce window behind the file.
 */
export function lastActivityAt(
  session: SessionSummary,
  transcripts: Map<string, SessionEventMsg[]>,
  liveEventAt?: Map<string, string>,
): string {
  const base = session.modifiedAt ?? session.startedAt;
  if (session.modifiedAt !== undefined) {
    const witness = liveEventAt?.get(session.sessionId);
    return witness && time(witness) > time(base) ? witness : base;
  }
  const events = transcripts.get(session.sessionId);
  // The last element, not a scan for the maximum: events arrive in seq order, so the last one is
  // by definition the last thing that happened.
  const newest = events && events.length > 0 ? events[events.length - 1]!.ts : undefined;
  return newest && time(newest) > time(base) ? newest : base;
}

function time(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Narrow and re-order one machine's sessions to the view that machine is set to.
 *
 * Two separate jobs on purpose, and only one of them looks at the sort:
 *
 * - the **horizon** is always measured on {@link lastActivityAt}, whichever order is chosen, so
 *   switching between "last response" and "date created" reorders the list and never changes what
 *   is in it. Filtering on the sort key instead would make the two menus interact -- pick
 *   "date created" and a long-running session started in March vanishes although somebody answered
 *   in it this morning, which is exactly the row the horizon exists to keep;
 * - the **order** re-sorts inside whatever survives.
 *
 * `keepSessionId` is the open conversation. It is kept regardless of the horizon, because a session
 * you are looking at disappearing from the sidebar reads as a bug however correct the filter was;
 * the horizon is about the rows you are not using.
 *
 * Returns a new array. `sessions` is the grouping's own, and the caller renders both.
 */
export function applyMachineSessionView(
  sessions: SessionSummary[],
  /*
    The two fields it actually reads, not the whole view.

    `groupBy` decides what the *headings* are and cannot change what is in a list or what order it
    is in, so accepting it here would be claiming an input this function does not have. Narrowing
    says so in the type, and keeps every caller that only has a sort and a window — which is most of
    them — able to call it without inventing a grouping to satisfy the signature.
  */
  view: Pick<MachineSessionView, "sort" | "window">,
  transcripts: Map<string, SessionEventMsg[]>,
  liveEventAt: Map<string, string> | undefined,
  now: number,
  keepSessionId?: string,
  pinnedSessions: Readonly<Record<string, true>> = {},
): SessionSummary[] {
  const span = machineSessionWindowSpan(view.window);
  const since = span === undefined ? undefined : now - span;
  const visible = sessions.filter((session) => {
    if (session.sessionId === keepSessionId || pinnedSessions[sessionPinKey(session.machineId, session.sessionId)]) return true;
    /*
      **Held back until the daemon has decided what to call it.**

      A discovered conversation is listed before its title is derived — deriving one costs a
      transcript read, and the roster deliberately does not wait on those — so `name` falls back to
      the folder in the meantime. On a machine with hundreds of conversations that shows as a column
      of identical folder names that rename themselves a second later, which is what the reader
      reported: "there is a flash that the title is dir name".

      Hiding on `titlePending` and **not** on a missing `title` is the whole point of the flag. A
      transcript with neither a vendor title nor a human turn in it has no title and never will, and
      hiding on absence would hide those rows for ever. `titlePending` is guaranteed to clear
      whether or not anything was found — see `SessionManager::mark_title`.

      `keepSessionId` wins above, for the reason it already did: a conversation you have open
      vanishing from the sidebar reads as a bug however correct the filter was.
    */
    if (session.titlePending === true) return false;
    if (since === undefined) return true;
    return time(lastActivityAt(session, transcripts, liveEventAt)) >= since;
  });

  return visible.sort((a, b) => {
    const pinRank = Number(!!pinnedSessions[sessionPinKey(b.machineId, b.sessionId)])
      - Number(!!pinnedSessions[sessionPinKey(a.machineId, a.sessionId)]);
    if (pinRank !== 0) return pinRank;
    /*
      The done-last partition first, unchanged from the grouping sort this re-sorts from. It is not
      one of the two orders on offer: "finished" is a different claim from "old", and a session
      somebody declared done should sink under either ordering rather than climb back to the top
      because it happens to have been created yesterday.
    */
    const doneRank = (a.done === true ? 1 : 0) - (b.done === true ? 1 : 0);
    if (doneRank !== 0) return doneRank;
    if (view.sort === "created") return time(b.startedAt) - time(a.startedAt);
    return time(lastActivityAt(b, transcripts, liveEventAt))
      - time(lastActivityAt(a, transcripts, liveEventAt));
  });
}

const TITLE_LIMIT = 64;

/**
 * Fallback title for a session with no name and nothing a human said in it yet.
 *
 * The **English** text, deliberately: what {@link sessionTitle} renders comes from
 * `session.sessionList.untitled` and follows the active locale, but a module-scope constant cannot
 * -- it would freeze whatever language was loaded when this file was first imported. Kept because
 * the placeholder is one string in one place either way, and naming it is what makes the two call
 * sites below obviously the same fallback.
 */
export const UNTITLED_SESSION = "Untitled session";

/** The localized form of {@link UNTITLED_SESSION}, resolved per call rather than per load. */
function untitledSession(): string {
  return t("session.sessionList.untitled");
}

/**
 * Titles already derived, keyed on the **event array's identity**.
 *
 * The walk below stops at the first `user_message`, which is cheap for a conversation a human
 * started - but a session with none (a mirror whose transcript is all tool and assistant lines) is
 * walked to the end, every call. And the calls are not rare: the sidebar derives a title per row per
 * render, and the tab labels derive one per open tab per refresh, so an unnamed session with no user
 * message cost O(events) per row per event.
 *
 * Identity is a sound key because `transcripts` hands out a new array exactly when it changes -
 * `insertBySeq` copies rather than pushing, deliberately, so that React and the conversion memo see
 * a change. A `WeakMap` so a closed session's transcript is not held alive by its title.
 *
 * `title: undefined` means "this transcript yielded no title of its own", not "not cached": the
 * placeholder is localized, so caching the *resolved* fallback would hand a Chinese reader the
 * English one (or the reverse) for the life of the transcript. The walk is what is memoized; the
 * word is looked up per call.
 */
const titleCache = new WeakMap<SessionEventMsg[], { name: string; title: string | undefined }>();

/**
 * What to call a session: its name, then the title the daemon derived from the transcript, then the
 * first thing the human asked it here - the same rule the Claude and Codex desktop apps use for a
 * conversation list - else a neutral placeholder. The path is deliberately not a candidate; it
 * belongs to the project title and nowhere else.
 *
 * **`name` and `title` are not two guesses at one question** (issue #436). `name` is the daemon's
 * *resolved* answer, with the whole chain already applied - a person's rename, else the derived
 * title, else the folder - so in practice the first line below is what renders and everything under
 * it is a fallback. `title` is read anyway for the one case `name` cannot cover: a row whose name is
 * blank. That is not hypothetical, because a daemon older than the chain stored a cleared name as the
 * empty string, and a client that showed such a row as "Untitled session" would be reproducing the
 * exact defect this file's caller was changed to fix.
 *
 * The local transcript walk stays beneath both, and stays *useful*, for the opposite case: a session
 * this client spawned has no derived title (nothing has read its transcript, and discovery never
 * claims it) but does have its events in hand.
 */
export function sessionTitle(session: SessionSummary, transcripts: Map<string, SessionEventMsg[]>): string {
  const isControlTitle = (title: string) => session.vendor === "codex" && isCodexInternalContext(title);
  const named = session.name.trim();
  if (named && !hasCodexControlName(session)) return named;

  const derived = session.title?.trim();
  if (derived && !isControlTitle(derived)) return derived;

  const events = transcripts.get(session.sessionId);
  if (events === undefined) return untitledSession();
  // `name` is part of the key as well as the array: a rename to blank falls back to the transcript,
  // and caching on the array alone would keep answering with the title derived under the old name.
  const cached = titleCache.get(events);
  if (cached !== undefined && cached.name === named) return cached.title ?? untitledSession();

  let title: string | undefined;
  for (const event of events) {
    if (event.event.kind !== "user_message") continue;
    const data = event.event.data as { text?: unknown } | null;
    const raw = typeof data?.text === "string" ? data.text : "";
    const text = (session.vendor === "codex" ? codexTitleText(raw) ?? "" : raw).replace(/\s+/g, " ").trim();
    if (text) {
      title = text.length > TITLE_LIMIT ? `${text.slice(0, TITLE_LIMIT - 1)}…` : text;
      break;
    }
  }
  titleCache.set(events, { name: named, title });
  return title ?? untitledSession();
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * "2m ago" - short enough to sit on the row beside a title that still has room to read.
 *
 * Deliberately **not** `Intl.RelativeTimeFormat`. It is the obvious tool and it is the wrong one
 * here: its `narrow` style still renders "5 min. ago" in English, which is half again as wide as
 * the column this has to fit and a change to text the sidebar's tests pin. The unit letters are
 * catalog values instead, so a locale that needs a different abbreviation gets one without the
 * width being decided by the formatter.
 *
 * The last branch stays on `toLocaleDateString` untouched: past a week the row shows a date, and a
 * date is exactly what the platform formatter is right about.
 */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const at = time(iso);
  if (at === 0) return "";
  const elapsed = now - at;
  if (elapsed < MINUTE) return t("session.sessionList.justNow");
  if (elapsed < HOUR) return t("session.sessionList.minutesAgo", { count: Math.floor(elapsed / MINUTE) });
  if (elapsed < DAY) return t("session.sessionList.hoursAgo", { count: Math.floor(elapsed / HOUR) });
  if (elapsed < 7 * DAY) return t("session.sessionList.daysAgo", { count: Math.floor(elapsed / DAY) });
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function entryFor(key: string, name: string, path: string | undefined, kind: ProjectEntryKind): ProjectEntry {
  return { key, name, path, kind, sessionCount: 0, checkouts: [], health: "ok" };
}

/**
 * Attach a daemon project to an entry, keeping the entry's health the worst of
 * its checkouts.
 *
 * "Worst" is first-non-ok rather than a ranking: both `unreachable` and
 * `unauthenticated` need the same "this project cannot be driven right now"
 * treatment, and the button text keys on whichever one is reported.
 */
function attachCheckout(entry: ProjectEntry, checkout: ProjectCheckout): void {
  const already = entry.checkouts.some(
    (held) =>
      held.project.projectId === checkout.project.projectId &&
      held.project.machineId === checkout.project.machineId,
  );
  if (already) return;
  entry.checkouts.push(checkout);
  if (entry.health === "ok" && checkout.project.health !== "ok") entry.health = checkout.project.health;
}

/**
 * Namespaces an org project's key. Org project ids and daemon project ids come from different
 * servers, so an unprefixed key could collide with a persisted `activeProjectKey` from a local
 * context and silently select the wrong thing.
 */
export const ORG_PROJECT_PREFIX = "org:";

/**
 * `null` marks a checkout of a project in *another* workspace: it resolves, so its sessions are not
 * re-offered as an unregistered directory, but it has no entry and nothing under it is listed.
 */
type OrgMatch = ProjectEntry | null;

interface OrgIndex {
  /** One entry per project of the active workspace, in tree order. */
  entries: ProjectEntry[];
  /** Which workspace that was - the tree's own fallback, resolved once. What scopes the machine list. */
  activeWorkspaceId?: string;
  /** `machineId:daemonProjectId` of every checkout in the tree. */
  byDaemonProject: Map<string, OrgMatch>;
  /** Normalized checkout paths by machine. Identical paths on different machines are unrelated. */
  byMachinePath: Map<string, Map<string, OrgMatch>>;
}

/**
 * Turn the org tree into one entry per project of the active workspace, plus the two lookups that
 * decide which entry a daemon-side group belongs to.
 *
 * A checkout carries `daemonProjectId` when the machine has registered it, and only a path when it
 * has not, so both are indexed: the id is exact, the path is what is left when the daemon knows
 * nothing about the checkout yet. Both are scoped to the machine that owns the checkout.
 */
/**
 * Index one checkout, keeping the active workspace's entry when two workspaces claim the same one.
 *
 * Both lookups go through this. Writing the rule twice is what let them drift: the path index kept
 * the live entry, the id index took whichever workspace it happened to visit last, so an unrelated
 * workspace could null out a project on screen and silently empty its chat list.
 */
function claim(index: Map<string, OrgMatch>, key: string, entry: OrgMatch): void {
  if (!index.has(key) || (entry && index.get(key) === null)) index.set(key, entry);
}

function indexOrg(
  org: OrgTree,
  workspaceId: string | undefined,
  /** Every daemon project, keyed `machineId:projectId` - what a checkout resolves to. */
  daemonProjects: Map<string, ProjectInfo>,
): OrgIndex {
  const active = org.workspaces.find((workspace) => workspace.workspaceId === workspaceId) ?? org.workspaces[0];
  const entries: ProjectEntry[] = [];
  const byDaemonProject = new Map<string, OrgMatch>();
  const byMachinePath = new Map<string, Map<string, OrgMatch>>();

  for (const workspace of org.workspaces) {
    const listed = workspace.workspaceId === active?.workspaceId;
    for (const project of workspace.projects) {
      // Projects of the other workspaces are indexed but never offered - the window is scoped to
      // one workspace, and the switcher must not be a way around that.
      const entry: OrgMatch = listed
        ? entryFor(`${ORG_PROJECT_PREFIX}${project.projectId}`, project.name, project.checkouts[0]?.path, "registered")
        : null;
      if (entry) {
        entry.orgProject = project;
        entries.push(entry);
      }
      for (const checkout of project.checkouts) {
        if (checkout.daemonProjectId) {
          claim(byDaemonProject, `${checkout.machineId}:${checkout.daemonProjectId}`, entry);
          const daemon = daemonProjects.get(`${checkout.machineId}:${checkout.daemonProjectId}`);
          // A checkout whose machine has not registered the directory yet resolves to no daemon
          // project, so it carries no action. That is the honest state: `session.spawn` needs a
          // daemon project id, and there is not one to send.
          if (entry && daemon) attachCheckout(entry, { project: daemon, checkout });
        }
        const path = normalizePath(checkout.path);
        if (path) {
          let paths = byMachinePath.get(checkout.machineId);
          if (!paths) byMachinePath.set(checkout.machineId, (paths = new Map()));
          claim(paths, path, entry);
        }
      }
    }
  }

  return { entries, activeWorkspaceId: active?.workspaceId, byDaemonProject, byMachinePath };
}

/**
 * Every path the entry could start a session in, per machine.
 *
 * Read from **both** sides, because neither is complete. `entry.checkouts` holds only the checkouts
 * whose daemon project resolved (see `indexOrg`), so a checkout on a machine that is offline or has
 * not reported its projects is missing from it - and that is a path the user should still see, since
 * the spawn registers what it needs on the way. `orgProject.checkouts` holds every checkout the relay
 * knows and no vcs information at all. Deduped by normalized path, keeping whichever side resolved
 * the daemon project: that record is what the "Run in" control reads its capabilities from.
 */
export function candidatePaths(entry: ProjectEntry, daemonProjects: ReadonlyMap<string, ProjectInfo>): Map<string, SpawnPathOption[]> {
  const byMachine = new Map<string, Map<string, SpawnPathOption>>();

  function add(machineId: string, option: SpawnPathOption): void {
    const key = normalizePath(option.path) || option.path;
    let held = byMachine.get(machineId);
    if (!held) byMachine.set(machineId, (held = new Map()));
    const already = held.get(key);
    if (!already) {
      held.set(key, option);
      return;
    }
    held.set(key, {
      path: already.project ? already.path : option.project ? option.path : already.path,
      project: already.project ?? option.project,
      checkout: already.checkout ?? option.checkout,
    });
  }

  for (const checkout of entry.orgProject?.checkouts ?? []) {
    add(checkout.machineId, {
      path: checkout.path,
      project: checkout.daemonProjectId
        ? daemonProjects.get(`${checkout.machineId}:${checkout.daemonProjectId}`)
        : undefined,
      checkout,
    });
  }
  for (const held of entry.checkouts) {
    add(held.checkout?.machineId ?? held.project.machineId, pathOption(held.project, held.checkout));
  }

  return new Map([...byMachine].map(([machineId, held]) => [machineId, [...held.values()]]));
}

/**
 * The org project a path sits in. `undefined` means the tree says nothing about it.
 *
 * `nested` widens the match to the longest enclosing checkout - the rule `projectIdForCwd` uses, so
 * a directory *inside* a checkout lands in its project rather than beside it as a look-alike. It is
 * deliberately off for a registered daemon project: that is a project someone set up, and swallowing
 * `…/packages/relay` into a checkout of the repo root would hide it behind its own parent.
 */
function orgMatchForPath(index: OrgIndex, machineId: string, path: string, nested = false): OrgMatch | undefined {
  const paths = index.byMachinePath.get(machineId);
  if (paths === undefined) return undefined;
  const normalized = normalizePath(path);
  if (!normalized) return undefined;
  if (!nested) return paths.get(normalized);

  let best: { match: OrgMatch; length: number } | undefined;
  for (const [root, match] of paths) {
    if (normalized !== root && !normalized.startsWith(root.endsWith("/") ? root : `${root}/`)) continue;
    if (!best || root.length > best.length) best = { match, length: root.length };
  }
  return best?.match;
}

/** Which org project a daemon-side group belongs to, by registered id first and by path second. */
function orgMatchForGroup(index: OrgIndex, group: ProjectGroup, machineId: string, path: string | undefined): OrgMatch | undefined {
  if (group.projectId !== null) {
    const byId = index.byDaemonProject.get(`${machineId}:${group.projectId}`);
    if (byId !== undefined) return byId;
    if (path) return orgMatchForPath(index, machineId, path);
    const cwd = group.sessions[0]?.cwd;
    return cwd ? orgMatchForPath(index, machineId, cwd, true) : undefined;
  }
  if (group.key === NO_DIRECTORY_KEY) return undefined;
  return orgMatchForPath(index, machineId, group.key.slice(NO_DIRECTORY_KEY.length), true);
}

/**
 * A stale or enclosing daemon project can group sessions from different relay checkouts.
 * Resolve each cwd separately when the relay does not recognize that daemon project's identity.
 */
function orgPartitions(
  index: OrgIndex | undefined, project: ProjectGroup, machineId: string, path: string | undefined, relay: boolean,
): { project: ProjectGroup; orgMatch: OrgMatch | undefined }[] {
  if (!index) return [{ project, orgMatch: undefined }];
  if (!relay || project.projectId === null) return [{ project, orgMatch: orgMatchForGroup(index, project, machineId, path) }];
  // Folder claims can change after a session starts. Keep the declared ID as a fallback for
  // worktrees outside a checkout, but never use it to cross the workspace boundary.
  const byId = index.byDaemonProject.get(`${machineId}:${project.projectId}`);
  if (byId === null) return [{ project, orgMatch: null }];
  const parts = new Map<OrgMatch | undefined, SessionSummary[]>();
  for (const session of project.sessions) {
    const byPath = orgMatchForPath(index, machineId, session.cwd, true);
    const match = byPath === undefined ? byId : byPath;
    const grouped = parts.get(match);
    if (grouped) grouped.push(session);
    else parts.set(match, [session]);
  }
  return [...parts].map(([orgMatch, sessions]) => ({ project: { ...project, sessions }, orgMatch }));
}

/**
 * Build the whole model in one pass over `groupSessionsByMachine`.
 *
 * Registered projects are listed whether or not anything runs in them - they are what the user
 * deliberately set up. Inferred directories follow, because a machine with nothing registered is
 * the normal case and a registered-only list would put every session under one heading, which is
 * the flat list this redesign exists to remove.
 *
 * With an org tree the *tree* supplies those first entries, one per project of the active
 * workspace, each owning every checkout's daemon project. A relay `projects` map holds one
 * `ProjectInfo` per checkout, so listing it directly gave one "cadre" per machine and scoped the
 * list to a single host - unreachable grouping in exactly the multi-machine case it is for. The
 * daemon registry and session project IDs do not supply standalone entries in a relay context.
 * Unclaimed directories are still reported as {@link ChatListModel.discovered}, and sessions with
 * no usable cwd can still land in "Not in project".
 */
export function buildChatListModel(input: ChatListInput): ChatListModel {
  const {
    machines, machineNames = {}, projects, transcripts, liveEventAt, activeKey, org, workspaceId,
    contextKind = "local", seededMachines = new Set<string>(), worktrees = new Map<string, WorktreeInfo[]>(),
    inferredFolders = "all", automated, localProjectNames,
  } = input;
  const relayWorkspace = contextKind === "relay";
  const listsDaemonProjects = !relayWorkspace;
  /** Whether an inferred entry is one this context lists. See {@link ChatListInput.inferredFolders}. */
  const listsInferred = (entry: Pick<ProjectEntry, "key">): boolean =>
    contextKind !== "relay" && (inferredFolders === "all" || inferredFolders.has(entry.key));
  // A subagent is listed under the chat that started it (`SubagentStrip`, the previewer's empty
  // page), not beside it - see `topLevelSessions` for the one case that still lists a child here.
  const { visible: listed, hidden: hiddenAutomated } = partitionAutomated(input.sessions, automated);
  const sessions = topLevelSessions(listed);
  /**
   * The local workspace's rules (#914): sessions grouped by repository, and folders filed under a
   * project listed as that project's. Neither applies in a shared workspace, whose grouping is its
   * org tree -- an org tree is a relay artefact, so its absence is part of the test, as it is for
   * the always-listed local machine row below.
   */
  const localRules = contextKind === "local" && org === undefined;
  const groups = groupSessionsByMachine(machines, sessions, projects, worktrees, localRules);
  /** The folder a bucket's sessions are in, by the same rule the grouping used. */
  const folderOf = (session: SessionSummary): string => (localRules ? sessionFolder(session) : session.cwd);

  /** Every daemon project, so an org checkout can resolve to the record its actions address. */
  const daemonProjects = new Map<string, ProjectInfo>();
  for (const project of projects) daemonProjects.set(`${project.machineId}:${project.projectId}`, project);

  const index = org ? indexOrg(org, workspaceId, daemonProjects) : undefined;

  /** Where each daemon project is, so an org checkout can be matched by path when it has no id. */
  const daemonPaths = new Map<string, string>();
  for (const project of projects) daemonPaths.set(`${project.machineId}:${project.projectId}`, project.path);

  const registered = new Map<string, ProjectEntry>();
  /**
   * Registered project paths, so a checkout of the same directory on a second machine joins the
   * project instead of appearing beside it as an unregistered look-alike. `ProjectInfo` is
   * per-machine by construction - `machine-overview` files a session only under its own machine's
   * projects - and without this the switcher would list "cadre" twice and the host grouping below
   * would never have more than one host to group.
   */
  const byPath = new Map<string, ProjectEntry>();
  /**
   * Folders filed under another project, by their own id -> the entry of the project they are in.
   *
   * **The local workspace's multi-folder projects** (#914). There a project is a root folder plus
   * every folder the daemon has filed under it (`ProjectInfo.parentProjectId`), so a filed folder is
   * a checkout of its project's entry rather than an entry of its own -- which is also what makes
   * "the emptied project is deleted" true: a folder that was its project's only one takes that
   * project with it when it moves. Kept apart from `registered` so the entry is listed once.
   *
   * Local only: a shared workspace's grouping is its org tree, and a daemon's filing is not a
   * statement about any workspace but this one.
   */
  const filed = new Map<string, ProjectEntry>();
  const localFiling = localRules;
  /**
   * **The local project name map, as the model reads it** — `undefined` for a relay context or a
   * caller that has none, and then a project is named after its directory, as it was before.
   *
   * Nothing here re-derives which folders are in a project: that stays `parentOf` below, reading the
   * daemon's filing, which is the machine's single writer of membership. The map is consulted for one
   * thing only — what the project is *called* — and it is consulted by the **root** folder, which is
   * the folder a name is stored under and the one a `ProjectEntry` is keyed by.
   */
  const names = localRules ? localProjectNames : undefined;
  const parentOf = (project: ProjectInfo): ProjectInfo | undefined => {
    if (!localFiling || project.parentProjectId === undefined) return undefined;
    // A parent on another machine, or one this client has not been told about, files nothing: the
    // folder stands as its own project rather than disappearing into a project nobody can see.
    const parent = daemonProjects.get(`${project.machineId}:${project.parentProjectId}`);
    return parent === undefined || parent.projectId === project.projectId ? undefined : parent;
  };
  /**
   * **The name a project was given, or the one the daemon calls it.**
   *
   * A local project's name is not a property the machine can hold — `ProjectRegistry::add` calls one
   * after its root folder's last segment — so a reader that has been given the map reads it from
   * there and falls back to the daemon's name when it has no entry. The map is keyed by the folder
   * the project is *named after*, which is the folder being listed on the branch this is called from
   * (the registered pass skips everything `parentOf` files), so the lookup is by the project's own
   * identity and cannot pick up a sibling's name.
   */
  const nameOf = (project: ProjectInfo, fallback: string): string =>
    projectName(names, project) ?? fallback;
  const listProject = (project: ProjectInfo, entry: ProjectEntry): void => {
    attachCheckout(entry, { project });
    const path = normalizePath(project.path);
    if (path && !byPath.has(path)) byPath.set(path, entry);
  };
  /**
   * Build a registered entry's record once its folders are known.
   *
   * Two passes because a local project's folders are only known after the filing pass, so the record
   * is assembled from `entry.checkouts` -- which by then holds the root and everything filed under it
   * -- rather than while the entry is being created.
   */
  const recordFor = (entry: ProjectEntry): ProjectRecord | undefined => {
    if (entry.kind !== "registered") return undefined;
    if (entry.orgProject !== undefined) return orgRecord(entry.orgProject, entry.key);
    /*
      **A local record only where local rules apply.**

      In a shared workspace `parentOf` files nothing, so a daemon project the org tree does not own
      arrives here looking exactly like a local one -- and building a local record for it would offer
      a rename control whose write goes to this client's own names map, which the workspace's project
      list does not read. The rename would appear to succeed and change nothing. That folder is what
      it was before the record existed: a bare directory, which the section explains rather than
      offering a field for. `localFiling` is the same test the filing pass above uses.
    */
    if (!localFiling) return undefined;
    const root = entry.checkouts[0];
    if (root === undefined) return undefined;
    const folders: ProjectFolder[] = entry.checkouts.map((held) => ({
      machineId: held.project.machineId,
      path: held.checkout?.path ?? held.project.path,
      daemonProjectId: held.project.projectId,
      ...(held.checkout === undefined ? {} : { checkoutId: held.checkout.checkoutId }),
    }));
    return localRecord({ projectId: entry.key, rootPath: root.project.path }, entry.name, folders);
  };
  for (const project of listsDaemonProjects ? projects : []) {
    // The org tree already speaks for this checkout; adding the daemon's own copy is exactly the
    // one-entry-per-machine duplication the tree exists to collapse.
    if (index && orgMatchForPath(index, project.machineId, project.path) !== undefined) continue;
    if (index && index.byDaemonProject.has(`${project.machineId}:${project.projectId}`)) continue;
    if (parentOf(project) !== undefined) continue;
    const entry = entryFor(project.projectId, nameOf(project, project.name), project.path, "registered");
    registered.set(project.projectId, entry);
    listProject(project, entry);
  }
  // Second, so every project's entry exists before a folder is filed into it, in any order.
  for (const project of projects) {
    const parent = parentOf(project);
    if (parent === undefined) continue;
    const entry = registered.get(parent.projectId);
    if (entry === undefined) {
      // Filed under a folder that is itself filed (the daemon keeps one level; an older state file
      // might not): list it on its own rather than drop it.
      const own = entryFor(project.projectId, nameOf(project, project.name), project.path, "registered");
      registered.set(project.projectId, own);
      listProject(project, own);
      continue;
    }
    filed.set(project.projectId, entry);
    listProject(project, entry);
  }
  // Every registered entry has its folders now, so its record can be built. One pass, after both
  // above, because a local project's folder list is not complete until the filing pass has run.
  for (const entry of registered.values()) {
    entry.record = recordFor(entry);
  }
  for (const entry of index?.entries ?? []) {
    if (entry.kind === "registered" && entry.orgProject !== undefined) entry.record = orgRecord(entry.orgProject, entry.key);
  }
  const inferred = new Map<string, ProjectEntry>();
  /** Keyed `machineId:cwd:<path>` - per machine, unlike `inferred`. See {@link DiscoveredFolder}. */
  const discovered = new Map<string, DiscoveredFolder>();
  let none: ProjectEntry | undefined;

  /**
   * The active entry, as far as it can be known before the pass below runs.
   *
   * Registered and org entries are all built by now, and those are the only kinds that can hold a
   * path - an inferred directory has no project record to start anything in. So looking it up early
   * is enough to decide which machines the entry can be started on, and the `activeKey` fallback at
   * the bottom re-runs the whole pass with the resolved key when the persisted one named nothing.
   */
  const activeEntry = activeKey === undefined
    ? undefined
    : (index?.entries.find((entry) => entry.key === activeKey) ?? registered.get(activeKey));
  const candidates = activeEntry ? candidatePaths(activeEntry, daemonProjects) : new Map<string, SpawnPathOption[]>();
  /**
   * Which ids are real roster rows, so the workspace arm below cannot invent a spawn target.
   * `groupSessionsByMachine` appends a synthetic group per machine id a session names and the roster
   * does not, and offering a `+` on one would address a machine nothing knows how to reach. Those
   * groups always carry sessions, so they are still listed by the first arm.
   */
  const roster = new Set(machines.map((machine) => machine.machineId));
  /**
   * What to call one host row: the roster's name, or the machine's own id.
   *
   * One rule for every row, which is what it took two attempts to get to. The id is what every other
   * surface falls back to (`ProjectActions.machineName`, `MachineBadge`), it is what the permissions
   * dialog is keyed on, and it is a great deal more use than a placeholder - a reader with no access
   * to a machine can still say *which* machine, which is the whole of what they need.
   *
   * This used to special-case the group's own label, because `groupSessionsByMachine` invented
   * "Unknown machine" for a `machineId` only a session mentioned and only a *checkout's* machine was
   * rescued from it. That was half a fix: it ran through `candidates`, the active project's
   * checkouts, so a session on a machine no checkout named kept the placeholder. The group now names
   * itself by its id, so there is one mechanism instead of two that could disagree.
   */
  const rosterNames = new Map(machines.map((machine) => [machine.machineId, machine.name]));
  /*
    Three tiers now, not two: the roster, then the last name this client saw the machine under, then
    the id. The middle one is new and the other two are unchanged — a live roster row still wins, and
    the id is still the floor.

    #410 was right that the id beats "Unknown machine": it is what the permissions dialog is keyed on
    and it says *which* box. But it was choosing between two answers when a third was available and
    being discarded. A machine is off the roster for ordinary reasons — offline, moved workspace, a
    roster fetch predating an enrolment — and in every one of them this client has met it before.
  */
  const nameFor = (machineId: string, fallback: string): string =>
    rosterNames.get(machineId) ?? machineNames[machineId] ?? fallback;

  /** sessions of the active entry, per machine, in machine order. */
  const hosts: HostGroup[] = [];
  /**
   * Every entry's sessions, per machine — the same triples, none discarded.
   *
   * JSON-keyed rather than separator-joined, for the reason `pins.ts` spells out: an entry key is
   * `cwd:/work/cadre` and already contains a colon, so any single-character join is ambiguous and
   * two different pairs could collide into one heading.
   */
  const buckets = new Map<string, SessionBucket>();
  /** See {@link ChatListModel.unlistedSessions}. Filled by the pass below, then by `unlistedHidden`. */
  const unlisted = new Set<string>();
  /** Every machine, project-independent. See {@link ChatListModel.rosterHosts}. */
  const rosterHosts: HostGroup[] = [];

  for (const group of groups) {
    const matched: SessionSummary[] = [];
    for (const { project, orgMatch } of group.projects.flatMap((project) => orgPartitions(
      index, project, group.machine.machineId, daemonPaths.get(`${group.machine.machineId}:${project.projectId}`), relayWorkspace,
    ))) {
      let entry: ProjectEntry | undefined;

      if (orgMatch !== undefined) {
        // Another workspace's project: not offered, and not re-offered as a directory either.
        if (orgMatch === null) {
          for (const s of project.sessions) unlisted.add(s.sessionId);
          continue;
        }
        entry = orgMatch;
      } else if (project.projectId !== null) {
        if (!listsDaemonProjects) {
          for (const s of project.sessions) unlisted.add(s.sessionId);
          continue;
        }
        entry = registered.get(project.projectId) ?? filed.get(project.projectId);
        if (!entry) {
          // A session naming a project the list does not carry: keep it visible under its own name
          // rather than dropping it into "Not in project".
          entry = entryFor(project.projectId, project.name, project.sessions[0]?.cwd, "registered");
          registered.set(project.projectId, entry);
        }
      } else if (project.key === NO_DIRECTORY_KEY) {
        none ??= entryFor(NO_PROJECT_KEY, t("session.sessionList.noProject"), undefined, "none");
        entry = none;
      } else if (byPath.has(project.key.slice(NO_DIRECTORY_KEY.length))) {
        entry = byPath.get(project.key.slice(NO_DIRECTORY_KEY.length))!;
      } else {
        entry = inferred.get(project.key);
        if (!entry) {
          // The repository the sessions are in, which the key was built from -- not the first
          // session's cwd, which may be a worktree or a subdirectory of it (#914).
          const first = project.sessions[0];
          entry = entryFor(project.key, project.name, first === undefined ? undefined : folderOf(first), "inferred");
          inferred.set(project.key, entry);
        }
        /*
          The same folder, recorded a second time per machine so it can be *offered* even where it is
          not listed. Restricted to roster machines: a synthetic group is a report of sessions naming
          a machine nothing can reach, and `project.add` needs somewhere to send the command, so a
          folder discovered on one could never be acted on.
        */
        const first = project.sessions[0];
        const cwd = first === undefined ? undefined : folderOf(first);
        // `registrableFolder` drops the paths that can never be a project however many sessions ran
        // there -- see its own note on why the filter stops at filesystem roots.
        if (cwd && group.known && registrableFolder(cwd)) {
          const key = `${group.machine.machineId}:${project.key}`;
          // The newest across the bucket, not the first session's: the bucket is in no particular
          // order, and "last used" has to survive an old session being listed ahead of a recent one.
          let newest = "";
          for (const s of project.sessions) {
            const at = lastActivityAt(s, transcripts, liveEventAt);
            if (time(at) > time(newest)) newest = at;
          }
          const held = discovered.get(key);
          if (held) {
            held.sessionCount += project.sessions.length;
            if (time(newest) > time(held.lastActiveAt)) held.lastActiveAt = newest;
          } else {
            discovered.set(key, {
              machineId: group.machine.machineId,
              path: cwd,
              name: project.name,
              sessionCount: project.sessions.length,
              lastActiveAt: newest,
            });
          }
        }
      }
      entry.sessionCount += project.sessions.length;
      /*
        An entry that is not in the list cannot be the active one, even when the persisted key names
        it - which in a relay context is an inferred folder, since that key survives from whichever
        context wrote it. Without this arm a workspace whose `entries` come out *empty* returns
        sessions under a project the switcher does not show and `active` cannot resolve to: the
        fallback below only re-runs the pass when there is an entry to fall back to, so there is
        nothing else to catch it. That is the scoping leaking rather than an ordering nicety.
      */
      const listable = entry.kind !== "inferred" || listsInferred(entry);
      if (!listable) for (const s of project.sessions) unlisted.add(s.sessionId);
      if (entry.key === activeKey && listable) matched.push(...project.sessions);
      /*
        The same triple, kept for every entry rather than only the active one.

        Merged rather than pushed, because two `ProjectGroup`s on one machine can resolve to one
        entry — the `byPath` arm folds a second machine's checkout of a registered path into the
        project it belongs to, and a session naming a project id whose path also matches takes the
        same route. Two buckets for one heading would draw that heading twice.
      */
      if (listable && project.sessions.length > 0) {
        const key = JSON.stringify([group.machine.machineId, entry.key]);
        const held = buckets.get(key);
        if (held) held.sessions.push(...project.sessions);
        else buckets.set(key, { machineId: group.machine.machineId, entryKey: entry.key, sessions: [...project.sessions] });
      }
    }
    /*
      The roster row, emitted before the listing test below rather than inside it: this list is
      "every machine", so the only reason to leave one out would be not knowing about it.
    */
    {
      const seeded = seededMachines.has(group.machine.machineId);
      rosterHosts.push({
        machineId: group.machine.machineId,
        name: nameFor(group.machine.machineId, group.machine.name),
        online: seeded ? false : group.machine.online,
        known: group.known && !seeded,
        seeded,
        sessions: group.sessions,
        paths: candidates.get(group.machine.machineId) ?? [],
      });
    }
    const paths = candidates.get(group.machine.machineId) ?? [];
    /*
      Three reasons to list a machine, in the order they were added. Sessions is the original one.
      A path means the project *is* startable here, which is what keeps a registered project's own
      machine on screen now that the project row no longer carries a `+`. The workspace arm is the
      virtual-project requirement: a relay project with nothing checked out anywhere still lists the
      workspace's machines, because choosing the path is what the `+` is for.
    */
    const listed = matched.length > 0
      || paths.length > 0
      /*
        **And this box, always, in a local workspace** (design 2026-09-06 D7).

        The three arms above all ask "is there work here", and on a fresh install the answer is no
        to all of them - so the one machine a local workspace has had no row, and machine settings
        was *unreachable*: the only route in is this row's name (`MachineSection`), and there was no
        row to press. That is the reported defect, not a cosmetic gap.

        Three clauses, and the middle one is the one that took a test to find. `contextKind`
        **defaults to `local`**, so the kind alone is not evidence: every caller that omits it would
        have been handed a row per idle machine, and the relay-shaped cases in this file's own suite
        are exactly those callers.

        `index === undefined` is the belt. An org tree is a relay artefact - a local workspace never
        has one - so it excludes those callers whatever they pass, and it says what is meant rather
        than standing in for it. An earlier attempt used `machines.length === 1` instead, on the
        grounds that a local roster holds exactly one row; an independent review pointed out that
        cardinality is not the property being tested, since a relay workspace can perfectly well have
        one machine.

        `group.known` keeps it to the roster: a synthetic group invented by a session naming an
        unreachable machine has nothing to configure and no id worth opening.
      */
      || (contextKind === "local" && index === undefined && group.known)
      || (activeEntry?.orgProject !== undefined
        && group.known
        && machineForWorkspace(group.machine, index?.activeWorkspaceId));
    if (listed) {
      const seeded = seededMachines.has(group.machine.machineId);
      hosts.push({
        machineId: group.machine.machineId,
        name: nameFor(group.machine.machineId, group.machine.name),
        /*
          **A cached row reports no liveness**, whatever the snapshot recorded.

          `online: true` is precisely what a snapshot taken while the relay was answering holds, and
          it is precisely the claim that has since stopped being checkable — so carrying it through
          would put a green dot and an ONLINE heading over a machine no command can reach.
          `categorizeHosts` splits on this field, so this is also what files the row under OFFLINE,
          exactly as the synthetic rows below are constructed to.
        */
        online: seeded ? false : group.machine.online,
        /*
          The group's own answer, not a second lookup in `roster`: they agree by construction, and
          one of them would eventually stop agreeing. See `MachineGroup.known`.

          **And a seeded row is not `known` either**, which is what does most of the work here
          rather than the mark: `known` already refuses the `+` and already carries the "liveness
          unknown" title, so a cached machine inherits the treatment a synthetic one gets without a
          second condition threaded through every reader. The distinction between the two is for the
          reader, not for the code — see `HostGroup.seeded`.
        */
        known: group.known && !seeded,
        seeded,
        sessions: matched.sort((a, b) => {
          /*
            Two keys, and the second one is the *whole* of the old comparator rather than a variant
            of it. A session somebody declared finished sinks below the ones that are not, and
            inside each of those two runs the list is still ordered by activity exactly as before -
            which is the half worth stating, because it is what makes this a sort rather than a
            group: nothing is hidden, nothing is folded, and a done session is still findable at the
            place its own recency puts it among its peers.

            `=== true` rather than a truthiness test, because absent means not done (protocol §3.1)
            and a `SessionSummary` from a daemon that has never heard of the field must land in the
            not-done partition rather than anywhere its `undefined` happens to sort.
          */
          const doneRank = (a.done === true ? 1 : 0) - (b.done === true ? 1 : 0);
          if (doneRank !== 0) return doneRank;
          return time(lastActivityAt(b, transcripts, liveEventAt)) - time(lastActivityAt(a, transcripts, liveEventAt));
        }),
        paths,
      });
    }
  }

  /*
    And a row for every machine the active project is checked out on that the walk above never
    reached.

    `groups` is the roster plus whatever a session names, so a checkout on a machine that is in
    neither had no row at all: the tree said the project lives on some machine and the sidebar showed
    nowhere, which is the "hidden" half of the same defect as the old "Unknown machine" label. The relay
    lists a machine to every member of its workspace whatever the role grid says they may *do* there,
    so this is not the usual case -- but a machine can be missing for reasons that have nothing to do
    with permission (a roster fetch that predates an enrolment, a machine moved to another
    workspace), and the honest answer to "I have a path and a machine id and no name" is to say so
    rather than to drop the project's only checkout.

    `known` is false, so `MachineSpawnButton` refuses with the sentence it already has for a machine
    the workspace list does not carry. It is placed offline because liveness is the relay's statement,
    and there is no roster row here making one.
  */
  for (const [machineId, paths] of candidates) {
    if (!rosterHosts.some((host) => host.machineId === machineId)) {
      rosterHosts.push({
        machineId,
        name: nameFor(machineId, machineId),
        online: false,
        known: roster.has(machineId) && !seededMachines.has(machineId),
        seeded: seededMachines.has(machineId),
        sessions: [],
        paths,
      });
    }
    if (hosts.some((host) => host.machineId === machineId)) continue;
    hosts.push({
      machineId,
      name: nameFor(machineId, machineId),
      online: false,
      known: roster.has(machineId) && !seededMachines.has(machineId),
      seeded: seededMachines.has(machineId),
      sessions: [],
      paths,
    });
  }

  const entries = [
    ...(index?.entries ?? []),
    ...registered.values(),
    // Unclaimed folders are projects only in a local context (D3), and there only the ones it keeps
    // (#944). Every one of them is still in `discovered`.
    ...[...inferred.values()].filter(listsInferred),
    ...(none ? [none] : []),
  ];
  /*
    Ordered, not insertion-ordered.

    Insertion order here is "whichever machine group `groupSessionsByMachine` emitted first, then
    whichever project bucket came out of `byProject` first" -- arbitrary from the reader's side, and
    the settings page renders the whole list. On a machine with any mirror history that is a dozen or
    more folders in no order at all, with the one the reader actually works in as likely to be
    fourteenth as first. Busiest first is the closest thing to "the folders you work in" that the
    data can actually support; the path breaks ties so the order is stable across renders rather than
    reshuffling as counts move.
  */
  const found = [...discovered.values()].sort(
    (a, b) => b.sessionCount - a.sessionCount || normalizePath(a.path).localeCompare(normalizePath(b.path)),
  );
  const active = entries.find((entry) => entry.key === activeKey) ?? entries[0];
  // The persisted key named nothing (a project was removed, or this is a first run): the model
  // falls back to the first entry, so re-run the pass to collect its sessions. Only `hosts` is taken
  // from the re-run: `entries` and `discovered` do not depend on `activeKey`, and a relay context
  // makes that load-bearing rather than merely tidy - the re-run's own fallback would otherwise be
  // resolved against a list whose inferred entries were never in it.
  //
  // `buckets` joins that list for the same reason and with a stronger guarantee: it is computed for
  // every entry, so `activeKey` cannot influence it at all. Taking the re-run's would be a wasted
  // recomputation of an identical value.
  /**
   * {@link ChatListModel.unlistedSessions}. With nothing hidden, the pass above saw every session and
   * its record is the answer. Otherwise the sessions are filed again **all together** -- as the pass
   * files them once the filter shows everything, which is the list the count is about. The resolution
   * is the pass's own, in its order. Then every subagent follows its parent.
   */
  const unlistedHidden = (fromPass: Set<string>): ReadonlySet<string> => {
    let found = fromPass;
    if (listed.length !== input.sessions.length) {
      found = new Set<string>();
      for (const group of groupSessionsByMachine(machines, topLevelSessions(input.sessions), projects, worktrees, localRules)) {
        for (const { project, orgMatch } of group.projects.flatMap((project) => orgPartitions(
          index, project, group.machine.machineId, daemonPaths.get(`${group.machine.machineId}:${project.projectId}`), relayWorkspace,
        ))) {
          const listedHere = orgMatch !== undefined
            ? orgMatch !== null
            : project.projectId !== null
              ? listsDaemonProjects
              : (project.key === NO_DIRECTORY_KEY
                || byPath.has(project.key.slice(NO_DIRECTORY_KEY.length))
                || listsInferred(project));
          if (!listedHere) for (const s of project.sessions) found.add(s.sessionId);
        }
      }
    }
    if (found.size === 0) return found;
    const byId = new Map(input.sessions.map((s) => [s.sessionId, s]));
    for (const session of input.sessions) {
      const seen = new Set<string>();
      let parent = session.parentSessionId;
      while (parent !== undefined && !seen.has(parent)) {
        if (found.has(parent)) { found.add(session.sessionId); break; }
        seen.add(parent);
        parent = byId.get(parent)?.parentSessionId;
      }
    }
    return found;
  };
  const collected = [...buckets.values()];
  const unlistedSessions = unlistedHidden(unlisted);
  if (active && active.key !== activeKey) {
    return {
      entries,
      active,
      discovered: found,
      hosts: buildChatListModel({ ...input, activeKey: active.key }).hosts,
      buckets: collected,
      rosterHosts,
      hiddenAutomated,
      unlistedSessions,
    };
  }
  return { entries, active, discovered: found, hosts, buckets: collected, rosterHosts, hiddenAutomated, unlistedSessions };
}
