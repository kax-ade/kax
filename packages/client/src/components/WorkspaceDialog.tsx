import { useState } from "react";
import { Plus } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { SignInDialog } from "./SignInDialog.js";

/**
 * The one door: relays and their workspaces on the left, create or join on the right.
 *
 * Replaces `AddWorkspaceDialog`. Two changes of substance beyond the layout:
 *
 * **Pinning moved into the left pane.** It used to be a third stacked section of checkboxes
 * with an apply button. As a toggle on the workspace row it stops being a separate errand: the
 * left pane answers "what do I already have" and the right answers "get me something new".
 *
 * **This opens when signed out.** The rail's `+` renders with no accounts now, so the empty
 * state is a real screen rather than an impossible one — `+ Add a relay…` is the only thing to
 * press, and it leads to sign-in, which returns here with that relay selected. Signing in stops
 * being a goal in itself and becomes a step inside joining a workspace.
 */
export function WorkspaceDialog({ onClose }: { onClose: () => void }) {
  const controller = useController();
  const relayAccounts = useSessionState((s) => s.relayAccounts);
  const contexts = useSessionState((s) => s.contexts);
  const pinnedWorkspaces = useSessionState((s) => s.pinnedWorkspaces);
  const pinWorkspace = useSessionState((s) => s.pinWorkspace);
  const unpinWorkspace = useSessionState((s) => s.unpinWorkspace);
  const addRelayAccount = useSessionState((s) => s.addRelayAccount);
  const ensureContextForAccount = useSessionState((s) => s.ensureContextForAccount);

  // The account, not the relay: the left pane lists accounts, and two of yours can sit on one
  // server, so a relay url would select both rows at once and switch to whichever came first.
  const [selectedAccountId, setSelectedAccountId] = useState(relayAccounts[0]?.accountId ?? "");
  const [signingIn, setSigningIn] = useState(false);

  const selected = relayAccounts.find((account) => account.accountId === selectedAccountId);

  function selectAccount(accountId: string): void {
    setSelectedAccountId(accountId);
    void controller.switchContext({ contextId: accountId });
  }

  function signedIn(account: PersistedRelayAccount): void {
    addRelayAccount(account);
    ensureContextForAccount(account);
    setSigningIn(false);
    selectAccount(account.accountId);
  }

  if (signingIn) {
    return (
      <SignInDialog
        onClose={() => setSigningIn(false)}
        onSignedIn={signedIn}
        // Written down as soon as it exists, before the recovery code is acknowledged. See
        // SignInDialog for why that ordering is the difference between a saved account and a
        // locked-out one.
        onPersist={(account) => {
          addRelayAccount(account);
          ensureContextForAccount(account);
        }}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[90vh] gap-0 overflow-hidden p-0 sm:max-w-3xl" aria-label="workspaces">
        <DialogHeader className="border-b border-border px-5 py-4">
          <DialogTitle>Workspaces</DialogTitle>
        </DialogHeader>

        <div className="grid max-h-[70vh] grid-cols-[minmax(0,18rem)_minmax(0,1fr)] divide-x divide-border">
          <RelayList
            accounts={relayAccounts}
            selectedAccountId={selectedAccountId}
            contexts={contexts}
            pinnedWorkspaces={pinnedWorkspaces}
            onSelectAccount={selectAccount}
            onAddRelay={() => setSigningIn(true)}
            onTogglePin={(accountId, workspaceId, pinned) => {
              if (pinned) unpinWorkspace({ accountId, workspaceId });
              else pinWorkspace({ accountId, workspaceId });
            }}
            onOpenWorkspace={(accountId, workspaceId) => {
              // Both, not just the account. Dropping the workspace id here switched the context
              // and then left the user on whatever workspace happened to be active, which looks
              // exactly like the click not working.
              void controller.switchContext({ contextId: accountId, workspaceId });
              onClose();
            }}
          />
          <CreateJoinTabs account={selected} onDone={onClose} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RelayList({
  accounts,
  selectedAccountId,
  contexts,
  pinnedWorkspaces,
  onSelectAccount,
  onAddRelay,
  onTogglePin,
  onOpenWorkspace,
}: {
  accounts: PersistedRelayAccount[];
  selectedAccountId: string;
  contexts: Map<string, { org?: { workspaces: { workspaceId: string; name: string }[] } }>;
  pinnedWorkspaces: { accountId: string; workspaceId: string }[];
  onSelectAccount: (accountId: string) => void;
  onAddRelay: () => void;
  onTogglePin: (accountId: string, workspaceId: string, pinned: boolean) => void;
  onOpenWorkspace: (accountId: string, workspaceId: string) => void;
}) {
  return (
    <nav className="overflow-y-auto py-2" aria-label="relays and workspaces">
      {/* No empty-state sentence here: the right pane already explains what a relay is for,
          and saying it twice on one screen reads as two different instructions. */}

      {accounts.map((account) => {
        const org = contexts.get(account.accountId)?.org;
        const pinnedHere = pinnedWorkspaces.filter((pin) => pin.accountId === account.accountId);
        const pinnedIds = new Set(pinnedHere.map((pin) => pin.workspaceId));
        // A relay whose context is not connected is not a relay with no workspaces. Falling
        // back to the pins keeps a disconnected account looking like an account rather than an
        // empty one, which is how the old dialog lost people.
        //
        // `connected` is its own value rather than inferred from the list being empty: the
        // fallback makes the list non-empty for any relay that has a pin, so an emptiness
        // check showed "Not connected" to exactly the relays that did not need it and hid it
        // from the ones that did.
        const connected = org !== undefined;
        const workspaces =
          org?.workspaces ??
          pinnedHere.map((pin) => ({ workspaceId: pin.workspaceId, name: pin.workspaceId }));

        return (
          <section key={account.accountId} className="mb-1">
            <button
              type="button"
              onClick={() => onSelectAccount(account.accountId)}
              aria-current={account.accountId === selectedAccountId}
              className={`flex w-full flex-col items-start gap-0.5 px-4 py-2 text-left ${
                account.accountId === selectedAccountId ? "bg-muted" : "hover:bg-muted/50"
              }`}
            >
              <span className="text-sm font-medium">{account.displayName || hostOf(account.relayUrl)}</span>
              <span className="font-mono text-xs text-muted-foreground">{hostOf(account.relayUrl)}</span>
            </button>

            <ul className="mt-0.5">
              {workspaces.map((workspace) => {
                const pinned = pinnedIds.has(workspace.workspaceId);
                return (
                  <li key={workspace.workspaceId} className="flex items-center gap-1 pl-6 pr-2">
                    <button
                      type="button"
                      className="flex-1 truncate py-1.5 text-left text-sm hover:underline"
                      onClick={() => onOpenWorkspace(account.accountId, workspace.workspaceId)}
                    >
                      {workspace.name}
                    </button>
                    <button
                      type="button"
                      aria-label={`${pinned ? "unpin" : "pin"} ${workspace.name}`}
                      aria-pressed={pinned}
                      onClick={() => onTogglePin(account.accountId, workspace.workspaceId, pinned)}
                      className={`rounded px-1.5 py-1 text-xs ${
                        pinned ? "text-primary" : "text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {pinned ? "Pinned" : "Pin"}
                    </button>
                  </li>
                );
              })}
              {!connected ? (
                <li className="px-6 py-1.5 text-xs text-muted-foreground">Not connected</li>
              ) : null}
              {connected && workspaces.length === 0 ? (
                <li className="px-6 py-1.5 text-xs text-muted-foreground">No workspaces yet</li>
              ) : null}
            </ul>
          </section>
        );
      })}

      <button
        type="button"
        onClick={onAddRelay}
        className="mt-1 flex w-full items-center gap-2 px-4 py-2 text-left text-sm text-muted-foreground hover:bg-muted/50 hover:text-foreground"
      >
        <Plus className="h-4 w-4" aria-hidden />
        Add a relay...
      </button>
    </nav>
  );
}

function CreateJoinTabs({
  account,
  onDone,
}: {
  account: PersistedRelayAccount | undefined;
  onDone: () => void;
}) {
  const controller = useController();
  const pinWorkspace = useSessionState((s) => s.pinWorkspace);
  const [tab, setTab] = useState<"create" | "join">("create");
  const [name, setName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  if (!account) {
    return (
      <div className="flex items-center justify-center p-8">
        <p className="max-w-xs text-center text-sm text-muted-foreground">
          Add a relay on the left to create or join a workspace.
        </p>
      </div>
    );
  }

  // Narrowed once, past the guard above, so the closures below cannot lose it.
  const target = account;

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      /*
       * Switch first, and **await** it.
       *
       * `controller.createWorkspace` and `joinWorkspace` act on the *active* context, not on
       * anything this dialog passes them. Selecting a relay in the left pane fires a switch and
       * does not wait for it, and the initial selection does not fire one at all -- so pressing
       * Create immediately after opening could create the workspace on whichever relay (or the
       * local daemon) happened to be active, and then pin it under the relay on screen. The
       * store makes a repeat switch cheap, so doing it unconditionally here is simpler than
       * tracking whether the earlier one landed.
       */
      await controller.switchContext({ contextId: target.accountId });
      await work();
      onDone();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="overflow-y-auto p-5">
      <div className="mb-4 flex gap-1 rounded-md bg-muted p-1" role="tablist" aria-label="create or join">
        <TabButton selected={tab === "create"} onClick={() => setTab("create")}>
          Create
        </TabButton>
        <TabButton selected={tab === "join"} onClick={() => setTab("join")}>
          Join
        </TabButton>
      </div>

      {tab === "create" ? (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              const workspace = await controller.createWorkspace(name.trim());
              pinWorkspace({ accountId: target.accountId, workspaceId: workspace.workspaceId });
            });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="workspace-name">Name</Label>
            <Input
              id="workspace-name"
              aria-label="new workspace name"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          {problem ? <p className="text-sm text-destructive">{problem}</p> : null}
          <Button type="submit" disabled={busy || !name.trim()}>
            Create workspace
          </Button>
        </form>
      ) : (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => controller.joinWorkspace(inviteCode.trim()).then(() => undefined));
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="workspace-invite">Invite code</Label>
            <Input
              id="workspace-invite"
              aria-label="invite code"
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Someone with access to the workspace can generate one for you.
            </p>
          </div>
          {problem ? <p className="text-sm text-destructive">{problem}</p> : null}
          <Button type="submit" disabled={busy || !inviteCode.trim()}>
            Join workspace
          </Button>
        </form>
      )}
    </div>
  );
}

function TabButton({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={`flex-1 rounded px-3 py-1.5 text-sm font-medium transition-colors ${
        selected ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
