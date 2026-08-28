import { useEffect, useId, useRef, useState } from "react";
import { Check, ChevronsUpDown, Plus, Settings, UserPlus } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { useT } from "../i18n/index.js";
import { AddProjectDialog, useAddProjectTarget, type AddProjectTarget } from "./AddProjectDialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { useChatListModel } from "./use-chat-list.js";
import { NewWorkspaceDialog } from "./OrgDialogs.js";
import { ProjectActions, ProjectHealthAction } from "./ProjectActions.js";
import { MachineSettingsModal } from "./machine/MachineSettingsModal.js";
import { ProjectSettingsModal } from "./project/ProjectSettingsModal.js";
import { useActiveWorkspace } from "./use-active-workspace.js";
import { WorkspaceSettingsModal, type WorkspaceSection } from "./workspace/WorkspaceSettingsModal.js";
import type { ProjectEntry } from "./session-list.js";

/**
 * The window's scope selector, and **the home of every project- and workspace-level action**.
 *
 * ## One line, and it names the project
 *
 * The scope has two levels: the workspace decides who else can see any of this and where invites
 * come from, the project decides which sessions are listed. Both were on this trigger for a while -
 * the workspace as its title, the project underneath - because the workspace had been named nowhere
 * at all and this was the only surface that could name it.
 *
 * That is no longer true, and it cost a row to keep pretending it was. The rail names the workspace:
 * the active one is highlighted, and its full name is one hover away (`WorkspaceRail`). So this
 * trigger is one line naming the **project**, which is the thing it actually selects and the thing
 * that changes often enough to be worth reading. The workspace leads its tooltip.
 *
 * The rows inside the menu are one line each for the same reason: you pick a project by name, and a
 * path under every row doubled the menu's height to disambiguate a case most workspaces do not have.
 *
 * The path is still shown, and still only here - in the trigger's tooltip and on each menu row's.
 * A session row that repeats the checkout path for every one of its rows says the same thing
 * twenty-five times and buries the thing that differs, so the rows below carry names.
 *
 * ## Why the actions are here
 *
 * They used to be in the Projects pane, which was retired because everything it *browsed* was
 * browsed somewhere else too - sessions in the chat list, projects in this switcher. Its actions
 * were not duplicated anywhere, so they had to land somewhere real rather than disappear with it:
 *
 * | action | where it is now |
 * |---|---|
 * | spawn (`+`) | one per machine row in the chat list, since a project is a name and has no machine of its own |
 * | share | `Share…` in this menu, one item per machine when a project spans several |
 * | health / reconnect | a badge on every entry, and the action on the selected one |
 * | new workspace | `New workspace…` in this menu, in a relay context |
 * | new project | `Add project…`, which already lived here |
 *
 * The retired `ConnectionBar` header arrived the same way and for the same reason: connect,
 * disconnect, the machine roster and per-machine sharing had no other home, so they became pages of
 * `WorkspaceSettingsModal`, opened from `Workspace settings…` below.
 *
 * Merge and discard did **not** come here: they act on a worktree, not on a project, and
 * `SessionHeader` offers both on the session that holds one.
 */
