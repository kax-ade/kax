import { useId, useState, type ReactNode } from "react";
import { Check, ChevronsUpDown, Puzzle, Settings, UserPlus } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { useT } from "../i18n/index.js";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import { NewWorkspaceDialog } from "./OrgDialogs.js";
import { openPluginStore, openWorkspacePage } from "./workspacePages/route.js";
import { useActiveWorkspace } from "./use-active-workspace.js";
import { Tooltip } from "./ui/tooltip.js";
import { navBlocked, SearchButton } from "./WorkspaceNav.js";
import { MachineAccessMark } from "./MachineSharingToggle.js";
import { CachedBadge } from "./MachineRowMarks.js";
import { ThisMachineBadge, useThisMachineId } from "./ThisMachineBadge.js";
import { FOCUS_RING_INSET } from "./ui/focus.js";
import type { HostGroup } from "./session-list.js";
import { useMachineRoster } from "./use-sidebar-tree.js";
import { Menu as DropdownMenuPrimitive } from "@base-ui/react/menu";

/** Select the machine shown in the sidebar. */
export function MachineSwitcher() {
  const { machine, machines } = useMachineRoster();
  const setActiveMachineId = useSessionState((s) => s.setActiveMachineId);
  /*
    Search follows the selector on its row (owner, 2026-10-28). The chat-list toggle that used to lead
    it went up to the sidebar's head row (`SidebarHead`), beside the brand.
  */
  return <MachineSwitcherView machines={machines} active={machine} onSelect={setActiveMachineId} trailing={<SearchButton />} />;
}

/**
 * The switcher's body, taking its roster as a prop.
 *
 * Split from the hook above so the component can be rendered in a test and a scenario against a
 * fixed roster, without a store that has to be driven into the right shape first.
 */
