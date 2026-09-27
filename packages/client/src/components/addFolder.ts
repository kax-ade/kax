import type { OrgProjectNode, ProjectInfo } from "@cadre/protocol";
import { normalizePath } from "./machine-overview.js";
import {
  claimFor, localProjectFolders, localProjectOf, relayHeldClaim, type ClaimSources, type FolderClaim,
} from "./folderClaims.js";

/**
 * Registering a folder, in one place, with the one-folder-one-project rule applied.
 *
 * Three surfaces add a folder -- machine settings, the composer's "Add folder…", and the project
 * dropdown -- and each one bypassing the rule would make it advisory. So they all come here.
 *
 * The rule is design 2026-08-21 §2 D1: a folder belongs to exactly one project, and adding one that
 * another project holds prompts and then *moves* it. What "move" means is narrower than it first
 * looks, and the narrowing is the interesting part -- see {@link addFolder}.
 */

export interface AddFolderRequest {
  machineId: string;
  /** Absolute path on that machine, as the machine spells it. */
  path: string;
  /**
   * The org project to file the folder under, when adding into a relay workspace.
   *
   * Absent in a local context, where the daemon project *is* the project and there is no second
   * entity to file anything under.
   */
  orgProject?: OrgProjectNode;
  /**
   * The **local** project to file the folder under (#914) -- the local workspace's "add folder to
   * project". Ignored when `orgProject` is named: a shared workspace's grouping is its org tree.
   */
  localProject?: LocalProjectTarget;
}

/**
 * A local project, as the add needs it: its root folder's daemon project when that is registered,
 * and its own folder either way -- an inferred entry is a project nobody has registered yet, and
 * adding a folder to it registers it first.
 */
export interface LocalProjectTarget {
  projectId?: string;
  path: string;
}

export type AddFolderOutcome =
  /**
   * Registered. `checkoutId` is present exactly when an org project was named.
   *
   * **`path` is the folder that was actually registered, which is not always the one requested.**
   * `ProjectRegistry::add` stores `detect.root` -- the canonical repo root -- so an add of
   * `<repo>/packages/client` comes back as `<repo>`, and if `<repo>` was already registered it comes
   * back as the project that held it, same `projectId` and all. A caller that assumes it got what it
   * asked for cannot tell that apart from a fresh registration, and reports neither: that is exactly
   * the silent no-op this field exists to let callers describe.
   */
  | { kind: "added"; projectId: string; path: string; checkoutId?: string }
  /** Already filed exactly where the caller asked. Nothing was sent. */
  | { kind: "already"; projectId: string }
  /**
   * A move was needed and the user declined it. No checkout was created and none was deleted, so the
   * folder is filed exactly where it was.
   *
   * **`projectId` is present when the daemon project was registered before the collision surfaced**,
   * which is the relay-refusal path: there the claim check passed, so the machine was told about the
   * folder and only then did the relay say who holds it. That registration is kept rather than undone
   * -- it is the same machine-local bookkeeping a move keeps and re-points (see {@link addFolder}),
   * and it may be a record the user already had. Absent on the snapshot path, where the decision comes
   * before anything is sent.
   */
  | { kind: "cancelled"; projectId?: string };

/** The subset of `Controller` this needs, so tests can supply four functions instead of a store. */
export interface AddFolderController {
  addDaemonProject(
    machineId: string,
    path: string,
    parentProjectId?: string,
  ): Promise<{ projectId: string; path: string; parentProjectId?: string }>;
  createCheckout(
    projectId: string,
    body: { machineId: string; path: string; daemonProjectId?: string },
  ): Promise<{ checkoutId: string }>;
  deleteCheckout(checkoutId: string): Promise<void>;
}

/** Where the machine says a daemon project lives, or `undefined` if this client has no record of it. */
function daemonProjectPath(sources: ClaimSources, projectId: string): string | undefined {
  for (const project of sources.projects) {
    if (project.projectId === projectId) return project.path;
  }
  return undefined;
}

/**
 * Register `path` on `machineId`, moving it off another project first if it is held.
 *
 * **What a "move" moves.** Only the org checkout. The daemon project is machine-local bookkeeping --
 * a path the machine knows how to work in -- and it is what makes the folder usable at all, so it is
 * kept and re-pointed rather than destroyed and recreated. Deleting it would drop the vcs detection
 * and the worktrees hanging off it to buy nothing.
 *
 * **Which collisions are real.** Only org-project ones. In a local context the daemon project *is*
 * the project, so "the same folder in a different local project" is not a state that exists, and
 * adding an already-registered folder is a no-op rather than a conflict. This is why `confirmMove` is
 * never called in a local context, and a caller that renders a confirm dialog will simply never see
 * it there.
 *
 * `confirmMove` is a callback rather than a flag because the answer comes from a dialog: the decision
 * has to be awaited in the middle of the sequence, after the claim is known and before anything is
 * sent.
 *
 * **It can be called twice, and the second call is a different question.** A collision is offered
 * from two places: the claim above, which is a store snapshot and may be stale, and the relay's own
 * `409` when the create it did not predict is refused (#383). The second is not a repeat of the
 * first -- it names a holder the snapshot did not know about -- so it is asked rather than assumed.
 */