export function ProjectSwitcher() {
  const t = useT();
  const { entries, active } = useChatListModel();
  const setActiveProjectKey = useSessionState((s) => s.setActiveProjectKey);
  // The trigger's line is the one place that reports "there is nothing here", so it has to know
  // whether anything could have arrived yet: with no socket open, "Nothing running yet" is a
  // statement about the daemon that this client is in no position to make.
  const connection = useSessionState((s) => s.connection);
  const addTarget = useAddProjectTarget();
  const org = useSessionState((s) => s.org);
  // Only for the name in the permissions modal's heading; the menu items get theirs
  // from `ProjectActions`, which reads the same map.
  const machines = useSessionState((s) => s.machines);
  const workspace = useActiveWorkspace();
  // Snapshotted when the item is chosen, not read live while the dialog is open. The org tree
  // arrives from the relay and can change under an open dialog: read live, a tree landing mid-edit
  // would swap the form under the user's hands, re-point a submit at another workspace, or - when
  // the new tree makes the workspace read-only - unmount the dialog while it is still "open".
  //
  // Each opening carries an id so a late `onClose` from an abandoned dialog cannot close the one
  // that replaced it, and so reopening always gets fresh form state rather than the last attempt's.
  const [pending, setPending] = useState<{ id: number; target: AddProjectTarget } | undefined>();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  // A boolean rather than a section, unlike `settingsSection` below: project settings has one page, so
  // "which page" has no second answer to disagree with "is it open".
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  // Which page the settings modal opens on, and `undefined` for closed - one piece of state rather
  // than two, so "is it open" and "which page" cannot disagree.
  const [settingsSection, setSettingsSection] = useState<WorkspaceSection | undefined>();
  // Held here rather than in `ProjectActions`, which renders *inside* the menu content: Radix
  // unmounts that content the moment an item is selected, so state owned there is destroyed in
  // the same tick it is set and the dialog never appears. Same for the two above.
  const [permissionsMachine, setPermissionsMachine] = useState<string | undefined>();
  const openings = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);

  function openAdd(target: AddProjectTarget) {
    if (target.kind === "pending" || target.kind === "none") return;
    openings.current += 1;
    restoreFocus.current = true;
    setPending({ id: openings.current, target });
  }

  // The dialog is opened from a dropdown item that unmounts in the same tick, so Radix's focus
  // restore has a removed node to aim at and can drop focus on <body>. Put it back on the trigger
  // the user actually came from, after the dialog has finished tearing down.
  useEffect(() => {
    if (pending || !restoreFocus.current) return;
    restoreFocus.current = false;
    const handle = requestAnimationFrame(() => triggerRef.current?.focus());
    return () => cancelAnimationFrame(handle);
  }, [pending]);

  /**
   * "New workspace" needs only a relay context with a tree, because a user whose every workspace is
   * read-only (or who has none at all) is *precisely* the user who needs to create one. Gating it on
   * the writable-workspace verdict `useAddProjectTarget` returns would have made the first workspace
   * impossible to create from the GUI - the retired pane drew its `+` whenever a tree existed, and
   * that behaviour has to survive the move.
   *
   * There used to be a second gate beside it, for "Add checkout", on exactly that verdict. Both the
   * item and the dialog are gone: a checkout is made by starting a session in a path now, so the
   * menu no longer offers a way to register one on its own. See `OrgDialogs`.
   */
  const canCreateWorkspace = org !== undefined;
  // Not "can manage": a member opens the same pages and finds the management controls disabled, which
  // is how they learn the capability exists and whom to ask. Only the local context has no workspace
  // to invite anybody to, and there the modal drops the workspace pages itself.
  const canInvite = !workspace.local;
  /*
    What the trigger's one line does *not* say: which workspace, and where the checkout is.

    Truthiness rather than `!== undefined`, so an empty path degrades to the workspace alone instead
    of to a name with a dangling separator after it. Defensive rather than a fix for anything seen:
    `ProjectEntry.path` is optional and every producer in `session-list` supplies either a real path
    or nothing, so `""` is a shape the type permits and the code does not currently reach.
  */
  const scopeTooltip = active?.path ? `${workspace.name} - ${active.path}` : workspace.name;
  const scopeId = useId();

  return (
    <div className="p-2">
      <div className="flex min-w-0 items-center gap-1">
        <DropdownMenu>
          {/* Never disabled. It used to close when there was no project, then when there was nothing
              to add either; it now always holds `Workspace settings…`, so a disabled trigger would be
              the one state that hides the page explaining why the rest is empty. */}
          {/*
            One line, and it is the **project** -- the thing this control selects.

            It used to be two: the workspace's name over the project's. The workspace was the louder
            of the pair while being the one you change least, and it is already on screen a rail's
            width away, highlighted, with its full name on hover (`WorkspaceRail`). So it costs a
            row here to repeat something the rail already answers, and the row it costs is above a
            list that wants the height.

            The workspace is not thrown away, it is demoted: it leads the trigger's tooltip, ahead
            of the project's path. Nothing that was readable here is now unreachable -- it is one
            hover rather than always on screen, which is the right weight for a fact that changes
            about once a session.
          */}
          <DropdownMenuTrigger
            ref={triggerRef}
            aria-label={t("project.projectSwitcher.workspaceAria")}
            title={scopeTooltip}
            /*
              The tooltip's content, said again where a pointer is not required.

              `aria-label` wins over descendant text, so a screen reader hears the control's name and
              nothing of the workspace or the path -- which was true before this change too, but the
              path had at least been rendered inside the menu. `aria-describedby` adds it back as a
              *description*, announced after the name, which is what a path is: it qualifies the
              project rather than naming the control. Deliberately not folded into `aria-label`,
              which would rename a control every test locates by.
            */
            aria-describedby={scopeId}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-background px-2 py-1.5 text-left hover:bg-accent disabled:opacity-60"
          >
            {/* Falls back to the emptiness the connection can actually account for: with no socket
                open, "nothing running" is a guess about a question nobody has asked yet. */}
            <span className="min-w-0 flex-1 truncate text-sm font-medium">
              {active?.name ?? (connection === "connected" ? "Nothing running yet" : "Not connected")}
            </span>
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span id={scopeId} className="sr-only">{scopeTooltip}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-72 overflow-y-auto">
            {entries.map((entry) => (
              <DropdownMenuItem
                key={entry.key}
                aria-label={t("project.projectSwitcher.selectProjectAria", { name: entry.name })}
                /*
                  The path, for everyone who is not holding a pointer.

                  Two projects can share a name and differ only by checkout, and until this row was
                  cut to one line the path was rendered text that told them apart. A `title` alone
                  would have left that to hover, so it is also a description here (announced after
                  the name) and part of `textValue` (which is what Radix's type-to-find matches, and
                  it matched the path for free while the path was rendered).
                */
                aria-describedby={entry.path ? `${scopeId}-${entry.key}` : undefined}
                textValue={entry.path ? `${entry.name} ${entry.path}` : entry.name}
                /* `items-center`, not `items-start`: the row is one line now, so aligning to the
                   top left the check floating above a name it was meant to sit beside. */
                className="items-center gap-2"
                title={entry.path}
                onSelect={() => setActiveProjectKey(entry.key)}
              >
                <Check className={cn("h-3.5 w-3.5 shrink-0", entry.key !== active?.key && "opacity-0")} aria-hidden />
                {/* One line per project, for the reason the trigger has one: you pick a project by
                    name, and a path under every row doubled the menu's height to disambiguate a
                    case most workspaces do not have. */}
                <span className="min-w-0 flex-1 truncate text-sm">{entry.name}</span>
                <UnregisteredBadge entry={entry} />
                <HealthBadge entry={entry} />
                <span className="shrink-0 text-[10px] text-muted-foreground">{entry.sessionCount}</span>
                {entry.path ? (
                  <span id={`${scopeId}-${entry.key}`} className="sr-only">{entry.path}</span>
                ) : null}
              </DropdownMenuItem>
            ))}
            {active ? <ProjectActions entry={active} onPermissions={setPermissionsMachine} /> : null}
            <DropdownMenuSeparator />
            {/* Immediately above `Workspace settings…`, and the pair is deliberate: they are the same
                kind of item at two scopes, narrower first. Offered whenever there is a project to
                configure - a local folder included, since its one page is where a reader learns why
                it is named after its directory rather than by them. */}
            {active ? (
              <DropdownMenuItem
                aria-label={t("project.projectSwitcher.projectSettingsAria")}
                onSelect={() => setProjectSettingsOpen(true)}
              >
                <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="text-sm">{t("project.projectSwitcher.projectSettings")}</span>
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem aria-label={t("project.projectSwitcher.workspaceSettingsAria")} onSelect={() => setSettingsSection("general")}>
              <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span className="text-sm">Workspace settings…</span>
            </DropdownMenuItem>
            {canInvite ? (
              <DropdownMenuItem aria-label={t("project.projectSwitcher.invitePeopleAria")} onSelect={() => setSettingsSection("invite")}>
                <UserPlus className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="text-sm">Invite people…</span>
              </DropdownMenuItem>
            ) : null}
            {addTarget.kind === "none" && !canCreateWorkspace ? null : (
              <>
                <DropdownMenuSeparator />
                {/* Offered but inert while the workspace tree is outstanding: which operation "add"
                    means is only knowable from the tree, and guessing dispatches the wrong one. */}
                {addTarget.kind === "none" ? null : (
                  <DropdownMenuItem
                    aria-label={t("project.projectSwitcher.addProjectAria")}
                    disabled={addTarget.kind === "pending"}
                    onSelect={() => openAdd(addTarget)}
                  >
                    <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
                    <span className="text-sm">{t("project.projectSwitcher.addProject")}</span>
                    {addTarget.kind === "pending" ? (
                      <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{t("project.projectSwitcher.loadingWorkspaces")}</span>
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
      </div>
      {active ? <ProjectHealthAction entry={active} /> : null}
      {/* Outside the menu: the menu unmounts its content when an item is selected, which would take
          the dialog with it. */}
      {pending ? (
        <AddProjectDialog
          key={pending.id}
          target={pending.target}
          onClose={() => setPending((current) => (current?.id === pending.id ? undefined : current))}
        />
      ) : null}
      {workspaceOpen ? <NewWorkspaceDialog onClose={() => setWorkspaceOpen(false)} /> : null}
      {/*
        `active &&`, not just the flag: the entry is passed live from this model, so a project that
        disappears from the list - deleted, or the workspace switched underneath - takes the dialog
        with it rather than leaving it open over a project that no longer exists. Passing the live
        entry is also what makes the rename land on screen: `renameOrgProject` refetches the tree,
        this model re-derives, and the new name arrives here as a prop.
      */}
      {projectSettingsOpen && active ? (
        <ProjectSettingsModal open entry={active} onClose={() => setProjectSettingsOpen(false)} />
      ) : null}
      {settingsSection ? (
        <WorkspaceSettingsModal
          open
          initialSection={settingsSection}
          onClose={() => setSettingsSection(undefined)}
        />
      ) : null}
      {permissionsMachine ? (
        <MachineSettingsModal
          open
          machineId={permissionsMachine}
          machineName={machines.get(permissionsMachine)?.name ?? permissionsMachine}
          initialSection="permissions"
          onClose={() => setPermissionsMachine(undefined)}
        />
      ) : null}
    </div>
  );
}

/**
 * Marks the directories that were inferred from session cwds. Without the mark they read as
 * projects the user set up, and "why is this here and why can I not configure it" is the next
 * question.
 */
function UnregisteredBadge({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  if (entry.kind === "registered") return null;
  return (
    <span className="shrink-0 rounded bg-accent px-1 text-[9px] uppercase tracking-wide text-muted-foreground">
      {entry.kind === "none" ? t("project.projectSwitcher.noPathBadge") : t("project.projectSwitcher.unregisteredBadge")}
    </span>
  );
}

/**
 * A project whose VCS cannot be reached, marked in the list rather than only on the selected one.
 *
 * The badge is here and the *action* is beside the trigger because a dropdown item already has an
 * onSelect - selecting the project - and a second control inside it would make one click mean two
 * things. Marking every entry is what makes the broken one findable; selecting it is what offers
 * the fix.
 */
function HealthBadge({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  if (entry.health === "ok") return null;
  return (
    <span
      aria-label={t("project.projectSwitcher.healthAria", { name: entry.name })}
      className="shrink-0 rounded bg-destructive/10 px-1 text-[9px] uppercase tracking-wide text-destructive"
    >
      {entry.health === "unauthenticated" ? t("project.projectSwitcher.signInBadge") : t("project.projectSwitcher.offlineBadge")}
    </span>
  );
}
