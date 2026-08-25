import { useEffect, useRef, useState } from "react";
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
 * ## Why the workspace is the title
 *
 * This is the only surface that names the scope you are in, and the scope has two levels: the
 * workspace decides who else can see any of this and where invites come from, the project decides
 * which sessions are listed. The workspace used to be named nowhere at all - the trigger showed the
 * project and the retired header showed an endpoint - so it is the title now, and the project is the
 * subtitle beneath it.
 *
 * The path is still shown, and still only here: in the subtitle's tooltip, and on each row inside the
 * menu. A session row that repeats the checkout path for every one of its rows says the same thing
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
  // The subtitle under the trigger is the one line that reports "there is nothing here", so it has
  // to know whether anything could have arrived yet: with no socket open, "Nothing running yet" is
  // a statement about the daemon that this client is in no position to make.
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

  return (
    <div className="p-2">
      <div className="flex min-w-0 items-center gap-1">
        <DropdownMenu>
          {/* Never disabled. It used to close when there was no project, then when there was nothing
              to add either; it now always holds `Workspace settings…`, so a disabled trigger would be
              the one state that hides the page explaining why the rest is empty. */}
          <DropdownMenuTrigger
            ref={triggerRef}
            aria-label={t("project.projectSwitcher.workspaceAria")}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-background px-2 py-1.5 text-left hover:bg-accent disabled:opacity-60"
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{workspace.name}</span>
              {/* The project, with the path as its tooltip. Falls back to the emptiness the connection
                  can actually account for. */}
              <span className="block truncate text-[10px] text-muted-foreground" title={active?.path}>
                {active?.name ?? (connection === "connected" ? "Nothing running yet" : "Not connected")}
              </span>
            </span>
            <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 w-72 overflow-y-auto">
            {entries.map((entry) => (
              <DropdownMenuItem
                key={entry.key}
                aria-label={t("project.projectSwitcher.selectProjectAria", { name: entry.name })}
                className="items-start gap-2"
                onSelect={() => setActiveProjectKey(entry.key)}
              >
                <Check className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", entry.key !== active?.key && "opacity-0")} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="min-w-0 truncate text-sm">{entry.name}</span>
                    <UnregisteredBadge entry={entry} />
                    <HealthBadge entry={entry} />
                    <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{entry.sessionCount}</span>
                  </span>
                  {entry.path ? (
                    <span className="block truncate text-[10px] text-muted-foreground" title={entry.path}>{entry.path}</span>
                  ) : null}
                </span>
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