export async function addFolder(
  request: AddFolderRequest,
  sources: ClaimSources,
  controller: AddFolderController,
  confirmMove: (claim: FolderClaim) => Promise<boolean>,
): Promise<AddFolderOutcome> {
  const { machineId, path, orgProject, localProject } = request;
  const claim = claimFor(machineId, path, sources);
  if (orgProject === undefined && localProject !== undefined) {
    return addToLocalProject(machineId, path, localProject, claim, sources, controller, confirmMove);
  }

  // Already where it was asked for. For an org target the checkout may still be missing its daemon
  // side -- registered on the relay by someone else, never registered on this machine -- and that is
  // an add rather than a no-op, because without it nothing can be spawned in the folder.
  if (claim.kind === "org" && orgProject !== undefined && claim.project.projectId === orgProject.projectId) {
    if (claim.checkout.daemonProjectId !== null) {
      return { kind: "already", projectId: claim.checkout.daemonProjectId };
    }
    const registered = await controller.addDaemonProject(machineId, path);
    return {
      kind: "added",
      projectId: registered.projectId,
      path: registered.path,
      checkoutId: claim.checkout.checkoutId,
    };
  }
  if (claim.kind === "daemon" && orgProject === undefined) {
    return { kind: "already", projectId: claim.project.projectId };
  }

  // A real collision: another org project holds this folder. Nothing is sent until the user agrees.
  let reuse: { projectId: string; path: string } | undefined;
  if (claim.kind === "org") {
    if (!(await confirmMove(claim))) return { kind: "cancelled" };
    /*
      The daemon project's **own** path, looked up by id, not `claim.checkout.path`.

      A checkout's path is relay metadata -- what somebody asked for -- while the daemon stores the
      root it resolved to, so the two disagree in exactly the case the outcome's `path` exists to
      report. The checkout's own record is the fallback for a daemon project this client has not
      been told about, which is the best available answer and still better than inventing one.
    */
    reuse = claim.checkout.daemonProjectId === null
      ? undefined
      : {
          projectId: claim.checkout.daemonProjectId,
          path: daemonProjectPath(sources, claim.checkout.daemonProjectId) ?? claim.checkout.path,
        };
    await controller.deleteCheckout(claim.checkout.checkoutId);
  } else if (claim.kind === "daemon") {
    // Held only by the machine, with no org record naming it. Adding it to an org project is filing
    // something that was unfiled, not taking it from anyone, so there is nothing to confirm.
    reuse = { projectId: claim.project.projectId, path: claim.project.path };
  }

  // The reused record's own path when nothing was sent, and the daemon's answer when it was. Either
  // way this is the folder that ended up registered rather than the folder that was asked for.
  const registered = reuse ?? (await controller.addDaemonProject(machineId, path));
  const projectId = registered.projectId;
  if (orgProject === undefined) return { kind: "added", projectId, path: registered.path };

  const body = { machineId, path, daemonProjectId: projectId };
  let checkout: { checkoutId: string };
  try {
    checkout = await controller.createCheckout(orgProject.projectId, body);
  } catch (err) {
    /*
      The second confirm-and-move path (#383): the claim above said this folder was free, and the
      relay disagreed.

      The same offer as the one above and deliberately the same dialog, because it is the same
      decision -- but it arrives from the other direction. There the snapshot named a holder before
      anything was sent; here the user has already committed to the add, the daemon project is
      registered, and the collision is the relay's refusal to write the checkout beside it. Only the
      relay can answer this one: the snapshot is exactly what was wrong.

      Reachable *after* a snapshot-planned move too, and asked again when it is. That is a different
      holder -- someone took the folder between the delete and the create -- so the answer to the
      first question does not carry over to it.
    */
    const held = relayHeldClaim(err);
    // Not a collision, or one the relay would not attribute: either way there is nothing to offer,
    // and the refusal is the answer. It carries the relay's own sentence now (#394).
    if (held === undefined) throw err;
    /*
      **The holder is the project being added to**, which is a collision only in the index.

      The relay's unique index is `(daemonProjectId, workspaceId)`, so a checkout of this folder
      under the *target itself* refuses this insert exactly as a rival project's would. The snapshot
      missed it -- somebody else filed it, or the tree is stale -- and the folder is therefore
      already where it was asked to be. Confirming would offer to move a folder out of the project
      it is being added to, and agreeing would delete the checkout that satisfies the request. So
      the existing checkout is the answer, and nothing is sent. Found by review.
    */
    if (held.projectId === orgProject.projectId) {
      return { kind: "added", projectId, path: registered.path, checkoutId: held.checkoutId };
    }
    if (!(await confirmMove(held))) return { kind: "cancelled", projectId };
    /*
      Delete then create, with no transaction across the pair -- so a create that fails after the
      delete succeeded leaves the folder filed nowhere. The same window the snapshot path above has
      had since it shipped, and for the same reason: the relay offers no atomic move, and a
      compensating re-create would need write access to a project the caller may not manage. The
      refusal reaches the caller, whose retry is what closes it.
    */
    await controller.deleteCheckout(held.checkoutId);
    /*
      Once, and never in a loop. A second 409 after the holder was deleted is a live competitor
      rather than a stale snapshot, and retrying would be two clients deleting each other's
      checkouts for as long as both keep trying. The refusal goes to the caller instead.
    */
    checkout = await controller.createCheckout(orgProject.projectId, body);
  }
  return { kind: "added", projectId, path: registered.path, checkoutId: checkout.checkoutId };
}

