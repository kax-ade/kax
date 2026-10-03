import type { OrgWorkspaceNode, WorkspaceRole } from "@cadre/protocol";
import { useSessionState } from "../../react/context.js";

/**
 * What "add a project" means here, which depends entirely on the active context.
 *
 * - `local` - a local context: a project *is* a directory on a machine, registered with that
 *   machine's daemon through `addFolder` (design 2026-08-21 D13).
 * - `org` - a relay context whose tree names a workspace this user may write to: a project is a
 *   record in that workspace (`controller.createOrgProject`), and checkouts follow.
 * - `pending` - a relay context whose tree has not arrived (or failed to). The right operation is
 *   knowable only from the tree, so the action is offered but inert rather than guessed at.
 * - `none` - a relay context whose tree names no workspace this user may write to. There is
 *   nothing to add a project to, so the affordance is absent rather than disabled-and-lying.
 */
export type AddProjectTarget =
  | { kind: "local" }
  | { kind: "org"; workspace: OrgWorkspaceNode }
  | { kind: "pending" }
  | { kind: "none" };

/** Whether a workspace role may add to the workspace: a project, or a checkout of one. */
export function canWrite(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

/**
 * Which of the two flows this context wants.
 *
 * Keyed on the active context's `kind`, never on "is there an org tree". The tree is fetched
 * asynchronously and is cleared on a failed fetch, so presence-of-tree reads a relay context as
 * local for as long as the fetch is outstanding - and a local verdict there dispatches
 * `project.add` at a relay machine. `pending` is the honest answer while the tree is unknown.
 *
 * The workspace fallback is deliberately tighter than the tree's: `workspaces[0]` stands in only
 * when *nothing* is selected. A `workspaceId` that is set but absent from the tree means the
 * selected workspace was removed or is not this user's, and quietly creating the project in an
 * unrelated workspace is worse than not offering the action. The looser rule - fall back to the
 * first workspace - is fine for anything that only decides what to *display*, which is why
 * `session-list.ts` keeps it for the switcher's entry list.
 *
 * This verdict answers "may I add a project or a checkout **to a workspace**". It deliberately does
 * not answer "may I create a workspace": a user whose every workspace is read-only, or who has
 * none, is exactly the user who needs to create one, so `ProjectSwitcher` gates that on the
 * presence of an org tree instead.
 */
export function useAddProjectTarget(): AddProjectTarget {
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const org = useSessionState((s) => s.org);
  const workspaceId = useSessionState((s) => s.active.workspaceId);

  if (contextKind === "local") return { kind: "local" };
  // A relay context, or a context the store does not have: in neither case is a local
  // `project.add` the safe guess.
  if (!org) return { kind: "pending" };
  const workspace = workspaceId === undefined
    ? org.workspaces[0]
    : org.workspaces.find((w) => w.workspaceId === workspaceId);
  if (!workspace || !canWrite(workspace.role)) return { kind: "none" };
  return { kind: "org", workspace };
}

