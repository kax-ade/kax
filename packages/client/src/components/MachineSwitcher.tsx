import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronsUpDown, Plus, Settings, UserPlus } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { useT } from "../i18n/index.js";
import { AddProjectDialog, useAddProjectTarget, type AddProjectTarget } from "./AddProjectDialog.js";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import { NewWorkspaceDialog } from "./OrgDialogs.js";
import { openMachineSettings, openWorkspacePage } from "./workspacePages/route.js";
import { useActiveWorkspace } from "./use-active-workspace.js";
import { MachineAccessMark } from "./MachineSharingToggle.js";
import { CachedBadge } from "./MachineRowMarks.js";
import { MachineNewChatButton } from "./MachineNewChatButton.js";
import { useMachineSessionView } from "./useMachineSessionView.js";
import { FOCUS_RING_INSET } from "./ui/focus.js";
import type { HostGroup } from "./session-list.js";
import { MACHINE_SESSION_PAGE_SIZES, type MachineSessionWindow } from "../store/machineSessionView.js";
import { useMachineRoster } from "./use-sidebar-tree.js";
import { EYEBROW } from "./ui/typography.js";
import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";

/**
 * **The window's scope selector, naming the machine the sidebar is showing.**
 *
 * It stands where `ProjectSwitcher` stood, and the exchange is the whole of the 2026-09-12 redesign:
 * the machine is the axis a reader *switches between*, the project is the axis they *navigate by*,
 * and the old arrangement had them the wrong way round. A single-machine user -- the normal case --
 * got one machine heading over an undifferentiated list, while the project structure that would have
 * organised it was folded away inside a dropdown.
 *
 * # One machine at a time
 *
 * Deliberately single-select, with no "all machines" entry. The cost is real and is accepted: a
 * project checked out on two boxes is read one box at a time. What is bought for it is that every
 * heading below can be a project rather than a machine, and that the rows under a heading are all
 * startable in the same place.
 *
 * # Why the list preferences are in this menu
 *
 * `groupBy`, `sort` and `window` are per machine, and the row they used to sit on (`MachineRowMenu`,
 * right-clicked) no longer exists -- there is no machine row when the machine is the selector. This
 * is the one control that knows which machine they apply to, so this is where they live. They are
 * under a separator and below the roster, because picking a machine is what the control is *for* and
 * tuning its list is what you do once you are there.
 *
 * # Everything else that had no other home
 *
 * `ProjectSwitcher` carried the project- and workspace-level actions, and retiring it would have
 * taken them with it. `Add project…` comes here because a project is added *to a machine*, and this
 * names the machine. `Workspace settings…`, `Invite people…` and `New workspace…` come here because
 * that is where they already were; the project-scoped ones (`Project settings…`, `Share…`, health)
 * went the other way, down onto the project heading that now exists to hold them.
 */