export function MachineSwitcherView({
  machines,
  active,
  onSelect,
  trailing,
}: {
  machines: { online: HostGroup[]; offline: HostGroup[] };
  active?: HostGroup;
  onSelect: (machineId: string) => void;
  /** Drawn last in the row, after the selector: the search button. */
  trailing?: ReactNode;
}) {
  const t = useT();
  const connection = useSessionState((s) => s.connection);
  const snapshotTakenAt = useSessionState((s) => s.snapshotTakenAt);
  const org = useSessionState((s) => s.org);
  const workspace = useActiveWorkspace();
  const boundMachineId = useThisMachineId();
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const updates = useSessionState((s) => s.pluginUpdateCount);
  const storeBlocked = navBlocked(contextKind, connection);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const scopeId = useId();
  const storeReasonId = `${scopeId}-plugin-store-reason`;

  const canCreateWorkspace = org !== undefined;
  const canInvite = !workspace.local;
  const entries = [...machines.online, ...machines.offline];
  const isThisMachine = (host: HostGroup) => workspace.local
    ? entries.length === 1 && host.name !== "This machine"
    : host.machineId === boundMachineId;
  /*
    What the one line says when there is no machine to name, and it distinguishes the two reasons
    there might not be. With no socket open, "no machines" is a statement about the roster that this
    client is in no position to make -- the same distinction `ProjectSwitcher` drew for projects.
  */
  const label = active?.name
    ?? (connection === "connected" ? t("project.machineSwitcher.noMachines") : t("project.machineSwitcher.notConnected"));
  const scopeTooltip = active
    ? `${workspace.name} - ${active.name}${isThisMachine(active) ? ` (${t("session.chatList.thisMachineBadge")})` : ""}`
    : workspace.name;

  return (
    <div className="p-2 pt-0">
      <div className="flex min-w-0 items-center gap-1">
        <DropdownMenu>
          <Tooltip label={scopeTooltip} side="bottom" anchorClassName="min-w-0 flex-1">
          <DropdownMenuTrigger
            aria-label={t("project.machineSwitcher.trigger")}
            aria-describedby={scopeId}
            className="flex w-full min-w-0 items-center gap-2 rounded-md bg-background px-2 py-1.5 text-left hover:bg-accent"
          >
            {/* The access mark leads the trigger, where it led the machine row it replaces: a mark
                saying whether you may *use* this machine belongs in front of its name. The fixed box
                is what stops the name shifting 12px once `GET /machines/access` answers. */}
            <span className="flex h-3 w-3 shrink-0 items-center justify-center">
              {active ? <MachineAccessMark machineId={active.machineId} interactive={false} /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
            {active && isThisMachine(active) ? <ThisMachineBadge /> : null}
            {active ? <CachedBadge seeded={active.seeded} takenAt={snapshotTakenAt} /> : null}
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span id={scopeId} className="sr-only">{scopeTooltip}</span>
          </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent align="start" className="max-h-[min(32rem,var(--available-height,32rem))] w-72 overflow-y-auto">
            {/* Radio items: which machine is selected is said (aria-checked), not only drawn by a
                hidden checkmark. Selecting still closes the menu - this is a choice, not a setting. */}
            <DropdownMenuPrimitive.RadioGroup value={active?.machineId ?? ""} onValueChange={onSelect}>
            {entries.map((host) => (
              <DropdownMenuPrimitive.RadioItem
                key={host.machineId}
                value={host.machineId}
                aria-label={t("project.machineSwitcher.selectMachineAria", { name: host.name })}
                // The liveness word is read with the name, which the label would otherwise hide.
                aria-describedby={`${scopeId}-access-${host.machineId} ${scopeId}-live-${host.machineId} ${scopeId}-cached-${host.machineId}${isThisMachine(host) ? ` ${scopeId}-here-${host.machineId}` : ""}`}
                closeOnClick
                className={`relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none transition-colors data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 ${FOCUS_RING_INSET}`}
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", host.machineId !== active?.machineId && "opacity-0")} aria-hidden />
                {/*
                  Whether you may *use* this machine, on every row rather than only on the one in
                  scope. The list this replaced marked every refused machine at once; a mark only on
                  the selection would make "which of these can I actually work on" a question you
                  answer by selecting them one at a time.
                */}
                <span className="min-w-0 flex-1">
                  <Tooltip label={host.name} anchorClassName="block min-w-0">
                    <span data-slot="name" className="block truncate text-sm font-medium">{host.name}</span>
                  </Tooltip>
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    <span data-slot="access" id={`${scopeId}-access-${host.machineId}`} className="inline-flex h-3 w-3 shrink-0 items-center justify-center empty:hidden">
                      <MachineAccessMark machineId={host.machineId} interactive={false} />
                    </span>
                    {isThisMachine(host) ? <span id={`${scopeId}-here-${host.machineId}`}><ThisMachineBadge /></span> : null}
                    <span className="empty:hidden" id={`${scopeId}-cached-${host.machineId}`}>
                      <CachedBadge seeded={host.seeded} takenAt={snapshotTakenAt} />
                    </span>
                    <span data-slot="liveness" id={`${scopeId}-live-${host.machineId}`} className="truncate">
                      {!host.known
                        ? t("session.chatList.machineLivenessUnknown")
                        : t(host.online ? "project.machineSwitcher.online" : "project.machineSwitcher.offline")}
                    </span>
                  </span>
                </span>
              </DropdownMenuPrimitive.RadioItem>
            ))}
            </DropdownMenuPrimitive.RadioGroup>
            {entries.length > 0 ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              aria-disabled={storeBlocked || undefined}
              aria-describedby={storeBlocked ? storeReasonId : undefined}
              onSelect={(event) => {
                if (storeBlocked) {
                  event.preventDefault();
                  return;
                }
                openPluginStore(active?.machineId);
              }}
            >
              <Puzzle className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="text-sm">{t("workspace.nav.plugins")}</span>
              {updates > 0 ? (
                <span data-testid="plugin-update-badge"
                  aria-label={t("workspace.pluginStore.catalogUpdatesAria", { count: updates })}
                  className="ml-auto shrink-0 rounded-full bg-accent px-1.5 text-2xs font-medium text-foreground">
                  {updates}
                </span>
              ) : null}
            </DropdownMenuItem>
            {storeBlocked ? <span id={storeReasonId} className="sr-only">{t("workspace.nav.needsEngine")}</span> : null}
            <DropdownMenuItem aria-label={t("project.projectSwitcher.workspaceSettingsAria")} onSelect={() => openWorkspacePage("settings")}>
              <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="text-sm">{t("project.projectSwitcher.workspaceSettings")}</span>
            </DropdownMenuItem>
            {canInvite ? (
              <DropdownMenuItem aria-label={t("project.projectSwitcher.invitePeopleAria")} onSelect={() => openWorkspacePage("settings", "invite")}>
                <UserPlus className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="text-sm">{t("project.projectSwitcher.invitePeople")}</span>
              </DropdownMenuItem>
            ) : null}
            {canCreateWorkspace ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem aria-label={t("project.projectSwitcher.newWorkspaceAria")} onSelect={() => setWorkspaceOpen(true)}>
                  <span className="text-sm">{t("project.projectSwitcher.newWorkspace")}</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {/*
          No `+` here any more. It started a chat on this machine, and sat on the switcher's own row
          where it read as part of the machine control; that is the nav's **New chat** row now
          (`WorkspaceNav`), which names the machine in its tooltip.
        */}
        {trailing}
      </div>
      {/* Outside the menu: Radix unmounts the menu content when an item is selected, which would
          take a dialog owned in there with it. */}
      {workspaceOpen ? <NewWorkspaceDialog onClose={() => setWorkspaceOpen(false)} /> : null}
    </div>
  );
}

