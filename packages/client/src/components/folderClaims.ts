import type { OrgCheckoutInfo, OrgProjectNode, OrgTree, ProjectInfo } from "@kax/protocol";
import { RelayOrgError } from "../relay/orgError.js";
import { normalizePath } from "./machine-overview.js";

/**
 * Who already owns a folder.
 *
 * A folder belongs to exactly one project (design 2026-08-21 §2 D1), and this module is the one
 * place that answers *which*. It is pure and takes its sources as arguments rather than reading the
 * store, because the same question is asked from three places -- machine settings, the composer's
 * "Add folder…", and the project dropdown -- and a hook would make two of them re-render for an
 * answer they only need inside a click handler.
 *
 * **This is not where the rule is enforced, and callers must not rely on it as if it were.**
 *
 * The daemon enforces it, in `ProjectRegistry::add`, and that is the right place: one daemon owns one
 * machine's registry (`daemon.lock` is a one-daemon-per-state-dir guard), so a check there has a
 * single writer and admits no race. `project.add` is idempotent per folder as a result -- a path
 * already registered is answered with the project that holds it.
 *
 * What this module is for is the *decision* the daemon cannot make: which project a folder should
 * belong to when an **org project** already holds it. Those rows live in the relay's database and
 * any client can write them, so a check here has no single writer and cannot be the enforcement.
 *
 * **The relay now enforces it too** (#368). `ProjectCheckout` carries a partial unique index on
 * `daemonProjectId`, which -- given the daemon's per-`(machine, path)` guarantee -- is a unique
 * proxy for "this folder on this machine", so the constraint is narrower than anything path-shaped.
 * Two clients racing therefore no longer both win: the loser gets `409 folder already checked out`,
 * carrying the holding project and its checkout id. {@link relayHeldClaim} reads that answer, and
 * `addFolder` turns it into the same confirm-and-move offer the snapshot produces (#383).
 *
 * **So why keep the snapshot check, now that the relay is authoritative?** Because the two answer
 * different questions and only one of them can be asked before the fact. The snapshot is the only
 * thing that can offer the move *before* anything is sent -- it can see the holder's `checkout` row
 * and the daemon project underneath it, so declining leaves the machine untouched -- while the
 * relay's answer arrives after the daemon project has been registered and costs a round trip to
 * get. The relay is the authority; this is the fast path, and it is allowed to be wrong. It cannot
 * be a *second* source of truth, because it never gets the last word: when the two disagree the
 * relay refuses and its answer replaces this one.
 *
 * Reading a stale snapshot here therefore costs a round trip and a later dialog, not a duplicate
 * project and no longer a silent failure.
 */
export type FolderClaim =
  | { kind: "free" }
  /** Registered on the machine, with no org record naming it. The local-context case. */
  | { kind: "daemon"; project: ProjectInfo }
  /**
   * Claimed by an org project. Reported in preference to a daemon claim over the same path, because
   * the checkout is the stronger statement: it says which *project* the folder belongs to, where the
   * daemon record only says the machine knows about it.
   */
  | { kind: "org"; project: OrgProjectNode; checkout: OrgCheckoutInfo }
  /**
   * Claimed by an org project, **as the relay itself said so** when it refused a create.
   *
   * `claimFor` never returns this one: it comes from a `409 folder already checked out`, not from a
   * snapshot, and it carries only what that refusal carried -- no project node, no checkout row, and
   * a name that may be missing. See {@link relayHeldClaim}.
   *
   * A separate variant rather than a synthesized `org` claim, because the difference is load-bearing:
   * an `org` claim can be *acted* on locally (its `checkout.daemonProjectId` is what a move re-points)
   * and this one can only be confirmed and deleted by id.
   */
  | { kind: "relay"; projectId: string; projectName: string | undefined; checkoutId: string };

/**
 * The `relay` variant on its own, so a caller that has one may read `checkoutId` without narrowing.
 *
 * Derived rather than declared separately: the union above stays the one place a claim is described.
 */
export type RelayHeldClaim = Extract<FolderClaim, { kind: "relay" }>;

export interface ClaimSources {
  /** Every daemon project the client knows, across machines. Filtered by `machineId` here. */
  projects: Iterable<ProjectInfo>;
  /** The relay tree, when there is one. */
  org: OrgTree | undefined;
  /**
   * The active workspace, which scopes the org search.
   *
   * The search used to span every workspace deliberately, because the relay's index was global: one
   * folder, one project, anywhere on the relay. Migration 00008 narrowed that to one workspace -- a
   * directory can serve two workspaces and belong to one project inside each -- so a checkout in
   * another workspace is no longer a competing claim, and offering to *move* the folder out of it
   * would be offering to undo something the schema now permits.
   *
   * Omitted means "scope unknown", and then every workspace is searched. That is the safe direction:
   * a caller that cannot say which workspace it is in must not be told a folder is free on the
   * strength of not having looked.
   */
  workspaceId?: string | undefined;
}

/**
 * Which project already claims `path` on `machineId`, **within a workspace**.
 *
 * Scoped to one machine by construction: the same absolute path on two machines is two unrelated
 * folders, and a rule that conflated them would refuse to register `/home/me/app` on a second box.
 *
 * Scoped to one *workspace* by `sources.workspaceId` -- see the note there for why that reversed.
 */
