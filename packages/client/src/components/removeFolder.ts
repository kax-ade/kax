import type { OrgProjectNode } from "@cadre/protocol";
import { normalizePath } from "./machine-overview.js";

/**
 * Removing a folder from a machine, on **both** sides of the split.
 *
 * `project.remove` is a daemon command: it unregisters the directory on the machine that holds it. In
 * a relay workspace that is only half the record. The org project keeps a *checkout* row naming
 * `(machineId, path)`, and that row is what `candidatePaths` reads — so a folder removed from a
 * machine left the sidebar still drawing a host row for it, with no sessions and no project, named by
 * whatever the roster could tell it. On a machine that is not in the roster that name is the raw
 * machine id, which is how this was reported: a row reading `cmt9n1b3b0009a1aomsxfr570` for a folder
 * the user had already removed.
 *
 * The mirror image of {@link addFolder}, and deliberately so: adding into a relay workspace writes a
 * daemon project *and* a checkout, so removing has to retract both or the two records disagree.
 * `addFolder` already deletes a checkout when a folder **moves** between projects
 * (`deleteCheckout(claim.checkout.checkoutId)`), so the capability was there and only the removal
 * path never used it.
 *
 * ## Order: the daemon first, the relay second
 *
 * The daemon's answer is the one the user is waiting on — the row they clicked disappears when it
 * lands — and it is the one that can refuse for a reason worth surfacing (an unwritable machine, a
 * project id the machine does not hold). The checkout is bookkeeping behind it: if the relay call
 * fails the folder really is gone from the machine, so undoing the removal to keep the two in step
 * would be the wrong repair. A left-behind checkout is the state this function exists to clean up,
 * and it is cleaned up on the next removal of the same folder or by hand.
 */

/** The subset of `Controller` this needs, so a test supplies two functions rather than a store. */
export interface RemoveFolderController {
  removeProject(projectId: string): void;
  deleteCheckout(checkoutId: string): Promise<void>;
}

export type RemoveFolderRequest = {
  machineId: string;
  /** The daemon project being removed. */
  projectId: string;
  /** Its path on that machine, for matching a checkout that never resolved a `daemonProjectId`. */
  path: string;
  /**
   * The org project the folder is filed under, when there is one.
   *
   * Absent in a local context, where the daemon project *is* the project and there is no second
   * record to retract — which is also why this returns `checkoutId: undefined` there rather than
   * treating it as a failure.
   */
  orgProject?: OrgProjectNode;
};

export type RemoveFolderOutcome = {
  /** The checkout that was retracted, when one matched. */
  checkoutId?: string;
};

/**
 * The org checkout that stands for this daemon project on this machine, if any.
 *
 * Matched on `daemonProjectId` **first**, because that is the precise link — the relay recorded which
 * daemon project the checkout resolved to — and on the normalized path only as a fallback, for a
 * checkout created while the machine was offline or before it reported its projects. `indexOrg`'s own
 * comment describes that state: "a checkout whose machine has not registered the directory yet
 * resolves to no daemon project", so it is an ordinary record rather than a corrupt one.
 *
 * **Scoped to the machine in both arms.** Two machines can hold checkouts of one project at the same
 * path — that is the normal shape of an org project — and matching on path alone would retract
 * somebody else's row.
 */
export function checkoutToRetract(
  request: RemoveFolderRequest,
): string | undefined {
  const checkouts = request.orgProject?.checkouts ?? [];
  const mine = checkouts.filter((checkout) => checkout.machineId === request.machineId);
  const linked = mine.find((checkout) => checkout.daemonProjectId === request.projectId);
  if (linked) return linked.checkoutId;
  const wanted = normalizePath(request.path);
  // An empty path matches nothing rather than everything: `normalizePath("")` is `""`, and a
  // checkout whose own path normalized to the same would otherwise be retracted by a request that
  // named no folder at all.
  if (!wanted) return undefined;
  return mine.find((checkout) => normalizePath(checkout.path) === wanted)?.checkoutId;
}

/**
 * Unregister the folder on its machine, and retract the org checkout that stood for it.
 *
 * Throws only what `deleteCheckout` throws, and only after the daemon command has been sent — see
 * the note on ordering above.
 */
export async function removeFolder(
  request: RemoveFolderRequest,
  controller: RemoveFolderController,
): Promise<RemoveFolderOutcome> {
  controller.removeProject(request.projectId);
  const checkoutId = checkoutToRetract(request);
  if (checkoutId === undefined) return {};
  await controller.deleteCheckout(checkoutId);
  return { checkoutId };
}
