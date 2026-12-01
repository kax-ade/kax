import type { MachineInfo, ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";

/**
 * Sessions belonging to one project on one machine. `projectId` is `null` for the trailing group of
 * sessions that name no project — a mirrored session picked up from a transcript, or one spawned in
 * a directory nobody has added — which are common enough that hiding them would lose work.
 */
export interface ProjectGroup {
  /** Stable identity for rendering: a project id, or the directory the sessions share. */
  key: string;
  projectId: string | null;
  name: string;
  sessions: SessionSummary[];
}

export interface MachineGroup {
  machine: MachineInfo;
  /**
   * Whether `machine` came from the roster, or was synthesized here from a `machineId` a session
   * named.
   *
   * The fact `MachineInfo` cannot carry. `online` is a required boolean, so a synthesized row has to
   * say *something* about liveness, and there is no value that means "nobody told us" - the relay's
   * roster is the only thing entitled to answer that question and it never mentioned this machine.
   * So the row carries `false` and this says not to read it: **unknown is not offline**, and a
   * consumer that paints one as the other reports a box as down on no evidence at all.
   *
   * `capabilities` is empty for the same reason and with the same caveat: nothing has advertised
   * any, which is not a claim that the machine can run nothing.
   *
   * Stated here rather than re-derived per consumer so the answer cannot differ between two surfaces
   * looking at one row.
   */
  known: boolean;
  /** Every session on the machine, flat, in input order. */
  sessions: SessionSummary[];
  /** The same sessions split by project; empty when the machine has none. */
  projects: ProjectGroup[];
}

const NO_PROJECT = "No project";

/** The key `byProject` gives the bucket for sessions whose cwd names nothing at all. */
export const NO_DIRECTORY_KEY = "cwd:";

/**
 * The id the local machine row carries before the daemon states its own, and the id every client
 * built before it did sent on `project.add`.
 *
 * Not a sentinel: this is cadred's genuine name for itself while it is bound to no relay, so it is a
 * real id that real work on disk is stamped with. It matters after the fact because `project.add`
 * files a project under whatever the client claimed and nothing re-files it, and because a spawned
 * session carries the client's claim too. Readers that mean "this machine" in a local context have
 * to accept both spellings or that work disappears.
 */
export const LOCAL_MACHINE_SEED_ID = "local";

/** The last path segment — what a person calls the folder. */
export function folderName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || path;
}

