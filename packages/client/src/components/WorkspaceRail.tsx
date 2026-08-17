import { useState, type ReactNode } from "react";
import { Monitor, Plus, Settings } from "lucide-react";
import { usePlatform } from "../platform/context.js";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import type { ActiveScope, PersistedRelayAccount, PinnedWorkspace, RelayContext } from "../store/context.js";
import { AccountMenu } from "./AccountMenu.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

/**
 * Required, not optional: the settings button is rendered unconditionally, so a rail mounted
 * without a handler would be an enabled control that silently does nothing.
 */
export function WorkspaceRail({ onOpenSettings }: { onOpenSettings: () => void }) {
  const platform = usePlatform();
  const controller = useController();
  const relayAccounts = useSessionState((s) => s.relayAccounts);
  const pinnedWorkspaces = useSessionState((s) => s.pinnedWorkspaces);
  const contexts = useSessionState((s) => s.contexts);
  const active = useSessionState((s) => s.active);
  const [addOpen, setAddOpen] = useState(false);
  const localActive = active.contextId === "local";
  // Gated on the account list, not on the *active* account, so a signed-in user merely viewing
  // the local context keeps their relay affordances.
  const hasRelayAccount = relayAccounts.length > 0;

  /*
    Every icon in the stack is a workspace, and the stack reads top to bottom exactly as
    `docs/superpowers/specs/2026-06-26-multi-relay-workspaces-design.md` §4.1 lays it out:
    Local, then each relay's pinned workspaces under a small relay label, then `+`. The
    Discord model, which is what a rail of round avatars sets a person up to expect - so the
    one thing that must never appear in it is a control that is not a place to go.

    That is why the Chats section toggle is gone rather than moved. It sat *above* Local, so
    the first icon in a column of workspaces was not one; and there is nothing left for it to
    do that VS Code does not already offer, since the view is registered
    `canToggleVisibility: true` and therefore appears in the sidebar's own view context menu.
  */
  return (
    <nav aria-label="workspaces" className="flex w-[60px] shrink-0 flex-col items-center bg-card py-2 text-xs">
      {/* D6: desktop only - there is no direct-daemon mode to switch to in the web build. */}
      {platform.hasLocalDaemon ? (
        <>
          <RailButton
            ariaLabel="local workspace"
            title="Local"
            active={localActive}
            onClick={() => void controller.switchContext({ contextId: "local" })}
          >
            <Monitor className="h-4 w-4" aria-hidden />
          </RailButton>
          <div className="my-1.5 h-px w-8 bg-accent" />
        </>
      ) : null}

      {/*
        Shrinks but never grows, which is what keeps `+` against the last pin rather than
        stranded at the foot of the rail: with `flex-1` this column ate the free space and
        pushed the button down beside Settings, reading as another piece of app chrome
        instead of the end of the workspace list. Only when the pins overflow does it take
        the height back and scroll, and `min-h-0` is what allows that inside a flex column.
      */}
      <div className="flex min-h-0 w-full flex-col items-center gap-3 overflow-y-auto">
        {relayAccounts.map((account) => (
          <RelayGroup
            key={account.accountId}
            account={account}
            pins={pinnedWorkspaces.filter((pin) => pin.accountId === account.accountId)}
            active={active}
            contexts={contexts}
            onSwitch={(pin) => void controller.switchContext({ contextId: account.accountId, workspaceId: pin.workspaceId })}
          />
        ))}
      </div>

      {/*
        Outside the scrolling column above, so "last" survives a rail with more pins than fit:
        inside it, `+` scrolled away with them and the one control that is supposed to be
        permanently reachable was the first to leave.

        Ungated, and that is the whole relay entry point - there is no footer "Sign in" any
        more. `WorkspaceDialog` opens with "Add a relay..." as the only available action when
        there is no account, so the same button reads as "add a workspace" whether or not you
        have signed in yet, which is the promise a `+` at the foot of a workspace list makes.
      */}
      <div className="flex w-full shrink-0 flex-col items-center pt-3">
        <button
          type="button"
          aria-label="add workspace"
          title="Add a workspace"
          // The dashed circle became a filled one, so the hover has to go *past* the resting fill:
          // `hover:bg-accent` on top of `bg-accent` is the same colour twice and the button would
          // stop acknowledging the pointer. Same 14% step the outline button variant takes.
          className="relative flex h-9 w-9 items-center justify-center rounded-full bg-accent text-muted-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] hover:text-foreground"
          onClick={() => setAddOpen((open) => !open)}
        >
          <Plus className="h-4 w-4" aria-hidden />
        </button>
      </div>
      {addOpen ? <WorkspaceDialog onClose={() => setAddOpen(false)} /> : null}

      {/* Pinned to the foot of the rail, separated from the workspaces above it: settings is a
          global app action, not a workspace or an account. It replaced a full-width labeled
          button in the sidebar footer, which spent a row of the sidebar on something opened once. */}
      <div className="mt-auto flex w-full flex-col items-center pt-2">
        {hasRelayAccount ? <AccountMenu /> : null}
        {hasRelayAccount ? <div className="my-1.5 h-px w-8 bg-accent" /> : null}
        <button
          type="button"
          aria-label="open settings"
          title="Settings"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={onOpenSettings}
        >
          <Settings className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </nav>
  );
}

