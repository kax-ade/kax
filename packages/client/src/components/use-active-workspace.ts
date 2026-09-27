import type { WorkspaceRole } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { selectActiveWorkspace, type ActiveWorkspace } from "../store/context.js";

/**
 * The active workspace, subscribed **field by field**.
 *
 * `selectActiveWorkspace` builds an object, so handing it straight to `useSessionState` would return
 * a fresh reference on every store update and re-render the subscriber for every session event that
 * lands - the same trap `ConnectionBar` avoided by selecting one field at a time, and it matters more
 * here because the sidebar's dropdown is mounted for the whole life of the window.
 *
 * A hook rather than five call sites so that the switcher's title and the settings modal's gate can
 * never come to read different workspaces.
 */
export function useActiveWorkspace(): ActiveWorkspace {
  const workspaceId = useSessionState((s) => selectActiveWorkspace(s).workspaceId);
  const name = useSessionState((s) => selectActiveWorkspace(s).name);
  const role = useSessionState((s) => selectActiveWorkspace(s).role);
  const createdAt = useSessionState((s) => selectActiveWorkspace(s).createdAt);
  const local = useSessionState((s) => selectActiveWorkspace(s).local);
  const trustMode = useSessionState((s) => selectActiveWorkspace(s).trustMode);
  return { workspaceId, name, role, createdAt, local, trustMode };
}

/**
 * May this user manage the workspace they are looking at?
 *
 * `owner || admin`, which is `org.CanManage` on the relay (`internal/org/lattice.go`) - deliberately
 * the same predicate, because every control this gates is a request the relay will re-check. A UI
 * that were more permissive would offer buttons that answer 401; one that were stricter would hide
 * capabilities the user has.
 *
 * No role - the org tree has not landed, or this is the local context - is "no". The alternative is
 * enabling a rename against a workspace whose id we do not yet know.
 */
export function canManageWorkspace(workspace: ActiveWorkspace): boolean {
  return roleCanManage(workspace.role);
}

/**
 * The same question asked of a role rather than of the active workspace.
 *
 * Split out for the Members page, which answers it about *other people* - it holds a roster of roles
 * and no `ActiveWorkspace` per row. Extracted rather than duplicated so there stays exactly one
 * place in the client that spells out which roles manage, and `canManageWorkspace` above is now a
 * caller of it like any other.
 */
export function roleCanManage(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin";
}