/** Compare paths the way a filesystem does here: separator-agnostic and case-insensitive. */
export function normalizePath(path: string): string {
  return path.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Could this path be a folder somebody *works in*, as opposed to wherever a shell happened to be?
 *
 * Asked of a **discovered** path only, and structural rather than a taste judgement: a filesystem
 * root -- `D:\`, `C:\`, `/` -- has no last segment for {@link folderName} to show, so the row it
 * produces is a blank name over a bare drive letter, and registering a whole volume as a project is
 * never the thing anybody meant. One `claude` run from a drive root is enough to put it in the
 * discovered list forever, and on a working machine that is exactly how it gets there.
 *
 * Nothing beyond roots is filtered, deliberately. A temp directory, a game folder, a home
 * directory: those are all folders work genuinely happened in, and the honest answer to a long list
 * of them is to order it and let the reader reach the rest, not to guess which of somebody else's
 * directories are the serious ones.
 */
export function registrableFolder(path: string): boolean {
  const normalized = normalizePath(path);
  return normalized.length > 0 && normalized.includes("/");
}

/**
 * The folder a session is *in*, for grouping: the repository the daemon resolved its cwd to
 * (`SessionSummary.repoRoot` -- the main checkout, even from a linked worktree), else the cwd itself.
 */
export function sessionFolder(session: Pick<SessionSummary, "cwd" | "repoRoot">): string {
  return session.repoRoot ?? session.cwd;
}

/**
 * Which project a session sits in, when it does not say.
 *
 * Mirrored sessions — the ones picked up from a human's own `claude` or `codex` run — carry no
 * `projectId` at all, and on a working machine they are the majority. Filing them all under "no
 * project" reproduces exactly the flat list this grouping exists to replace, so the project is
 * recovered from the working directory instead.
 *
 * Longest match wins, so a session inside a worktree nested under another project's path lands in
 * the innermost one rather than whichever happened to be listed first.
 */
export function projectIdForCwd(
  cwd: string,
  projects: ProjectInfo[],
  /**
   * The daemon's worktree listing, keyed by project id — **what makes a sibling checkout resolve.**
   *
   * The prefix rule below is right and is not being relaxed: `/work/cadre-sidebar` genuinely is not
   * *inside* `/work/cadre`, and treating it as though it were would also swallow `/work/cadre-fix`
   * belonging to somebody else. What it misses is that the two are the same project for a reason
   * the path cannot express — one was cut from the other — and the daemon already says so. So the
   * worktree's own path is added as a root of its project rather than the prefix test being
   * loosened.
   *
   * Optional and empty by default, which is every caller that predates it: with no listing this
   * behaves exactly as it did, and a project simply keeps only its own directory.
   */
  worktrees: ReadonlyMap<string, WorktreeInfo[]> = new Map(),
): string | undefined {
  return projectRoots(projects, worktrees).match(cwd);
}

/**
 * {@link projectIdForCwd} with every project and worktree root normalized **once**, for a caller
 * that resolves many paths against the same list.
 *
 * `byProject` asks up to three times per session, and each ask used to normalize every project path
 * and every worktree path again — two regexes and a `toLowerCase` per root, per session, per render.
 * On a machine with 1,556 sessions a sidebar recompute spent ten seconds of main thread in it after
 * every reconnect, and nothing else in the window could run meanwhile: opening a conversation in that
 * stretch showed nothing for eighteen seconds. The roots do not change between the sessions of one
 * call, so they are worked out once and the per-session cost is one normalize and a prefix walk.
 *
 * Same answer as before for every input: the roots are visited in the same order (each project, then
 * its worktrees), and the same longest-match rule picks the winner.
 */
export function projectRoots(
  projects: readonly ProjectInfo[],
  worktrees: ReadonlyMap<string, WorktreeInfo[]> = new Map(),
): ProjectRoots {
  const roots: { root: string; id: string }[] = [];
  for (const project of projects) {
    roots.push({ root: normalizePath(project.path), id: project.projectId });
    /*
      Only this machine's projects, which is what `projects` already is. A worktree listing is
      per project id, and ids are minted per machine, so walking the whole map would let another
      machine's project claim a path on this one.
    */
    for (const worktree of worktrees.get(project.projectId) ?? []) {
      roots.push({ root: normalizePath(worktree.path), id: project.projectId });
    }
  }
  const best = (cwd: string, only?: string): string | undefined => {
    const path = normalizePath(cwd);
    let found: { id: string; length: number } | undefined;
    for (const { root, id } of roots) {
      if (only !== undefined && id !== only) continue;
      // A prefix must end at a boundary: `/work/cadre-fix` is not inside `/work/cadre`.
      if (!root || (path !== root && !path.startsWith(`${root}/`))) continue;
      if (!found || root.length > found.length) found = { id, length: root.length };
    }
    return found?.id;
  };
  return { match: (cwd) => best(cwd), matchWithin: (projectId, cwd) => best(cwd, projectId) };
}

/** What {@link projectRoots} answers: the project a path is in, overall or within one project. */
export interface ProjectRoots {
  /** {@link projectIdForCwd} against every root. */
  match(cwd: string): string | undefined;
  /**
   * The same, considering only `projectId`'s own roots: what `projectIdForCwd(cwd, projects.filter(
   * (p) => p.projectId === projectId), worktrees)` answers, without normalizing them again.
   */
  matchWithin(projectId: string, cwd: string): string | undefined;
}

/**
 * Split a machine's sessions by project, in the order the projects were listed, with directories
 * that belong to no registered project after them.
 *
 * Grouping by machine alone put everything under one heading — and with a single local daemon,
 * which is the normal case now, that means *every* session in one flat list. The project is the
 * axis a person actually navigates by.
 */
function byProject(
  sessions: SessionSummary[],
  projects: ProjectInfo[],
  worktrees: ReadonlyMap<string, WorktreeInfo[]>,
  byRepository: boolean,
): ProjectGroup[] {
  if (sessions.length === 0) return [];

  const named = new Map<string, ProjectGroup>();
  for (const project of projects) {
    named.set(project.projectId, {
      key: project.projectId,
      projectId: project.projectId,
      name: project.name,
      sessions: [],
    });
  }

  /** Registered projects first, so the structure someone deliberately set up leads the list. */
  const groups: ProjectGroup[] = [];
  const unregistered: ProjectGroup[] = [];
  /**
   * Sessions belonging to no registered project, keyed by the directory they run in.
   *
   * One shared "no project" bucket was not enough. A machine with nothing registered is the normal
   * state — it is where every machine starts, and where mirrored sessions live permanently — and it
   * put every session back into a single flat list, which is the thing this grouping exists to
   * prevent. The working directory is what a person recognises anyway, so it stands in.
   */
  const byDirectory = new Map<string, ProjectGroup>();

  // Every root normalized once for the whole call, not once per session. See `projectRoots`.
  const allRoots = projectRoots(projects, worktrees);

  for (const session of sessions) {
    // Relay snapshots can arrive before project.list; the org checkout can still match that ID.
    // Locally an absent ID is not a registered folder; fall back to the current path rules.
    if (!byRepository && session.projectId !== undefined && !named.has(session.projectId)) {
      named.set(session.projectId, {
        key: session.projectId,
        projectId: session.projectId,
        name: folderName(session.cwd) || NO_PROJECT,
        sessions: [],
      });
    }
    const declared = session.projectId === undefined ? undefined : named.get(session.projectId);
    /*
      **The repository the daemon says the cwd belongs to comes first** (#914), in the local
      workspace. A linked worktree outside the repository directory is not *inside* any project's
      path, the worktree listing that would otherwise place it is only there once somebody asked for
      it, and one inside some *other* project's directory would be claimed by that project's prefix.
      `repoRoot` is git's own answer to all three.
    */
    const repository = byRepository ? session.repoRoot : undefined;
    const byCwd = allRoots.match(session.cwd);
    /*
      A cwd match whose project does not hold the repository is a directory the worktree happens to
      sit in, not the project it belongs to: the repository's own (inferred) folder is the answer.
    */
    const cwdHoldsRepository = repository === undefined || byCwd === undefined
      || allRoots.matchWithin(byCwd, repository) !== undefined;
    const existing = declared
      ?? (repository === undefined ? undefined : named.get(allRoots.match(repository) ?? ""))
      ?? (cwdHoldsRepository ? named.get(byCwd ?? "") : undefined);
    if (existing) {
      // Pushed on first use so the order follows the sessions, and a project with nothing running
      // does not take up a heading here — the sidebar is where the full project list lives.
      if (existing.sessions.length === 0) groups.push(existing);
      existing.sessions.push(session);
      continue;
    }

    /*
      **The repository, not the directory**, when the daemon could name one (#914). Keyed on the raw
      cwd, every linked worktree -- `<repo>/.claude/worktrees/x`, or a `git worktree add` anywhere
      else -- and every subdirectory somebody ran a session in became a folder of its own, splitting
      one repository into as many "projects" as it had checkouts.
    */
    // Local only: a shared workspace's checkouts are matched by the directory they name, and a
    // checkout *of a worktree* would stop matching anything once its sessions were keyed on the
    // repository instead.
    const folder = byRepository ? sessionFolder(session) : session.cwd;
    const directory = normalizePath(folder);
    let group = byDirectory.get(directory);
    if (!group) {
      group = { key: `cwd:${directory}`, projectId: null, name: folderName(folder) || NO_PROJECT, sessions: [] };
      byDirectory.set(directory, group);
      unregistered.push(group);
    }
    group.sessions.push(session);
  }

  return [...groups, ...unregistered];
}

/**
 * The machine a session is filed under: its own id, except a `local`-stamped session on a roster of
 * one real machine, which is that machine's. See the note in {@link groupSessionsByMachine}; exported
 * so a count over one machine's sessions files them as the list does.
 */
export function filedMachineId(machines: readonly Pick<MachineInfo, "machineId">[], machineId: string): string {
  const sole = machines.length === 1 ? machines[0]?.machineId : undefined;
  return sole !== undefined && sole !== LOCAL_MACHINE_SEED_ID && machineId === LOCAL_MACHINE_SEED_ID ? sole : machineId;
}

export function groupSessionsByMachine(
  machines: MachineInfo[],
  sessions: SessionSummary[],
  projects: ProjectInfo[] = [],
  /** Passed through to {@link projectIdForCwd}; empty by default, which is the old behaviour. */
  worktrees: ReadonlyMap<string, WorktreeInfo[]> = new Map(),
  /**
   * Group sessions by the repository the daemon resolved (`SessionSummary.repoRoot`) rather than
   * the raw cwd -- the local workspace's rule (#914). Off by default and in a shared workspace, where
   * an org checkout names the directory it covers and must keep matching it.
   */
  byRepository = false,
): MachineGroup[] {
  const knownSessions = new Map(machines.map((machine) => [machine.machineId, [] as SessionSummary[]]));
  const unknownSessions = new Map<string, SessionSummary[]>();

  /*
    Sessions an older client spawned on *this* machine, folded into it rather than left off-roster.

    The daemon stamps its own work (the mirror) with the id it states on `daemon.info.result`, but a
    *spawned* session carries whatever `machineId` the client asked with -- `ops.rs` copies
    `command.machine_id` verbatim. Every client built before the row learned its real id asked with
    `"local"`, so a machine that has since adopted a cuid has two spellings of itself scattered
    across its own history, and nothing ever restamps the old ones.

    Without this, adopting the cuid would take the sessions those clients started and file them under
    a synthesized off-roster machine called `local` -- the same defect the adoption exists to remove,
    pointed the other way. It is a strict improvement even so (the mirror is the bulk of the history
    and it groups correctly now), but "strictly better" is not the same as right.

    Gated on the roster holding exactly one machine that is not itself the seed, which is the local
    daemon's shape and only its shape: a relay roster carries the relay's own ids and never `local`,
    and before the first `daemon.info.result` lands the one row *is* the seed, where folding would be
    a no-op anyway. Deliberately not a general alias table -- two machines cannot both be "the local
    one", and guessing which owned a `local`-stamped session would be exactly the mis-attribution
    this file exists to avoid.
  */
  for (const session of sessions) {
    const filedUnder = filedMachineId(machines, session.machineId);
    const group = knownSessions.get(filedUnder);
    if (group) {
      group.push(session);
      continue;
    }

    const unknownGroup = unknownSessions.get(filedUnder) ?? [];
    unknownGroup.push(session);
    unknownSessions.set(filedUnder, unknownGroup);
  }

  const groups = machines.map((machine) => ({ machine, known: true, sessions: knownSessions.get(machine.machineId) ?? [] }));
  const orderedGroups = [...groups.filter((group) => group.machine.online), ...groups.filter((group) => !group.machine.online)];

  // Only the machine's own projects: two machines can hold projects with the same name, and a
  // session must never be filed under another machine's copy.
  const forMachine = (machineId: string) => projects.filter((project) => project.machineId === machineId);

  const withProjects: MachineGroup[] = orderedGroups.map((group) => ({
    ...group,
    projects: byProject(group.sessions, forMachine(group.machine.machineId), worktrees, byRepository),
  }));

  for (const [machineId, machineSessions] of unknownSessions) {
    withProjects.push({
      /*
        Named by its **id**, which is the whole of what is known about it - and is a great deal.
        This used to read "Unknown machine", a placeholder invented one line away from the identity
        it was standing in for: the id is what the permissions dialog is keyed on, what
        `ProjectActions` and `MachineBadge` already fall back to, and what lets somebody with no
        access to a box still say which box a session is running on. "Unknown machine" answered a
        question nobody asked and hid the answer to the one they did.

        `online: false` is a shape obligation, not a statement - see {@link MachineGroup.known}.
      */
      machine: { machineId, name: machineId, online: false, capabilities: [], lastSeenAt: "" },
      known: false,
      sessions: machineSessions,
      projects: byProject(machineSessions, forMachine(machineId), worktrees, byRepository),
    });
  }

  return withProjects;
}