function RelayGroup({
  account,
  pins,
  active,
  contexts,
  onSwitch,
}: {
  account: PersistedRelayAccount;
  pins: PinnedWorkspace[];
  active: ActiveScope;
  contexts: Map<string, RelayContext>;
  onSwitch: (pin: PinnedWorkspace) => void;
}) {
  const host = relayLabel(account.relayUrl);
  return (
    <div className="flex w-full flex-col items-center gap-1">
      {/*
        The account, not the server. Two of your accounts can live on one relay (#194), and a group
        header showing the host would print the same three truncated characters twice with no way to
        tell which pins belonged to which of you. The host is not lost - it is in the `title`, where
        60px of rail can afford it.
      */}
      <div
        className="max-w-full truncate px-1 text-[9px] font-semibold uppercase tracking-wide text-muted-foreground"
        title={`${account.displayName} · ${host}`}
      >
        {account.displayName}
      </div>
      {pins.map((pin) => {
        const name = workspaceName(contexts, pin);
        const selected = active.contextId === account.accountId && active.workspaceId === pin.workspaceId;
        return (
          <RailButton
            key={`${pin.accountId}:${pin.workspaceId}`}
            ariaLabel={name}
            active={selected}
            onClick={() => onSwitch(pin)}
          >
            <span className="text-[11px] font-semibold">{initials(name)}</span>
          </RailButton>
        );
      })}
    </div>
  );
}

function RailButton({
  ariaLabel,
  title,
  active,
  onClick,
  children,
}: {
  ariaLabel: string;
  /** Defaults to the accessible name, which for a workspace is already the thing to show. */
  title?: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <div className="relative flex w-full justify-center">
      {active ? <span className="absolute left-0 top-1/2 h-7 w-0.5 -translate-y-1/2 rounded-r bg-primary" aria-hidden /> : null}
      <button
        type="button"
        aria-label={ariaLabel}
        title={title ?? ariaLabel}
        aria-current={active}
        className={cn(
          "flex h-10 w-10 items-center justify-center rounded-full bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
          // No ring: the selected workspace is already marked twice over - the primary bar to its
          // left, drawn above, and the fill - and a third marker was the one outline left on a
          // shell that separates by fill everywhere else. The heavier hover is for the same reason
          // as the `+` above: the resting fill *is* `accent`, so `hover:bg-accent` would be dead.
          active && "bg-accent text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]",
        )}
        onClick={onClick}
      >
        {children}
      </button>
    </div>
  );
}

function relayLabel(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

function workspaceName(
  contexts: Map<string, RelayContext>,
  pin: PinnedWorkspace,
): string {
  return contexts
    .get(pin.accountId)
    ?.org
    ?.workspaces
    .find((workspace) => workspace.workspaceId === pin.workspaceId)
    ?.name ?? pin.workspaceId;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.slice(0, 2).map((word) => word[0]).join("");
  return (letters || name.slice(0, 2)).toUpperCase();
}
