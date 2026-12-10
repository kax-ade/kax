import { useEffect, useState } from "react";
import {
  workspaceTrustMode,
  workspaceVisibility,
  type WorkspaceTrustMode,
  type WorkspaceVisibility,
} from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { localWorkspaceTrustPins } from "../../relay/workspaceTrustPins.js";
import { selectActiveRelayUrl, type ActiveWorkspace } from "../../store/context.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { Tooltip } from "../ui/tooltip.js";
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

const TRUST_MODE_MEANING: Record<WorkspaceTrustMode, string> = {
  trusted:
    "This server is trusted with the workspace's sessions: traffic is encrypted in transit, and the server decides who may reach what.",
  private:
    "Only members' devices can read this workspace's sessions. The server sees ciphertext, holds no keys, and sharees require your root signature.",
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
  const relayUrl = useSessionState(selectActiveRelayUrl);
  const trustResolution =
    !workspace.local && relayUrl && workspace.workspaceId
      ? localWorkspaceTrustPins(relayUrl).resolve(workspace.workspaceId, workspace.trustMode)
      : { mode: workspaceTrustMode(workspace), downgraded: false };
  const effectiveTrustMode = trustResolution.mode;
  const isPrivateWorkspace = !workspace.local && effectiveTrustMode === "private";
  const [name, setName] = useState(workspace.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const currentVisibility = workspaceVisibility(workspace);
  const currentDescription = workspace.description ?? "";
  const [visibility, setVisibility] = useState<WorkspaceVisibility>(currentVisibility);
  const [description, setDescription] = useState(currentDescription);
  const [discoveryBusy, setDiscoveryBusy] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string>();
  const [discoverySaved, setDiscoverySaved] = useState(false);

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
    setVisibility(workspaceVisibility(workspace));
    setDescription(workspace.description ?? "");
    setDiscoveryError(undefined);
    setDiscoverySaved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-seeded per workspace, not per name, see above
  }, [workspace.workspaceId]);

  const discoveryChanged =
    visibility !== currentVisibility || description.trim() !== currentDescription.trim();

  async function saveDiscovery(): Promise<void> {
    if (!workspace.workspaceId || !discoveryChanged) return;
    setDiscoveryBusy(true);
    setDiscoveryError(undefined);
    setDiscoverySaved(false);
    try {
      const trimmedDesc = description.trim();
      await controller.updateWorkspace?.(workspace.workspaceId, {
        visibility,
        description: trimmedDesc === "" ? null : trimmedDesc,
      });
      setDiscoverySaved(true);
    } catch (err) {
      setDiscoveryError(describeWorkspaceWriteError(err));
    } finally {
      setDiscoveryBusy(false);
    }
  }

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
          <Tooltip label={canManage ? undefined : "Only the workspace owner and admins can rename it."}>
            <Button
              type="submit"
              variant="outline"
              aria-label="rename workspace"
              disabled={busy || !canManage || !changed}
            >
              Rename
            </Button>
          </Tooltip>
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
            {TRUST_MODE_LABEL[effectiveTrustMode]}
          </span>
          <p className="text-xs text-muted-foreground">{TRUST_MODE_MEANING[effectiveTrustMode]}</p>
          {trustResolution.downgraded ? (
            <p role="alert" className="text-xs text-destructive">
              Downgrade blocked: this workspace is pinned private on this device, even though the server now reports it as trusted. Relay-sealed keys remain refused; switching to trusted requires explicit re-enrolment.
            </p>
          ) : null}
        </div>
      )}

      {workspace.local ? null : (
        <form
          className="grid gap-2 border-t border-divider pt-4"
          onSubmit={(event) => {
            event.preventDefault();
            void saveDiscovery();
          }}
        >
          <span className="text-xs font-medium">Visibility</span>
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={isPrivateWorkspace ? "private" : visibility}
              disabled={!canManage || discoveryBusy || isPrivateWorkspace}
              onValueChange={(next) => setVisibility(next as WorkspaceVisibility)}
            >
              <SelectTrigger className="w-40" aria-label="workspace visibility">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="private">Private</SelectItem>
                <SelectItem value="public" disabled={isPrivateWorkspace}>Public</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <p className="text-xs text-muted-foreground">
            {isPrivateWorkspace
              ? "Private (end-to-end encrypted) workspaces cannot be made public."
              : visibility === "public"
                ? "Signed-in users on this server can find this workspace and request to join. Approved requests always land as viewer."
                : "Only invited members can see or join this workspace."}
          </p>
          <label className="text-xs font-medium" htmlFor="workspace-general-description">
            Description
          </label>
          <div className="flex items-center gap-2">
            <Input
              id="workspace-general-description"
              aria-label="workspace description"
              placeholder="Optional summary shown to people discovering this workspace"
              className="max-w-md"
              maxLength={500}
              value={description}
              disabled={!canManage || discoveryBusy}
              onChange={(event) => setDescription(event.target.value)}
            />
            <Button
              type="submit"
              variant="outline"
              aria-label="save visibility"
              disabled={discoveryBusy || !canManage || !discoveryChanged}
            >
              Save
            </Button>
          </div>
          {discoveryError ? (
            <p role="alert" aria-label="visibility error" className="text-xs text-destructive">
              {discoveryError}
            </p>
          ) : null}
          {discoverySaved && !discoveryError ? (
            <p className="text-xs text-muted-foreground">Saved.</p>
          ) : null}
        </form>
      )}

      {workspace.createdAt ? (
        <div className="grid gap-1">
          <span className="text-xs font-medium">Created</span>
          <Tooltip label={workspace.createdAt} anchorClassName="w-fit">
            <span className="text-sm">
              {formatDate(workspace.createdAt)}
            </span>
          </Tooltip>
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