/**
 * The local arm of {@link addFolder}: file `path` under `target`, **moving** it if another local
 * project holds it (#914).
 *
 * The rule is the one a shared workspace applies -- a folder belongs to one project per workspace --
 * and so is its enforcement: the daemon's registry is the single writer of a folder's filing, the
 * way the relay's unique index is for a checkout, so this only decides what to *ask* first.
 *
 * **What is confirmed.** A move out of a project that still has other folders, through the same
 * `confirmMove` a shared workspace uses. A folder that is its own project and holds nothing else is
 * the project the local workspace made for it automatically; moving it deletes that emptied project,
 * which is the whole point of the gesture, so it is not a question worth a dialog.
 */
async function addToLocalProject(
  machineId: string,
  path: string,
  target: LocalProjectTarget,
  claim: FolderClaim,
  sources: ClaimSources,
  controller: AddFolderController,
  confirmMove: (claim: FolderClaim) => Promise<boolean>,
): Promise<AddFolderOutcome> {
  if (normalizePath(path) === normalizePath(target.path) && target.projectId !== undefined) {
    return { kind: "already", projectId: target.projectId };
  }
  const projects = [...sources.projects];
  const isTarget = (root: ProjectInfo): boolean => target.projectId !== undefined
    ? root.projectId === target.projectId
    : normalizePath(root.path) === normalizePath(target.path);
  if (claim.kind === "daemon") {
    const holder = localProjectOf(claim.project, projects);
    if (isTarget(holder)) return { kind: "already", projectId: claim.project.projectId };
    if (localProjectFolders(holder, projects).length > 1) {
      if (!(await confirmMove({ kind: "daemon", project: holder }))) return { kind: "cancelled" };
    }
  } else if (claim.kind === "free") {
    /*
      **A folder inside a registered one** -- Browse to `<repo>/src`, or to a worktree inside the
      repository. The daemon registers a repository at its root, so this add will very likely land on
      the registered folder and move *it*; asked about here, by containment, so a project that keeps
      other folders is not emptied of its root without the question a shared workspace asks.

      Only ever a reason to ask, never to answer "already": the path might be a repository of its own
      nested inside a plain folder, which the daemon would register separately.
    */
    const container = containingFolder(machineId, path, projects);
    if (container !== undefined) {
      const holder = localProjectOf(container, projects);
      if (!isTarget(holder) && localProjectFolders(holder, projects).length > 1) {
        if (!(await confirmMove({ kind: "daemon", project: holder }))) return { kind: "cancelled" };
      }
    }
  }
  // An inferred project has no record yet: registering its folder is what makes it one.
  const parentProjectId = target.projectId ?? (await controller.addDaemonProject(machineId, target.path)).projectId;
  const registered = await controller.addDaemonProject(machineId, path, parentProjectId);
  /*
    **Did the daemon file it?** It answers with the folder's own record, which names the project it
    is filed under -- or *is* that project, when the path resolved to the target's own folder. A
    daemon older than the field drops what it does not know and registers the folder as a project
    of its own, and reporting that as success is the silent no-op this check exists to prevent.
  */
  if (registered.projectId !== parentProjectId && registered.parentProjectId !== parentProjectId) {
    throw new Error("this machine's CADRE daemon is too old to add folders to a project — update CADRE on it");
  }
  return { kind: "added", projectId: registered.projectId, path: registered.path };
}

/** The innermost registered folder on `machineId` containing `path` (but not equal to it). */
function containingFolder(machineId: string, path: string, projects: readonly ProjectInfo[]): ProjectInfo | undefined {
  const target = normalizePath(path);
  let best: ProjectInfo | undefined;
  for (const project of projects) {
    if (project.machineId !== machineId) continue;
    const root = normalizePath(project.path);
    if (!root || !target.startsWith(`${root}/`)) continue;
    if (best === undefined || root.length > normalizePath(best.path).length) best = project;
  }
  return best;
}
