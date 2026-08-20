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
 * **This is not an invariant, and callers must not treat it as one.** The relay has no unique index
 * on `ProjectCheckout(machineId, path)` and `ProjectRegistry::add` never scans for an existing path,
 * so the rule holds only over claims this viewer can see. Two clients registering one path at once,
 * or a claim inside a workspace the viewer cannot read, still produces a duplicate. What this buys
 * is that the *common* case -- one person, one folder, two projects -- is caught and offered as a
 * move rather than silently creating the second claim.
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
