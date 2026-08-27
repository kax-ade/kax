import { useCallback, useEffect, useState } from "react";
import type { WorkspaceMemberInfo, WorkspaceRole } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { selectActiveServer, type ActiveWorkspace } from "../../store/context.js";
import { listUsers, type RelayUserInfo } from "../../relay/shares.js";
import { Button } from "../ui/button.js";
import { UserCard } from "../UserCard.js";
import { describeWorkspaceWriteError } from "./errors.js";

/**
 * The roles a member row may be *set* to.
 *
 * `owner` is absent for the same reason it is absent from an invite: the relay refuses an
 * owner-targeted member write with a 409 and refuses granting `owner` with a 400, so offering it
 * would mean drawing a control that cannot work. An owner row therefore shows its role as text.
 */
const ASSIGNABLE: WorkspaceRole[] = ["admin", "member", "viewer"];

/**
 * Who is in this workspace, and - for a manager - the writes that change that.
 *
 * ## Why adding by name is not the invite path
 *
 * `POST /workspaces/{id}/members` needs a `userId`, and the directory it can be picked from
 * (`GET /users`) only lists people already reachable to you on this relay. So this list can promote,
 * demote and remove people who already have an account here, and can reach nobody new. That is why
 * the Invite page exists beside it, and why an empty picker says so rather than looking broken.
 *
 * Reads are ungated: the relay hands the roster to any member, a `viewer` included, and a member who
 * cannot see who else is here has no way to know whom to ask for access.
 */
export function MembersSection({
  workspace,
  canManage,
  fetchImpl,
}: {
  workspace: ActiveWorkspace;
  canManage: boolean;
  fetchImpl?: typeof fetch;
}) {
  const controller = useController();
  const server = useSessionState(selectActiveServer);
  const workspaceId = workspace.workspaceId;
  const [members, setMembers] = useState<WorkspaceMemberInfo[]>();
  const [directory, setDirectory] = useState<RelayUserInfo[]>([]);
  const [addUserId, setAddUserId] = useState("");
  const [addRole, setAddRole] = useState<WorkspaceRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const reload = useCallback(async () => {
    if (!workspaceId) return;
    setError(undefined);
    try {
      setMembers(await controller.listWorkspaceMembers(workspaceId));
    } catch (err) {
      setError(describeWorkspaceWriteError(err));
    }
  }, [controller, workspaceId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Only fetched for a manager, because only a manager can act on it - and a read whose every outcome
  // is a list nobody may use is a round trip spent to render nothing.
  useEffect(() => {
    if (!canManage || !server) return;
    let live = true;
    void listUsers(
      server.relayUrl,
      { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
      fetchImpl,
    )
      .then((users) => {
        if (live) setDirectory(users);
      })
      // Silent: the picker degrades to "nobody to add", which is the shape of a genuinely empty
      // directory too, and the member list above it is the part worth keeping on screen.
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [canManage, server, fetchImpl]);

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await reload();
    } catch (err) {
      setError(describeWorkspaceWriteError(err));
    } finally {
      setBusy(false);
    }
  }

  if (!workspaceId) {
    return <p className="text-sm text-muted-foreground">The local workspace has no members.</p>;
  }

  const known = new Set(members?.map((member) => member.userId) ?? []);
  const addable = directory.filter((user) => !known.has(user.userId));

  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <h3 className="text-sm font-medium">Members of {workspace.name}</h3>
        {canManage ? null : (
          <p className="text-xs text-muted-foreground">
            Only the workspace owner and admins can change roles or remove people.
          </p>
        )}
      </div>

      {error ? (
        <p aria-label="members error" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {members === undefined ? (
        <p className="text-sm text-muted-foreground">Loading members…</p>
      ) : members.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nobody else is in this workspace yet.</p>
      ) : (
        <ul aria-label="workspace members" className="grid gap-1">
          {members.map((member) => (
            <li key={member.userId} className="flex items-center gap-2 rounded-md bg-background px-2 py-1.5">
              <span className="min-w-0 flex-1">
                <UserCard
                  userId={member.userId}
                  label={`about ${member.displayName}`}
                  className="block min-w-0 max-w-full"
                >
                  <span className="block truncate text-sm" title={member.userId}>
                    {member.displayName}
                    {member.userId === server?.userId ? (
                      <span className="ml-1 text-[10px] text-muted-foreground">you</span>
                    ) : null}
                  </span>
                </UserCard>
                {/* The exact instant in the tooltip, the day in the line: a roster is scanned, and a
                    column of timestamps to the second is unscannable. */}
                <span className="block truncate text-[10px] text-muted-foreground" title={member.createdAt}>
                  joined {member.createdAt.slice(0, 10)}
                </span>
              </span>
              {member.role === "owner" ? (
                // Not a disabled select: the owner's role is not assignable by anything on this page,
                // and a control that can never change is more misleading than the word itself.
                <span className="shrink-0 text-xs text-muted-foreground">owner</span>
              ) : (
                <select
                  aria-label={`role for ${member.displayName}`}
                  className="shrink-0 rounded-md bg-accent px-1.5 py-0.5 text-xs disabled:opacity-60"
                  value={member.role}
                  disabled={busy || !canManage}
                  title={canManage ? undefined : "Only the workspace owner and admins can change roles."}
                  onChange={(event) =>
                    void run(() =>
                      controller.setWorkspaceMemberRole(
                        workspaceId,
                        member.userId,
                        event.target.value as WorkspaceRole,
                      ),
                    )
                  }
                >
                  {ASSIGNABLE.map((role) => (
                    <option key={role} value={role}>
                      {role}
                    </option>
                  ))}
                </select>
              )}
              {member.role === "owner" ? null : (
                <button
                  type="button"
                  aria-label={`remove ${member.displayName}`}
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-destructive disabled:opacity-60"
                  disabled={busy || !canManage}
                  title={canManage ? undefined : "Only the workspace owner and admins can remove people."}
                  onClick={() => void run(() => controller.removeWorkspaceMember(workspaceId, member.userId))}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {canManage ? (
        <form
          className="grid gap-2 rounded-md bg-background p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!addUserId) return;
            void run(async () => {
              await controller.addWorkspaceMember(workspaceId, addUserId, addRole);
              setAddUserId("");
            });
          }}
        >
          <span className="text-xs font-medium">Add someone already on this server</span>
          {addable.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              There is nobody on this server to add. Use Invite to bring someone new in.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="member to add"
                className="rounded-md bg-accent px-2 py-1.5 text-sm"
                value={addUserId}
                onChange={(event) => setAddUserId(event.target.value)}
              >
                <option value="">Choose someone…</option>
                {addable.map((user) => (
                  <option key={user.userId} value={user.userId}>
                    {user.displayName}
                  </option>
                ))}
              </select>
              <select
                aria-label="role to add with"
                className="rounded-md bg-accent px-2 py-1.5 text-sm"
                value={addRole}
                onChange={(event) => setAddRole(event.target.value as WorkspaceRole)}
              >
                {ASSIGNABLE.map((role) => (
                  <option key={role} value={role}>
                    {role}
                  </option>
                ))}
              </select>
              <Button type="submit" variant="outline" aria-label="add member" disabled={busy || !addUserId}>
                Add
              </Button>
            </div>
          )}
        </form>
      ) : null}
    </div>
  );
}
