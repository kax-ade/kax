/**
 * Where the workspace's roots come from: **the selected project's worktrees**,
 * not open sessions and not every project at once.
 *
 * The roots are the workspace's *scope*: which folders the window says it is on,
 * what quick open and the path breadcrumbs range over, and what a file's label
 * is resolved against. They are **not** the whole of what can be opened - a
 * session's cwd is made readable whether or not it becomes a folder
 * (`services.ts`, `desiredFolders`), so scoping fewer folders than we can read
 * is deliberate. These roots used to feed a file tree as well, which is what the
 * reasoning below is phrased against; that tree is deleted (`views.tsx`), and
 * every rule survived it, because a root nobody can browse to still decides what
 * the window is scoped to.
 *
 * ## Why not session cwds
 *
 * Deriving one root per distinct `(machine, session cwd)` was never designed -
 * it is what fell out of the cutover, and it has three consequences a user
 * feels. The root set **churns with agent activity**: a session starts and a root
 * appears, it ends and the root goes. A project with several worktrees shows as
 * **flat siblings with near-identical names** and nothing saying they are one
 * project. And the **primary checkout is missing entirely** whenever nothing
 * happens to be running in it.
 *
 * Projects and worktrees are the durable structure: the user registered the
 * project, the daemon enumerates its worktrees, and neither moves because an
 * agent finished a turn.
 *
 * ## Why one project and not all of them
 *
 * The window is scoped to a single project - the `ProjectSwitcher` selects it and
 * the chat list is filtered by it - so a root set holding every registered
 * project's checkouts is scoping the window to four other projects the user did
 * not ask about, next to a conversation list that shows one. `explorerScope`
 * narrows the store to the selected entry *by reusing the chat list's own
 * resolution* (`buildChatListModel`), rather than re-deriving "the current
 * project" here: two answers to that question would drift, and the drift would
 * read as the workbench and the chat list disagreeing about which project the
 * window is on.
 *
 * ## Why the label carries the project name
 *
 * VS Code's roots are flat - a workspace folder cannot contain another - and
 * CADRE's worktrees live under `~/.cadre/worktrees`, *outside* the project
 * directory, so "the project folder with its worktrees inside it" is not a shape
 * a workspace can express. What it does offer is a folder **name** independent
 * of the path (`IWorkspaceFolderCreationData.name`), so the relationship is
 * carried in the label instead: `cadre (main)`, `cadre (feat/sidebar)`. Flat
 * siblings, but legible ones - and the label is still what quick open and the
 * editor's own path breadcrumbs say a file belongs to.
 *
 * ## The session that belongs to no project
 *
 * A session whose cwd is under no project root gets a root of its own, named
 * after its directory. That is the deliberate choice between two imperfect
 * options: an extra root is explainable ("something is running here"), whereas
 * silently having no root means the files of a session the user is looking at
 * cannot be opened at all, and nothing on screen says why. It is also the normal
 * state of a machine with nothing registered - sessions discovered on disk - so
 * the alternative would be an unusable workbench for a large share of users.
 *
 * That still holds under scoping, because such a directory **is** a selectable
 * entry: the switcher lists it (marked `unregistered`), and selecting it makes it
 * the root. What changed is only that it is no longer scoped *beside* another
 * project's checkouts.
 *
 * Nesting is resolved by shallowest-first: a session inside a directory that is
 * already a root (project or otherwise) adds nothing.
 *
 * Pure, and free of VS Code imports on purpose: this is the part with rules in
 * it, so it is the part that is unit-tested. `services.ts` only registers and
 * reconciles what this returns.
 */

import { usesWindowsPaths, type ProjectInfo, type WorktreeInfo } from "@cadre/protocol";
import type { ChatListModel } from "../components/session-list.js";
import { isUnderRoot, normalize } from "../fs/sandbox.js";
import type { MachinePathStyles } from "./hostPlatform.js";

/** One Explorer root: where it is, and what it is called. */
export interface WorkspaceRootSpec {
  machineId: string;
  /** Absolute, normalized (forward slashes, no `.`/`..` segments). */
  path: string;
  /** The folder name the Explorer shows - `project (ref)` for a worktree. */
  label: string;
}

