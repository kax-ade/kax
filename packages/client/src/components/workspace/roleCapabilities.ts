/**
 * What a workspace role may do, as a list of catalog slugs.
 *
 * # Why slugs rather than sentences
 *
 * The function returns keys under `workspace.roles.*` and the page translates them. A function that
 * returned English would either need the `t` it cannot have (it is pure, and table-tested for that
 * reason) or would hand the page a string it must not translate - and the whole point of splitting
 * the capabilities into clauses is that a translator can reorder them.
 *
 * # Why it is derived from one predicate
 *
 * The manage list is gated on {@link roleCanManage}, which is the client's mirror of
 * `org.CanManage` (`services/api/internal/org/lattice.go`). This file must not grow a second opinion
 * about which roles manage: the text here is a *promise to the user about what the relay will
 * allow*, so the moment it disagrees with the predicate that gates the buttons, one of the two is
 * lying and the user cannot tell which.
 *
 * # Why no role here claims anything about machines
 *
 * Machine reach is a different lattice with a different owner. `permission_routes.go` gates the
 * whole machine-permission surface on `ownerOnly` - the **machine's** owner, `machine.OwnerUserID` -
 * and says in as many words that a workspace admin is not sufficient, because a permission on that
 * plane is what lets somebody run commands on a host. A workspace owner is not automatically a
 * machine owner either. So "manage machines" was a promise the relay would have broken, and even
 * "everything" needed scoping out loud: it is a claim about this workspace and nothing else.
 *
 * The honest per-person answer is the `machines:` line beside this one, which the Members page reads
 * from the relay per machine and never derives - `relay/permissions.ts` is emphatic that a second
 * implementation of `effective` in the browser would disagree with enforcement the moment either
 * moved.
 */

import type { WorkspaceRole } from "@cadre/protocol";
import { roleCanManage } from "../use-active-workspace.js";

/** A slug under `workspace.roles.*`. */
export type WorkspaceCapability =
  | "everything"
  | "rename"
  | "invite"
  | "manageMembers"
  | "startSessions"
  | "readOnly";

const MANAGE: readonly WorkspaceCapability[] = ["rename", "invite", "manageMembers"];

/**
 * The clauses to render after "can", most significant first.
 *
 * An owner gets one phrase instead of the manage list, because enumerating the capabilities of the
 * person who by definition has every one of them reads as a limit rather than a summary - and the
 * list would then have to be kept exhaustive to stay true, which it cannot be. It is scoped to the
 * workspace for the reason the header gives: unscoped, it would be read as covering the machines.
 *
 * An unknown role - `undefined` before the org tree lands, or a role a newer relay invented - gets
 * the empty list. Not `readOnly`: that is a claim about permissions we would be making up, and this
 * is the one place a guess would be indistinguishable from knowledge.
 */
export function workspaceRoleCapabilities(
  role: WorkspaceRole | undefined,
): readonly WorkspaceCapability[] {
  if (role === "owner") return ["everything"];
  if (roleCanManage(role)) return MANAGE;
  if (role === "member") return ["startSessions"];
  if (role === "viewer") return ["readOnly"];
  return [];
}
