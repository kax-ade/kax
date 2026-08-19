/**
 * What to *say* about a refused workspace write.
 *
 * `relay/org.ts` throws `Error("<label> failed (<status>)")`, which is exactly enough to act on and
 * not enough to show: three of the statuses mean something a reader can do something about, and the
 * raw string names none of them.
 *
 * The 401 is the one that has to be worded carefully. `requireManage` answers the *same* 401 for
 * "you are not a manager" and for "there is no such workspace" - deliberately, so the endpoint is
 * not an oracle for which workspaces exist (`services/api/internal/server/org_writes.go`). So the
 * message must be about permission, never about existence: telling a reader the workspace is gone
 * when they are simply not an admin sends them to look for a deletion that never happened, and
 * telling them the opposite would leak the very thing the concealment protects.
 */
export function describeWorkspaceWriteError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const status = /\((\d{3})\)\s*$/.exec(message)?.[1];
  switch (status) {
    case "401":
      return "You may not manage this workspace.";
    case "403":
      return "You may not manage this workspace.";
    // The workspace owner. `owner` is conferred by creating a workspace and is not a role these
    // routes will write or clear, so the reader needs to know the target rather than the verb.
    case "409":
      return "The workspace owner cannot be changed here.";
    case "400":
      return "The relay refused that: check the role and try again.";
    default:
      return message;
  }
}