/** The bit of a session this module needs. */
export interface RootSession {
  cwd: string;
  machineId: string;
}

export interface ExplorerRootsInput {
  projects: readonly ProjectInfo[];
  /** Keyed by `projectId`, exactly as the store holds it. */
  worktrees: ReadonlyMap<string, readonly WorktreeInfo[]>;
  sessions: readonly RootSession[];
  /**
   * What to call each machine, for the one thing a label cannot leave out.
   *
   * A project checked out on two machines produces two roots with the *same*
   * name - `cadre (main)` twice - and multi-machine is CADRE's normal case, not
   * an edge one. So a label that would otherwise be ambiguous is qualified with
   * the machine, and only then: a single-machine user never sees machine names
   * they did not ask for. Missing from the map means the id stands in, which is
   * still an answer.
   */
  machineNames?: ReadonlyMap<string, string>;
  /**
   * How each machine spells its paths, so deduplication folds case exactly where
   * that machine does. Windows only, matching `fsProvider`'s single case-folding
   * policy: folding everywhere would merge `/work/Foo` and `/work/foo` - two
   * different checkouts on a case-sensitive filesystem - into one root, and the
   * second tree would simply never appear.
   *
   * **Per machine, not per client.** This used to be one boolean read off the UI
   * host's OS, stated as a known approximation because the flag "is not in the
   * store". It is now (`MachineInfo.pathStyle`), so the approximation is gone: a
   * Windows client no longer merges two case-differing roots on a Linux machine,
   * and a Linux client no longer keeps `C:/Work` and `C:/work` apart on a Windows
   * one. A machine that has not said falls back to the path's own shape, never to
   * the client's platform (#33).
   */
  pathStyles?: MachinePathStyles;
}

/** The store, narrowed to the one project entry the window is scoped to. */
export interface ExplorerScope {
  /** Every daemon-side checkout the selected entry stands for. Empty unless it is a project. */
  projects: ProjectInfo[];
  /** The selected entry's sessions - the only ones allowed to contribute a root. */
  sessions: RootSession[];
}

/**
 * What `explorerRoots` may see, given which project the window is on.
 *
 * The selection is not resolved here: it is `buildChatListModel`'s, taken whole.
 * `model.active` is the entry the switcher shows (with its own fallback applied
 * when the persisted key names nothing), `active.checkouts` are the daemon
 * projects that entry stands for - one per machine when a relay tree says a
 * project is checked out on several - and `model.hosts` is already exactly that
 * entry's sessions, grouped by host. Reading the model rather than re-deriving
 * any of it is what keeps the tree and the chat list on the same project.
 *
 * The three entry kinds fall out of that without a special case each:
 *
 * - a **registered** project contributes its checkouts, so the roots are its
 *   worktrees (and its sessions add nothing, being inside them);
 * - an **inferred** `cwd:` directory has no checkout to contribute, so its
 *   sessions are the only source and the directory becomes the root - which is
 *   the pre-scoping behaviour for exactly the entry it belonged to;
 * - **"Not in project"** contributes neither: its sessions have no usable cwd by
 *   construction, which is what put them there, so the tree is empty and honest
 *   rather than showing some other project's files under a heading that says
 *   these sessions are in none.
 */
export function explorerScope(model: ChatListModel): ExplorerScope {
  return {
    projects: (model.active?.checkouts ?? []).map((checkout) => checkout.project),
    sessions: model.hosts.flatMap((host) =>
      host.sessions.map((session) => ({ cwd: session.cwd, machineId: session.machineId })),
    ),
  };
}

/**
 * The Explorer's roots, in the order they should appear.
 *
 * Projects first (by name, then machine), each contributing its worktrees with
 * the primary one leading; then the session directories no project claims, from
 * shallowest to deepest so a nested session folds into its parent rather than
 * appearing beside it.
 */
