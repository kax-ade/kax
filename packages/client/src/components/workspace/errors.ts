import { t } from "../../i18n/index.js";
import { describeRelayError } from "../../relay/errors.js";
import { RelayOrgError } from "../../relay/org.js";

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
 *
 * Every sentence is a key (#1104): these screens are translated, and the reason is the one thing on
 * them a reader most needs to read. Any other status is described by its number rather than by
 * passing `org.ts`'s English label through, and an error with no status at all is the network or
 * something stranger -- see {@link describeRelayError}.
 */
export function describeWorkspaceWriteError(err: unknown): string {
  const status = statusOf(err);
  switch (status) {
    case "401":
    case "403":
      return t("workspace.writeError.notManager");
    // The workspace owner. `owner` is conferred by creating a workspace and is not a role these
    // routes will write or clear, so the reader needs to know the target rather than the verb.
    case "409":
      return t("workspace.writeError.ownerFixed");
    case "400":
      return t("workspace.writeError.badRequest");
    case undefined:
      return describeRelayError(err);
    default:
      return t("workspace.writeError.failed", { status });
  }
}

/**
 * The HTTP status a refusal carries, as a string.
 *
 * Read from {@link RelayOrgError.status} first. Parsing it out of the message was the only route
 * before #1104 and it was quietly broken: a refusal whose body carried an `error` sentence -- every
 * ordinary one -- is spelled `<label> failed (409): <sentence>`, so a status anchored to the end of
 * the message never matched, and the mapped sentences above were reached only by bodiless refusals.
 * The message form is kept for anything else shaped like it.
 */
function statusOf(err: unknown): string | undefined {
  if (err instanceof RelayOrgError) return String(err.status);
  const message = err instanceof Error ? err.message : String(err);
  return /\((\d{3})\)(?::|\s*$)/.exec(message)?.[1];
}
