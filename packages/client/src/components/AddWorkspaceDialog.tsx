import { useEffect, useRef, useState } from "react";
import type { OrgWorkspaceNode } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../store/context.js";
import { Button } from "./ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select.js";
import { LoginPanel } from "./LoginPanel.js";

const ADD_RELAY_VALUE = "__add_relay__";

export function AddWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const controller = useController();
  const relayAccounts = useSessionState((s) => s.relayAccounts);
  const contexts = useSessionState((s) => s.contexts);
  const pinnedWorkspaces = useSessionState((s) => s.pinnedWorkspaces);
  const pinWorkspace = useSessionState((s) => s.pinWorkspace);
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);
  const activeAccount = useSessionState(selectActiveRelayAccount);
  const [selectedRelayUrl, setSelectedRelayUrl] = useState(activeAccount?.relayUrl ?? relayAccounts[0]?.relayUrl ?? "");
  const [addingRelay, setAddingRelay] = useState(relayAccounts.length === 0);
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<string[]>([]);
  const [newWorkspaceName, setNewWorkspaceName] = useState("");
  const [inviteCode, setInviteCode] = useState("");

  const activeRelayUrl = activeAccount?.relayUrl;
  const activeOrg = activeRelayUrl ? contexts.get(activeRelayUrl)?.org : undefined;
  const pinnedIds = new Set(
    activeRelayUrl
      ? pinnedWorkspaces
        .filter((pin) => pin.relayUrl === activeRelayUrl)
        .map((pin) => pin.workspaceId)
      : [],
  );
  const unpinnedWorkspaces = activeOrg?.workspaces.filter((workspace) => !pinnedIds.has(workspace.workspaceId)) ?? [];
  const selectValue = addingRelay ? ADD_RELAY_VALUE : selectedRelayUrl || ADD_RELAY_VALUE;

  function selectRelay(value: string) {
    setSelectedWorkspaceIds([]);
    setSelectedRelayUrl(value === ADD_RELAY_VALUE ? "" : value);
    setAddingRelay(value === ADD_RELAY_VALUE);
    if (value !== ADD_RELAY_VALUE) {
      void controller.switchContext({ contextId: value });
    }
  }

  /**
   * `LoginPanel` drives a device flow it cannot be told to abandon: unmounting this dialog does
   * not stop its poll, so an approval granted after the user dismissed it would still arrive here
   * and sign them in against their wishes. Completion is therefore ignored once the host is gone.
   *
   * Inherited from `LoginDialog`, which this dialog replaced as the rail's sign-in host: the `+`
   * is now the only relay entry point, so this is the only place left holding that guard.
   */
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const relayTrigger = useRef<HTMLButtonElement>(null);

  function completeLogin(account: PersistedRelayAccount) {
    if (!live.current) return;
    addRelayAccount(account);
    ensureContextForAccount(account);
    setAddingRelay(false);
    setSelectedRelayUrl(account.relayUrl);
    void controller.switchContext({ contextId: account.relayUrl });
    // Signing in swaps the panel the user was standing on for the pin/create/join sections,
    // and whatever had focus inside it is unmounted with it - which strands a keyboard user on
    // `<body>` in an open modal, the same defect `ui/dialog.tsx` fixes for closing. The relay
    // select is rendered in both states and is the control the new account now names.
    relayTrigger.current?.focus();
  }

  function toggleWorkspace(workspaceId: string, checked: boolean) {
    setSelectedWorkspaceIds((current) => (
      checked
        ? [...current, workspaceId]
        : current.filter((candidate) => candidate !== workspaceId)
    ));
  }

  function pinSelected() {
    if (!activeRelayUrl) return;
    for (const workspaceId of selectedWorkspaceIds) {
      pinWorkspace({ relayUrl: activeRelayUrl, workspaceId });
    }
    onClose();
  }

  async function createWorkspace() {
    if (!activeRelayUrl) return;
    const name = newWorkspaceName.trim();
    if (!name) return;
    const workspace = await controller.createWorkspace(name);
    pinWorkspace({ relayUrl: activeRelayUrl, workspaceId: workspace.workspaceId });
    onClose();
  }

  async function joinWorkspace() {
    const code = inviteCode.trim();
    if (!code) return;
    await controller.joinWorkspace(code);
    onClose();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto" aria-label="add workspace">
        <DialogHeader>
          <DialogTitle>Add workspace</DialogTitle>
        </DialogHeader>

        <section className="grid gap-2">
          <Label htmlFor="add-workspace-relay">Relay</Label>
          <Select value={selectValue} onValueChange={selectRelay}>
            <SelectTrigger id="add-workspace-relay" aria-label="relay" ref={relayTrigger}>
              <SelectValue placeholder="Select relay" />
            </SelectTrigger>
            <SelectContent>
              {relayAccounts.map((account) => (
                <SelectItem key={account.relayUrl} value={account.relayUrl}>
                  {relayLabel(account.relayUrl)}
                </SelectItem>
              ))}
              <SelectItem value={ADD_RELAY_VALUE}>Add a relay...</SelectItem>
            </SelectContent>
          </Select>
          {addingRelay ? <LoginPanel onLogin={completeLogin} /> : null}
        </section>

        {!addingRelay ? (
          <>
            <section className="grid gap-3">
              <h3 className="text-sm font-semibold">Pin</h3>
              <div className="grid gap-2">
                {unpinnedWorkspaces.map((workspace) => (
                  <WorkspaceCheckbox
                    key={workspace.workspaceId}
                    workspace={workspace}
                    checked={selectedWorkspaceIds.includes(workspace.workspaceId)}
                    onCheckedChange={(checked) => toggleWorkspace(workspace.workspaceId, checked)}
                  />
                ))}
                {unpinnedWorkspaces.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No unpinned workspaces</p>
                ) : null}
              </div>
              <Button type="button" onClick={pinSelected} disabled={selectedWorkspaceIds.length === 0}>
                Pin selected
              </Button>
            </section>

            <section className="grid gap-3">
              <h3 className="text-sm font-semibold">Create</h3>
              <div className="grid gap-2">
                <Label htmlFor="add-workspace-name">Name</Label>
                <Input
                  id="add-workspace-name"
                  aria-label="new workspace name"
                  value={newWorkspaceName}
                  onChange={(event) => setNewWorkspaceName(event.target.value)}
                />
              </div>
              <Button type="button" onClick={() => void createWorkspace()} disabled={!newWorkspaceName.trim() || !activeRelayUrl}>
                Create
              </Button>
            </section>

            <section className="grid gap-3">
              <h3 className="text-sm font-semibold">Join</h3>
              <div className="grid gap-2">
                <Label htmlFor="add-workspace-invite">Invite code</Label>
                <Input
                  id="add-workspace-invite"
                  aria-label="invite code"
                  value={inviteCode}
                  onChange={(event) => setInviteCode(event.target.value)}
                />
              </div>
              <Button type="button" onClick={() => void joinWorkspace()} disabled={!inviteCode.trim() || !activeRelayUrl}>
                Join
              </Button>
            </section>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function WorkspaceCheckbox({
  workspace,
  checked,
  onCheckedChange,
}: {
  workspace: OrgWorkspaceNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 rounded-md bg-accent px-3 py-2 text-sm">
      <input
        type="checkbox"
        aria-label={workspace.name}
        className="h-4 w-4"
        checked={checked}
        onChange={(event) => onCheckedChange(event.target.checked)}
      />
      <span>{workspace.name}</span>
    </label>
  );
}

function relayLabel(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