export function MachineSwitcher() {
  const { machine, machines } = useMachineRoster();
  const setActiveMachineId = useSessionState((s) => s.setActiveMachineId);
  return <MachineSwitcherView machines={machines} active={machine} onSelect={setActiveMachineId} />;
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
}: {
  machines: { online: HostGroup[]; offline: HostGroup[] };
  active?: HostGroup;
  onSelect: (machineId: string) => void;
}) {
  const t = useT();
  const connection = useSessionState((s) => s.connection);
  const snapshotTakenAt = useSessionState((s) => s.snapshotTakenAt);
  const addTarget = useAddProjectTarget();
  const org = useSessionState((s) => s.org);
  const workspace = useActiveWorkspace();
  const view = useMachineSessionView(active?.machineId ?? "");
  const [pending, setPending] = useState<{ id: number; target: AddProjectTarget } | undefined>();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const openings = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const scopeId = useId();

  function openAdd(target: AddProjectTarget) {
    if (target.kind === "pending" || target.kind === "none") return;
    openings.current += 1;
    restoreFocus.current = true;
    setPending({ id: openings.current, target });
  }

  // The dialog is opened from a dropdown item that unmounts in the same tick, so Radix's focus
  // restore has a removed node to aim at and can drop focus on <body>. Put it back on the trigger
  // the user actually came from, after the dialog has finished tearing down. (Carried over from
  // `ProjectSwitcher`, where it was found the hard way.)
  useEffect(() => {
    if (pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    const handle = requestAnimationFrame(() => triggerRef.current?.focus());
    return () => cancelAnimationFrame(handle);
  }, [pending]);

  const canCreateWorkspace = org !== undefined;
  const canInvite = !workspace.local;
  const entries = [...machines.online, ...machines.offline];
  /*
    What the one line says when there is no machine to name, and it distinguishes the two reasons
    there might not be. With no socket open, "no machines" is a statement about the roster that this
    client is in no position to make -- the same distinction `ProjectSwitcher` drew for projects.
  */
  const label = active?.name
    ?? (connection === "connected" ? t("project.machineSwitcher.noMachines") : t("project.machineSwitcher.notConnected"));
  const scopeTooltip = active ? `${workspace.name} - ${active.name}` : workspace.name;

  return (
    <div className="p-2">
      <div className="flex min-w-0 items-center gap-1">
        <DropdownMenu>
          <DropdownMenuTrigger
            ref={triggerRef}
            aria-label={t("project.machineSwitcher.trigger")}
            title={scopeTooltip}
            aria-describedby={scopeId}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-background px-2 py-1.5 text-left hover:bg-accent"
          >
            {/* The access mark leads the trigger, where it led the machine row it replaces: a mark
                saying whether you may *use* this machine belongs in front of its name. The fixed box
                is what stops the name shifting 12px once `GET /machines/access` answers. */}
            <span className="flex h-3 w-3 shrink-0 items-center justify-center">
              {active ? <MachineAccessMark machineId={active.machineId} interactive={false} /> : null}
            </span>
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
            {active ? <CachedBadge seeded={active.seeded} takenAt={snapshotTakenAt} /> : null}
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span id={scopeId} className="sr-only">{scopeTooltip}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[min(32rem,var(--radix-dropdown-menu-content-available-height,32rem))] w-72 overflow-y-auto">
            {/* Radio items: which machine is selected is said (aria-checked), not only drawn by a
                hidden checkmark. Selecting still closes the menu - this is a choice, not a setting. */}
            <DropdownMenuPrimitive.RadioGroup value={active?.machineId ?? ""} onValueChange={onSelect}>
            {entries.map((host) => (
              <DropdownMenuPrimitive.RadioItem
                key={host.machineId}
                value={host.machineId}
                aria-label={t("project.machineSwitcher.selectMachineAria", { name: host.name })}
                // The liveness word is read with the name, which the label would otherwise hide.
                aria-describedby={`${scopeId}-access-${host.machineId} ${scopeId}-live-${host.machineId}`}
                className={`relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none transition-colors focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 ${FOCUS_RING_INSET}`}
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", host.machineId !== active?.machineId && "opacity-0")} aria-hidden />
                {/*
                  Whether you may *use* this machine, on every row rather than only on the one in
                  scope. The list this replaced marked every refused machine at once; a mark only on
                  the selection would make "which of these can I actually work on" a question you
                  answer by selecting them one at a time.
                */}
                <span data-slot="access" id={`${scopeId}-access-${host.machineId}`} className="flex h-3 w-3 shrink-0 items-center justify-center">
                  <MachineAccessMark machineId={host.machineId} interactive={false} />
                </span>
                <span data-slot="name" className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{host.name}</span>
                {/*
                  Liveness as a word per row rather than as the ONLINE/OFFLINE headings the chat list
                  used to stack. The headings existed because the roster was the list; here the
                  roster is a menu a reader opens to pick one thing, and eleven rows under two
                  headings is a heavier structure than eleven rows that each say where they stand.

                  **Three states, not two.** `online` is a required boolean, so a machine the roster
                  never described carries `false` and there is no value meaning "nobody told us" --
                  which is what `known` is for. Printing the boolean alone reported a box as down on
                  no evidence at all, the very claim the chat list's old headings were careful to
                  walk back with a `title`. A word can carry the third state; a colour could not.
                */}
                <span data-slot="liveness" id={`${scopeId}-live-${host.machineId}`} className="shrink-0 text-xs text-muted-foreground">
                  {!host.known
                    ? t("session.chatList.machineLivenessUnknown")
                    : host.online
                      ? t("project.machineSwitcher.online")
                      : t("project.machineSwitcher.offline")}
                </span>
              </DropdownMenuPrimitive.RadioItem>
            ))}
            </DropdownMenuPrimitive.RadioGroup>
            {active ? (
              <>
                <DropdownMenuSeparator />
                {/*
                  The per-machine list preferences, which had no home once the machine row went away.
                  Segmented rows rather than nested submenus: there are two or three choices each,
                  and a submenu would hide a two-way switch behind a hover.
                */}
                <DropdownMenuLabel id={`${scopeId}-groupby`} className={EYEBROW}>
                  {t("project.machineSwitcher.groupBy")}
                </DropdownMenuLabel>
                <Segmented
                  labelledBy={`${scopeId}-groupby`}
                  value={view.groupBy}
                  options={[
                    { value: "project", label: t("project.machineSwitcher.groupByProject") },
                    { value: "folder", label: t("project.machineSwitcher.groupByFolder") },
                  ]}
                  onChange={(next) => view.setGroupBy(next as "project" | "folder")}
                />
                <p className="px-2 pb-1 text-xs text-muted-foreground">
                  {t("project.machineSwitcher.groupByHint")}
                </p>
                <DropdownMenuLabel id={`${scopeId}-sortby`} className={EYEBROW}>
                  {t("project.machineSwitcher.sortBy")}
                </DropdownMenuLabel>
                <Segmented
                  labelledBy={`${scopeId}-sortby`}
                  value={view.sort}
                  options={[
                    { value: "activity", label: t("project.machineSwitcher.sortActivity") },
                    { value: "created", label: t("project.machineSwitcher.sortCreated") },
                  ]}
                  onChange={(next) => view.setSort(next as "activity" | "created")}
                />
                <DropdownMenuLabel id={`${scopeId}-show`} className={EYEBROW}>
                  {t("project.machineSwitcher.show")}
                </DropdownMenuLabel>
                <Segmented
                  labelledBy={`${scopeId}-show`}
                  value={view.window}
                  options={[
                    { value: "7d", label: t("session.chatList.window7d") },
                    { value: "1m", label: t("session.chatList.window1m") },
                    { value: "all", label: t("session.chatList.windowAll") },
                  ]}
                  onChange={(next) => view.setWindow(next as MachineSessionWindow)}
                />
                <DropdownMenuLabel id={`${scopeId}-batch`} className={EYEBROW}>
                  {t("project.machineSwitcher.batch")}
                </DropdownMenuLabel>
                <Segmented
                  labelledBy={`${scopeId}-batch`}
                  value={String(view.pageSize)}
                  options={MACHINE_SESSION_PAGE_SIZES.map((size) => ({ value: String(size), label: String(size) }))}
                  onChange={(next) => view.setPageSize(Number(next))}
                />
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => openMachineSettings({ machineId: active.machineId, machineName: active.name, section: "general" })}>
                  <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="text-sm">{t("project.machineSwitcher.machineSettings")}</span>
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuSeparator />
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
            {addTarget.kind === "none" && !canCreateWorkspace ? null : (
              <>
                <DropdownMenuSeparator />
                {addTarget.kind === "none" ? null : (
                  <DropdownMenuItem
                    aria-label={t("project.projectSwitcher.addProjectAria")}
                    disabled={addTarget.kind === "pending"}
                    onSelect={() => openAdd(addTarget)}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="text-sm">{t("project.projectSwitcher.addProject")}</span>
                    {addTarget.kind === "pending" ? (
                      <span className="ml-auto shrink-0 text-xs text-muted-foreground">{t("project.projectSwitcher.loadingWorkspaces")}</span>
                    ) : null}
                  </DropdownMenuItem>
                )}
                {canCreateWorkspace ? (
                  <DropdownMenuItem aria-label={t("project.projectSwitcher.newWorkspaceAria")} onSelect={() => setWorkspaceOpen(true)}>
                    <span className="text-sm">{t("project.projectSwitcher.newWorkspace")}</span>
                  </DropdownMenuItem>
                ) : null}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {/*
          The `+` beside the trigger, not inside the menu: starting a chat is the most common thing
          done to a machine and a menu would put two clicks in front of it. Every project heading
          below carries its own `+` for a chat *in that project*; this one leaves the folder to the
          composer, which is what a machine-level new chat has always meant.
        */}
        {active ? <MachineNewChatButton machineId={active.machineId} name={active.name} known={active.known} /> : null}
      </div>
      {/* Outside the menu: Radix unmounts the menu content when an item is selected, which would
          take a dialog owned in there with it. */}
      {pending ? (
        <AddProjectDialog
          key={pending.id}
          target={pending.target}
          onClose={() => setPending((current) => (current?.id === pending.id ? undefined : current))}
        />
      ) : null}
      {workspaceOpen ? <NewWorkspaceDialog onClose={() => setWorkspaceOpen(false)} /> : null}
    </div>
  );
}

/**
 * A two- or three-way choice rendered inline in the menu.
 *
 * **Menu radio items, drawn as a segmented row.** They used to be `role="radio"` buttons placed
 * inside the menu, which a pointer could use and a keyboard could not: Radix's menu owns focus, moves
 * it only between registered items with the arrow keys and suppresses Tab, so the buttons were never
 * reachable without a script calling `.focus()`. As `RadioItem`s they are in the menu's arrow-key
 * order, and `onSelect` is prevented so that choosing one still does **not** dismiss the menu: these
 * are the current value of a setting, not commands, and a reader can change the grouping and then
 * the horizon without reopening it.
 */
function Segmented({
  value,
  options,
  onChange,
  labelledBy,
}: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  /**
   * The id of the label directly above this group — **not optional in spirit**.
   *
   * Three of these sit in one menu and their options are three unrelated vocabularies. Unnamed, a
   * screen reader announces "radio group" three times and gives a reader no way to tell the sort
   * from the horizon; the word is already on screen a row above, and this is what connects them.
   * The machine settings page's equivalent controls have always been named.
   */
  labelledBy: string;
}) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      value={value}
      onValueChange={onChange}
      aria-labelledby={labelledBy}
      className="flex gap-0.5 px-2 pb-1"
    >
      {options.map((option) => (
        <DropdownMenuPrimitive.RadioItem
          key={option.value}
          value={option.value}
          onSelect={(event) => event.preventDefault()}
          className={cn(
            `flex-1 cursor-default select-none rounded px-2 py-1 text-center text-xs outline-none focus:bg-accent ${FOCUS_RING_INSET}`,
            "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
            "data-[state=checked]:bg-accent data-[state=checked]:font-medium data-[state=checked]:text-accent-foreground",
          )}
        >
          {option.label}
        </DropdownMenuPrimitive.RadioItem>
      ))}
    </DropdownMenuPrimitive.RadioGroup>
  );
}

