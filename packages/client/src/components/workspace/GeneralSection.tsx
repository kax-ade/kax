import { useEffect, useState } from "react";
import { workspaceTrustMode, type WorkspaceTrustMode } from "@cadre/protocol";
import { useController } from "../../react/context.js";
import type { ActiveWorkspace } from "../../store/context.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { describeWorkspaceWriteError } from "./errors.js";

/** What each role may do, in the fewest words that distinguish them. */
const ROLE_MEANING: Record<string, string> = {
  owner: "You created this workspace. You can rename it, manage members and invite people.",
  admin: "You can rename this workspace, manage members and invite people.",
  member: "You can work in this workspace. Renaming and inviting are the owner's and admins'.",
  viewer: "You can watch sessions in this workspace but not drive them.",
};

const TRUST_MODE_LABEL: Record<WorkspaceTrustMode, string> = {
  trusted: "Trusted relay",
  private: "Private (end-to-end encrypted)",
};

/**
 * Every workspace is `trusted` today; `private` is a future feature the relay refuses to create.
 * Its wording is here anyway so a relay that one day reports it is not rendered as a blank.
 */
const TRUST_MODE_MEANING: Record<WorkspaceTrustMode, string> = {
  trusted:
    "This server is trusted with the workspace's sessions: traffic is encrypted in transit, and the server decides who may reach what. Private, end-to-end encrypted workspaces are planned for a later release.",
  private: "Only members' devices can read this workspace's sessions. The server sees ciphertext.",
};

/** The workspace's name, what your role in it means, and who it trusts. */
export function GeneralSection({
  workspace,
  canManage,
}: {
  workspace: ActiveWorkspace;
  canManage: boolean;
}) {
  const controller = useController();
  const [name, setName] = useState(workspace.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

  /*
   * Re-seeded when the *workspace* changes, not on every render of the name.
   *
   * The org tree arrives from the relay and can land while this field is open - a rename by a
   * colleague, or a switch underneath the modal. Keying on the id means their edit does not wipe
   * yours mid-typing, while moving to another workspace does not leave the previous one's name in
   * the box aimed at the new one's id.
   */
  useEffect(() => {
    setName(workspace.name);
    setError(undefined);
    setSaved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-seeded per workspace, not per name, see above
  }, [workspace.workspaceId]);

  const trimmed = name.trim();
  const changed = trimmed !== "" && trimmed !== workspace.name;

  async function rename(): Promise<void> {
    if (!workspace.workspaceId || !changed) return;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await controller.renameWorkspace(workspace.workspaceId, trimmed);
      setSaved(true);
    } catch (err) {
      setError(describeWorkspaceWriteError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-4">
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void rename();
        }}
      >
        <label className="text-xs font-medium" htmlFor="workspace-general-name">
          Name
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="workspace-general-name"
            aria-label="workspace name"
            className="max-w-xs"
            value={name}
            disabled={!canManage || workspace.local}
            onChange={(event) => setName(event.target.value)}
          />
          <Button
            type="submit"
            variant="outline"
            aria-label="rename workspace"
            disabled={busy || !canManage || !changed}
            title={canManage ? undefined : "Only the workspace owner and admins can rename it."}
          >
            Rename
          </Button>
        </div>
        {error ? (
          <p role="alert" aria-label="rename error" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {saved && !error ? <p className="text-xs text-muted-foreground">Renamed.</p> : null}
      </form>

      <div className="grid gap-1">
        <span className="text-xs font-medium">Your role</span>
        <span aria-label="your role" className="text-sm">
          {workspace.role ?? (workspace.local ? "this machine" : "unknown")}
        </span>
        <p className="text-xs text-muted-foreground">
          {workspace.role
            ? ROLE_MEANING[workspace.role]
            : workspace.local
              ? "The local workspace is the daemon on this machine. It has no members and nothing to share."
              : "The workspace roster has not arrived yet, so nothing here can be managed."}
        </p>
      </div>

      {workspace.local ? null : (
        <div className="grid gap-1">
          <span className="text-xs font-medium">Trust mode</span>
          <span aria-label="trust mode" className="text-sm">
            {TRUST_MODE_LABEL[workspaceTrustMode(workspace)]}
          </span>
          <p className="text-xs text-muted-foreground">{TRUST_MODE_MEANING[workspaceTrustMode(workspace)]}</p>
        </div>
      )}

      {workspace.createdAt ? (
        <div className="grid gap-1">
          <span className="text-xs font-medium">Created</span>
          <span className="text-sm" title={workspace.createdAt}>
            {formatDate(workspace.createdAt)}
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** The date only. The exact instant stays in the `title`, where it is available and not in the way. */
function formatDate(iso: string): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  return new Date(at).toISOString().slice(0, 10);
}
