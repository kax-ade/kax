import { useState, type ReactNode } from "react";
import { FolderTree, LogIn, MessagesSquare, Monitor, Plus, Settings, type LucideIcon } from "lucide-react";
import { usePlatform } from "../platform/context.js";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import type { ActiveScope, PersistedRelayAccount, PinnedWorkspace, RelayContext } from "../store/context.js";
import { AccountMenu } from "./AccountMenu.js";
import { AddWorkspaceDialog } from "./AddWorkspaceDialog.js";
import { LoginDialog } from "./LoginDialog.js";
import { setViewVisible, TOGGLEABLE_VIEWS, type ToggleableView } from "../workbench/sidebarViews.js";

/**
 * Icons stay here rather than in `sidebarViews.ts`: that module is imported by
 * the workbench bridge and must not pull a React icon set in behind it.
 */
const SECTION_ICONS: Record<string, LucideIcon> = {
  chat: MessagesSquare,
  explorer: FolderTree,
};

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
  const [loginOpen, setLoginOpen] = useState(false);
  const localActive = active.contextId === "local";
  // D5/D6: relay chrome is absent (not disabled) with no account, leaving exactly one relay
  // entry point - the footer "Sign in". Gated on the account list, not on the *active* account,
  // so a signed-in user merely viewing the local context keeps their relay affordances.
  const hasRelayAccount = relayAccounts.length > 0;

  return (
    <nav aria-label="workspaces" className="flex w-[60px] shrink-0 flex-col items-center bg-card py-2 text-xs">
      {/* Sidebar sections first: what the column beside the rail shows is the thing a person
          reaches for most, and it is not tied to which account or context is active. */}
      <div className="flex w-full flex-col items-center gap-1">
        {TOGGLEABLE_VIEWS.map((view) => <SectionToggle key={view.id} view={view} />)}
      </div>
      <div className="my-1.5 h-px w-8 bg-accent" />

      {platform.hasLocalDaemon ? (
        <RailButton
          ariaLabel="local workspace"
          active={localActive}
          onClick={() => void controller.switchContext({ contextId: "local" })}
        >
          <Monitor className="h-4 w-4" aria-hidden />
        </RailButton>
      ) : null}

      {platform.hasLocalDaemon ? <div className="my-1.5 h-px w-8 bg-accent" /> : null}

      <div className="flex min-h-0 w-full flex-1 flex-col items-center gap-3 overflow-y-auto">
        {relayAccounts.map((account) => (
          <RelayGroup
            key={account.relayUrl}
            account={account}
            pins={pinnedWorkspaces.filter((pin) => pin.relayUrl === account.relayUrl)}
            active={active}
            contexts={contexts}
            onSwitch={(pin) => void controller.switchContext({ contextId: account.relayUrl, workspaceId: pin.workspaceId })}
          />
        ))}

        {hasRelayAccount ? (
          <button
            type="button"
            aria-label="add workspace"
            // The dashed circle became a filled one, so the hover has to go *past* the resting fill:
            // `hover:bg-accent` on top of `bg-accent` is the same colour twice and the button would
            // stop acknowledging the pointer. Same 14% step the outline button variant takes.
            className="relative flex h-9 w-9 items-center justify-center rounded-full bg-accent text-muted-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] hover:text-foreground"
            onClick={() => setAddOpen((open) => !open)}
          >
            <Plus className="h-4 w-4" aria-hidden />
          </button>
        ) : null}
        {addOpen ? <AddWorkspaceDialog onClose={() => setAddOpen(false)} /> : null}
      </div>

      {/* Pinned to the foot of the rail, separated from the identity affordances above it: settings
          is a global app action, not a workspace or an account. It replaced a full-width labeled
          button in the sidebar footer, which spent a row of the sidebar on something opened once. */}
      <div className="mt-auto flex w-full flex-col items-center pt-2">
        {hasRelayAccount ? (
          <AccountMenu />
        ) : (
          <button
            type="button"
            aria-label="sign in"
            title="Sign in to a relay"
            className="flex h-9 w-9 items-center justify-center rounded-full bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setLoginOpen(true)}
          >
            <LogIn className="h-4 w-4" aria-hidden />
          </button>
        )}
        <div className="my-1.5 h-px w-8 bg-accent" />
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
      {loginOpen ? <LoginDialog onClose={() => setLoginOpen(false)} /> : null}
    </nav>
  );
}

/**
 * Show/hide one sidebar view.
 *
 * The sections are now VS Code views in the sidebar part, so the truth is
 * `IViewsService`, not component state - the click calls `openView`/`closeView`.
 * The store write stays because it is what **persists** the preference
 * (`cadre.settings` -> `sidebarSections`), and `AppShell` subscribes to
 * `onDidChangeViewVisibility` to write it back when a pane is collapsed from VS
 * Code's own menu. So the store mirrors the service; it does not drive it.
 */
function SectionToggle({ view }: { view: ToggleableView }) {
  const visible = useSessionState((s) => s.sidebarSections[view.id]);
  const setSidebarSection = useSessionState((s) => s.setSidebarSection);
  const Icon = SECTION_ICONS[view.id] ?? FolderTree;
  return (
    <button
      type="button"
      aria-label={`toggle ${view.label.toLowerCase()}`}
      aria-pressed={visible}
      title={view.label}
      className={cn(
        "flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground",
        // The shown state rests on the same wash the hover uses, so it needs its own, heavier
        // hover - `twMerge` keeps the later `hover:bg-*` - or the pointer stops being acknowledged
        // on exactly the button a person is most likely to aim at. Same 14% step as `ui/button.tsx`.
        visible && "bg-accent text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]",
      )}
      onClick={() => {
        setSidebarSection(view.id, !visible);
        void setViewVisible(view.viewId, !visible);
      }}
    >
      <Icon className="h-4 w-4" aria-hidden />
    </button>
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
  return (
    <div className="flex w-full flex-col items-center gap-1">
      <div className="max-w-full truncate px-1 text-[9px] font-semibold uppercase tracking-wide text-muted-foreground">
        {relayLabel(account.relayUrl)}
      </div>
      {pins.map((pin) => {
        const name = workspaceName(contexts, pin);
        const selected = active.contextId === account.relayUrl && active.workspaceId === pin.workspaceId;
        return (
          <RailButton
            key={`${pin.relayUrl}:${pin.workspaceId}`}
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
  active,
  onClick,
  children,
}: {
  ariaLabel: string;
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
        aria-current={active}
        className={cn(
          "flex h-10 w-10 items-center justify-center rounded-full bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
          // No ring: the selected workspace is already marked twice over - the primary bar to its
          // left, drawn above, and the fill - and a third marker was the one outline left on a
          // shell that separates by fill everywhere else. The heavier hover is for the same reason
          // as `SectionToggle`: the resting fill *is* `accent`, so `hover:bg-accent` would be dead.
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
    .get(pin.relayUrl)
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
