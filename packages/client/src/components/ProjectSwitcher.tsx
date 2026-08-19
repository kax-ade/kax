import { useEffect, useRef, useState } from "react";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { useT } from "../i18n/index.js";
import { AddProjectDialog, useAddProjectTarget, type AddProjectTarget } from "./AddProjectDialog.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { useChatListModel } from "./use-chat-list.js";
import { AddCheckoutDialog, NewWorkspaceDialog } from "./OrgDialogs.js";
import { ProjectActions, ProjectHealthAction, SpawnButton } from "./ProjectActions.js";
import { ShareDialog } from "./ShareDialog.js";
import type { ProjectEntry } from "./session-list.js";

/**
 * The window's scope selector, and **the home of every project-level action**.
 *
 * It is also the only place a path is shown. A session row that repeats the checkout path for every
 * one of its rows says the same thing twenty-five times and buries the thing that differs, so the
 * path lives here, in the title, and the rows below carry names.
 *
 * ## Why the actions are here
 *
 * They used to be in the Projects pane, which was retired because everything it *browsed* was
 * browsed somewhere else too - sessions in the chat list, projects in this switcher. Its actions
 * were not duplicated anywhere, so they had to land somewhere real rather than disappear with it:
 *
 * | action | where it is now |
 * |---|---|
 * | spawn (`+`) | the button beside the trigger, scoped to the selected project |
 * | share | `Share…` in this menu, one item per machine when a project spans several |
 * | health / reconnect | a badge on every entry, and the action on the selected one |
 * | new workspace | `New workspace…` in this menu, in a relay context |
 * | new project | `Add project…`, which already lived here |
 * | add checkout | `Add checkout…` in this menu, for an org project the user may write to |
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
  // Snapshotted when the item is chosen, not read live while the dialog is open. The org tree
  // arrives from the relay and can change under an open dialog: read live, a tree landing mid-edit
  // would swap the form under the user's hands, re-point a submit at another workspace, or - when
  // the new tree makes the workspace read-only - unmount the dialog while it is still "open".
  //
  // Each opening carries an id so a late `onClose` from an abandoned dialog cannot close the one
  // that replaced it, and so reopening always gets fresh form state rather than the last attempt's.
  const [pending, setPending] = useState<{ id: number; target: AddProjectTarget } | undefined>();
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  // Snapshotted for the same reason as `pending`: the org project the user pointed at, not
  // whatever the tree says is selected by the time they press Add.
  const [checkoutFor, setCheckoutFor] = useState<ProjectEntry["orgProject"]>();
  // Held here rather than in `ProjectActions`, which renders *inside* the menu content: Radix
  // unmounts that content the moment an item is selected, so state owned there is destroyed in
  // the same tick it is set and the dialog never appears.
  const [shareMachine, setShareMachine] = useState<string | undefined>();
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
   * The two org gates, which are deliberately **not** the same condition.
   *
   * "Add checkout" attaches to a project inside a workspace, so it needs a workspace this user may
   * write to - exactly `useAddProjectTarget`'s `org` verdict.
   *
   * "New workspace" needs only a relay context with a tree, because a user whose every workspace is
   * read-only (or who has none at all) is *precisely* the user who needs to create one. Gating both
   * on the writable-workspace verdict would have made the first workspace impossible to create from
   * the GUI - the retired pane drew its `+` whenever a tree existed, and that behaviour has to
   * survive the move.
   */
  const canAddCheckout = addTarget.kind === "org";
  const canCreateWorkspace = org !== undefined;

  return (
    <div className="p-2">
      <div className="flex min-w-0 items-center gap-1">
        <DropdownMenu>
          {/* Open whenever there is anything in it. It used to be disabled on an empty project list;
              "Add project" lives in this menu now, so that would leave a user with nothing registered
              no way to register anything. It closes again only when the menu would be truly empty. */}
          <DropdownMenuTrigger
            ref={triggerRef}
            aria-label={t("project.projectSwitcher.triggerAria")}
            disabled={entries.length === 0 && addTarget.kind === "none" && !canCreateWorkspace}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-md bg-background px-2 py-1.5 text-left hover:bg-accent disabled:opacity-60"
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{active?.name ?? t("project.projectSwitcher.noProject")}</span>
              <span className="block truncate text-[10px] text-muted-foreground" title={active?.path}>
                {active?.path ?? (connection === "connected" ? t("project.projectSwitcher.nothingRunning") : t("project.projectSwitcher.notConnected"))}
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
            {active ? <ProjectActions entry={active} onShare={setShareMachine} /> : null}
            {addTarget.kind === "none" && !canCreateWorkspace ? null : (
              <>
                {entries.length > 0 ? <DropdownMenuSeparator /> : null}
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
                {canAddCheckout && active?.orgProject ? (
                  <DropdownMenuItem
                    aria-label={t("project.projectSwitcher.addCheckoutAria")}
                    onSelect={() => setCheckoutFor(active.orgProject)}
                  >
                    <span className="text-sm">{t("project.projectSwitcher.addCheckout")}</span>
                  </DropdownMenuItem>
                ) : null}
                {canCreateWorkspace ? (
                  <DropdownMenuItem aria-label={t("project.projectSwitcher.newWorkspaceAria")} onSelect={() => setWorkspaceOpen(true)}>
                    <span className="text-sm">{t("project.projectSwitcher.newWorkspace")}</span>
                  </DropdownMenuItem>
                ) : null}
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        {/* Outside the menu: starting a conversation in the selected project is the sidebar's most
            frequent action, and one behind a dropdown is one too many. */}
        <SpawnButton entry={active} />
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
      {checkoutFor ? <AddCheckoutDialog project={checkoutFor} onClose={() => setCheckoutFor(undefined)} /> : null}
      {shareMachine ? <ShareDialog machineId={shareMachine} onClose={() => setShareMachine(undefined)} /> : null}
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
