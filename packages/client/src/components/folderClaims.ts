import type { OrgCheckoutInfo, OrgProjectNode, OrgTree, ProjectInfo } from "@cadre/protocol";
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
 * carrying the holding project and its checkout id when it is in the same workspace. Nothing here
 * reads that answer yet -- `relay/org.ts` discards response bodies -- so a lost race still surfaces
 * as a failed create rather than as a second confirm-and-move offer.
 *
 * Reading a stale snapshot here therefore costs a missed confirm dialog, not a duplicate project.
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
  | { kind: "org"; project: OrgProjectNode; checkout: OrgCheckoutInfo };

export interface ClaimSources {
  /** Every daemon project the client knows, across machines. Filtered by `machineId` here. */
  projects: Iterable<ProjectInfo>;
  /** The relay tree, when there is one. Searched across *all* workspaces, not just the active one. */
  org: OrgTree | undefined;
}

/**
 * Which project already claims `path` on `machineId`.
 *
 * Scoped to one machine by construction: the same absolute path on two machines is two unrelated
 * folders, and a rule that conflated them would refuse to register `/home/me/app` on a second box.
 *
 * The org search deliberately spans every workspace in the tree, including ones that are not
 * active. Scoping it to the active workspace would report `free` for a folder another workspace
 * holds, which is precisely the duplicate this exists to catch.
 */
export function claimFor(machineId: string, path: string, sources: ClaimSources): FolderClaim {
  const target = normalizePath(path);
  if (sources.org !== undefined) {
    for (const workspace of sources.org.workspaces) {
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
  return undefined;
}

/** What to call the claiming project in a confirm dialog. `undefined` when nothing claims it. */
export function claimProjectName(claim: FolderClaim): string | undefined {
  if (claim.kind === "org") return claim.project.name;
  if (claim.kind === "daemon") return claim.project.name;
  return undefined;
}