export function explorerRoots(input: ExplorerRootsInput): WorkspaceRootSpec[] {
  const styleFor = input.pathStyles ?? (() => undefined);
  const fold = (machineId: string, value: string) =>
    usesWindowsPaths(styleFor(machineId), value) ? value.toLowerCase() : value;
  // The machine id folds unconditionally: it becomes a URI authority, which
  // `URI.toString()` lower-cases, so two ids differing only in case are one
  // machine by construction (see `fsProvider.toAuthority`).
  const seen = new Set<string>();
  const roots: WorkspaceRootSpec[] = [];

  function add(machineId: string, rawPath: string, label: string): void {
    if (!machineId || !rawPath) return;
    const path = normalize(rawPath);
    if (!path) return;
    const key = `${machineId.toLowerCase()}|${fold(machineId, path)}`;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ machineId, path, label });
  }

  for (const project of [...input.projects].sort(byProject)) {
    const worktrees = [...(input.worktrees.get(project.projectId) ?? [])].sort(byWorktree);
    if (worktrees.length === 0) {
      // No worktree list yet (it arrives on its own message), or a VCS with no
      // isolation at all. The project's own directory is the root, under its
      // plain name; the label gains its `(ref)` when the list lands.
      add(project.machineId, project.path, project.name);
      continue;
    }
    for (const worktree of worktrees) {
      add(project.machineId, worktree.path, `${project.name} (${worktree.ref})`);
    }
  }

  const loose = input.sessions
    .filter((session) => session.cwd && session.machineId)
    .map((session) => ({ machineId: session.machineId, path: normalize(session.cwd) }))
    .filter((session) => session.path)
    // Shallowest first, so a session in a subdirectory of another session's cwd
    // is absorbed by it instead of adding a second, nested-looking root.
    .sort((a, b) => fold(a.machineId, a.path).localeCompare(fold(b.machineId, b.path)));

  for (const session of loose) {
    const covered = roots.some(
      (root) =>
        root.machineId.toLowerCase() === session.machineId.toLowerCase() &&
        // Folded by the *session's* machine, which the guard above has already established is the
        // same machine as the root's - so one style covers both sides of the comparison.
        isUnderRoot(fold(session.machineId, root.path), fold(session.machineId, session.path)),
    );
    if (covered) continue;
    add(session.machineId, session.path, basename(session.path));
  }

  return disambiguate(roots, input.machineNames);
}

/**
 * Qualify any label that more than one root would answer to.
 *
 * Only the ambiguous ones: a label is the whole point of this design, and
 * appending a machine to every root would spend it on a distinction most users
 * do not have.
 */
function disambiguate(
  roots: WorkspaceRootSpec[],
  machineNames: ReadonlyMap<string, string> | undefined,
): WorkspaceRootSpec[] {
  const counts = new Map<string, number>();
  for (const root of roots) counts.set(root.label, (counts.get(root.label) ?? 0) + 1);
  if ([...counts.values()].every((count) => count === 1)) return roots;
  return roots.map((root) =>
    (counts.get(root.label) ?? 0) > 1
      ? { ...root, label: `${root.label} · ${machineNames?.get(root.machineId) ?? root.machineId}` }
      : root,
  );
}

/** The last path segment - what a directory with no project to name it is called. */
export function basename(path: string): string {
  const normalized = normalize(path);
  const trimmed = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  const cut = trimmed.lastIndexOf("/");
  return (cut === -1 ? trimmed : trimmed.slice(cut + 1)) || trimmed || path;
}

/**
 * The order projects are visited in, exported so anything deriving a *parallel*
 * view of the same roots (`fileDecorations.worktreeFileDecorations`) visits them
 * the same way. Both resolve a duplicate `(machine, path)` by keeping the first,
 * and "the first" only means the same thing in both if the walk does.
 */
export function byProject(a: ProjectInfo, b: ProjectInfo): number {
  return (
    compare(a.name, b.name) ||
    compare(a.machineId, b.machineId) ||
    compare(a.projectId, b.projectId)
  );
}

/** Primary first - the checkout the user thinks of as "the project" - then by ref. */
function byWorktree(a: WorktreeInfo, b: WorktreeInfo): number {
  if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
  return compare(a.ref, b.ref) || compare(a.worktreeId, b.worktreeId);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