export function claimFor(machineId: string, path: string, sources: ClaimSources): FolderClaim {
  const target = normalizePath(path);
  if (sources.org !== undefined) {
    const workspaces = sources.workspaceId === undefined
      ? sources.org.workspaces
      : sources.org.workspaces.filter((workspace) => workspace.workspaceId === sources.workspaceId);
    for (const workspace of workspaces) {
      for (const project of workspace.projects) {
        for (const checkout of project.checkouts) {
          if (checkout.machineId === machineId && normalizePath(checkout.path) === target) {
            return { kind: "org", project, checkout };
          }
        }
      }
    }
  }
  for (const project of sources.projects) {
    if (project.machineId === machineId && normalizePath(project.path) === target) {
      return { kind: "daemon", project };
    }
  }
  return { kind: "free" };
}

/**
 * The **local** project a daemon folder is in (#914): the project the daemon filed it under, else
 * the folder itself, which is its own project until somebody adds it to another.
 *
 * A parent this client has not been told about files nothing -- the same reading the chat list
 * gives it (`buildChatListModel`), so the two cannot disagree about who holds a folder.
 */
export function localProjectOf(project: ProjectInfo, projects: Iterable<ProjectInfo>): ProjectInfo {
  if (project.parentProjectId === undefined) return project;
  for (const candidate of projects) {
    if (candidate.projectId === project.parentProjectId && candidate.machineId === project.machineId) return candidate;
  }
  return project;
}

/** Every folder of the local project rooted at `root`, `root` itself first. */
export function localProjectFolders(root: ProjectInfo, projects: Iterable<ProjectInfo>): ProjectInfo[] {
  const all = [...projects];
  return [root, ...all.filter((p) => p.projectId !== root.projectId && localProjectOf(p, all).projectId === root.projectId)];
}

/**
 * The id of the project holding a claim, for comparison against the project a caller is adding to.
 *
 * `undefined` for a free folder. Note the two ids live in different spaces -- an org `projectId` is
 * minted by the relay and a daemon `projectId` by the machine -- so a caller comparing them must
 * know which kind it holds. That is why this returns the id alone and not a "same project?"
 * predicate: only the call site knows which space its own id is in.
 */
export function claimProjectId(claim: FolderClaim): string | undefined {
  if (claim.kind === "org") return claim.project.projectId;
  if (claim.kind === "daemon") return claim.project.projectId;
  if (claim.kind === "relay") return claim.projectId;
  return undefined;
}

/**
 * What to call the claiming project in a confirm dialog. `undefined` when nothing claims it.
 *
 * Also `undefined` for a `relay` claim the refusal did not name, which is not the same thing and is
 * not an error either -- see {@link relayHeldClaim}. The dialog names the holder generically there;
 * a caller must not read the absence as "nothing holds it".
 */
export function claimProjectName(claim: FolderClaim): string | undefined {
  if (claim.kind === "org") return claim.project.name;
  if (claim.kind === "daemon") return claim.project.name;
  if (claim.kind === "relay") return claim.projectName;
  return undefined;
}

/** A body member, or `undefined` for anything that is not a usable string. A body is not a promise. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The holder named by a refused create, or `undefined` if this refusal names none.
 *
 * The relay's half of the one-folder-one-project rule, made actionable. `POST /checkouts` answers
 * **409** with `projectId`, `projectName` and `checkoutId` for exactly this purpose (#379): they are
 * what an offer to move the folder needs, so that a collision the snapshot missed costs a dialog
 * rather than a round trip and an opaque failure (#383).
 *
 * **`checkoutId` and `projectId` are what decide, and the name is not.** Without a checkout id there
 * is nothing to delete, so there is no move to offer and a confirm would be a dialog whose
 * affirmative cannot act. Without a project id the holder cannot be *attributed*, and the one thing
 * attribution settles is whether the holder is the project the caller is adding to -- in which case
 * the folder is already filed and deleting the "holder" would delete the answer. A name is another
 * matter: its absence costs the dialog a proper noun and nothing else (see {@link claimProjectName}),
 * and the issue that asked for this is explicit that it must not be read as an error.
 *
 * The relay writes all three together -- `CheckoutHeldError.Named()` gates them as one -- so in
 * practice the unnamed shape is the race: the holder was deleted or re-pointed between the insert
 * skipping and the relay reading it back. Each field is still read on its own, because a parsed body
 * is not a promise and a body that half-arrives must not be half-believed.
 *
 * Keyed on `status === 409` rather than on the relay's sentence, so a wording change cannot silently
 * turn this off. Another 409 on the route would be read as a held folder, carry neither id, and
 * therefore be reported as itself -- which is the same answer as not recognising it at all.
 */
export function relayHeldClaim(err: unknown): RelayHeldClaim | undefined {
  if (!(err instanceof RelayOrgError) || err.status !== 409) return undefined;
  const checkoutId = text(err.body.checkoutId);
  const projectId = text(err.body.projectId);
  if (checkoutId === undefined || projectId === undefined) return undefined;
  return { kind: "relay", projectId, projectName: text(err.body.projectName), checkoutId };
}
