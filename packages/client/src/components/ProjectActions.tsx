import { Plus } from "lucide-react";
import type { MachineInfo } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { openDraftPane } from "../workbench/openDraft.js";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import type { HostGroup, ProjectCheckout, ProjectEntry } from "./session-list.js";

/**
 * The project-level actions the retired Projects pane owned, re-homed on the switcher.
 *
 * They are split across three exports because they want three different places on screen: the menu
 * items belong in the switcher's dropdown, the `+` belongs on each machine row inside the chat list,
 * and the reconnect prompt belongs under both, where a broken project can say so without being
 * opened.
 *
 * ## One project, several machines
 *
 * Over a relay one project can be checked out on several machines - and, now that it is a name
 * rather than a directory, on none. The pane drew a `+` and a `Share` per checkout; the switcher has
 * one row, so it kept the `Share` and gave the `+` away to the machine rows, which are the only
 * surface that can name a target without guessing. What is never done is picking one silently -
 * "spawn" landing on whichever checkout sorted first is the kind of mistake that is only noticed
 * after the agent has written files.
 */


/**
 * Start a chat on one machine: create this machine's draft, or focus the one it already has.
 *
 * One of these per machine row, which is what replaced the single project-level `+`. The project
 * says *which* tree; the machine row says *where*. It used to open `SpawnFlow`, a modal that
 * collected folder / vendor / interface / worktree, spawned, and closed - leaving an empty session to
 * then type into. The composer collects all of that now (design 2026-08-21 §3.6), so this button's
 * whole job is to put the draft on screen.
 *
 * **It never creates a second draft.** One per machine (D5), so a machine that already has one is
 * *focused* rather than reset - which is what makes the button safe to press twice, and what stops a
 * stray click discarding a message somebody was in the middle of writing.
 *
 * Not gated on `host.online`, for the reason the dialog was not: the dot beside the name already
 * reports liveness, and a daemon that reconnects between opening a draft and sending it is ordinary.
 * It *is* gated on `host.known` - a synthetic group invented for a session naming a machine the
 * roster does not have has no capabilities to advertise and no owner to ask, so the strip inside a
 * draft would have nothing to offer and nothing to explain.
 *
 * There is deliberately no gate on whether anything is *registered* on the machine any more. The
 * dialog needed one, because a path was the one thing it could not obtain; the strip's `Add folder…`
 * obtains it, so a machine with nothing checked out is a machine you can now start on.
 */
export function MachineSpawnButton({ host, entry }: { host: HostGroup; entry?: ProjectEntry }) {
  const t = useT();
  const drafts = useSessionState((s) => s.drafts);
  const setDraft = useSessionState((s) => s.setDraft);
  void entry;

  if (!host.known) {
    return (
      <button
        type="button"
        aria-label={t("project.projectActions.newChatAria", { machine: host.name })}
        title={t("project.projectActions.newChatUnknown", { machine: host.name })}
        disabled
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-50 ${HIT_TARGET_24}`}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
      </button>
    );
  }

  return (
    <button
      type="button"
      aria-label={t("project.projectActions.newChatAria", { machine: host.name })}
      title={t("project.projectActions.newChatTitle", { machine: host.name })}
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground ${HIT_TARGET_24}`}
      onClick={() => {
        // Only when there is none. `setDraft` with an empty patch would merge nothing but still
        // rewrite the settings document, and - more to the point - "create or focus" has to be
        // *visibly* idempotent, which a store write on every click is not.
        if (drafts[host.machineId] === undefined) setDraft(host.machineId, {});
        void openDraftPane(host.machineId);
      }}
    >
      <Plus className="h-3.5 w-3.5" aria-hidden />
    </button>
  );
}

/**
 * The menu half: reaching the permissions of the machines the selected project lives on.
 *
 * Rendered inside the switcher's `DropdownMenuContent`, so it returns a fragment of items rather
 * than a menu of its own - and therefore **owns no dialog state**. Selecting an item unmounts the
 * menu content and everything React rendered inside it, so a modal (or the `useState` that decides
 * to show one) held here would be destroyed in the same tick it was asked for, and the action would
 * silently do nothing. The choice is reported upwards instead, and the switcher opens the dialog
 * from a sibling that outlives the menu.
 */
export function ProjectActions({
  entry,
  onPermissions,
}: {
  entry: ProjectEntry;
  onPermissions: (machineId: string) => void;
}) {
  const t = useT();
  const machines = useSessionState((s) => s.machines);
  const activeServer = useSessionState(selectActiveServer);

  // §4.2.2: permissions are a relay concept about a machine the relay registry knows. In a local
  // context there is no server and no registry, so the affordance is absent rather than failing on
  // click.
  const shareable = activeServer
    ? [...new Set(entry.checkouts.map((checkout) => checkout.project.machineId))].filter((machineId) =>
        machines.has(machineId),
      )
    : [];
  if (shareable.length === 0) return null;

  return (
    <>
      <DropdownMenuSeparator />
      {shareable.map((machineId) => {
        /*
         * One checkout or several is a plural, so it is `count` and two key variants rather than a
         * ternary per string. The branches do not differ by an "s": with one machine the project is
         * the unambiguous subject and the item names *it* ("Share…", "share cadre"), with several
         * the machine is what tells the items apart and the item names *that* ("Share Laptop…",
         * "share Laptop"). Both values go in every time; each variant uses the one it needs.
         */
        const vars = { count: shareable.length, project: entry.name, machine: machines.get(machineId)?.name ?? machineId };
        return (
          <DropdownMenuItem
            key={machineId}
            aria-label={t("project.projectActions.permissionsAria", vars)}
            onSelect={() => onPermissions(machineId)}
          >
            <span className="text-sm">{t("project.projectActions.permissionsLabel", vars)}</span>
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

/**
 * "This project cannot be driven right now, and here is the one button that might fix it."
 *
 * The pane put this under the project name; it sits under the switcher for the selected project.
 * Every unhealthy checkout gets its own button, because one org project can be reachable on one
 * machine and not on another and a single button would silently address one of them.
 */
export function ProjectHealthAction({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState((s) => s.machines);
  const broken = entry.checkouts.filter((checkout) => checkout.project.health !== "ok");
  if (broken.length === 0) return null;

  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {broken.map((checkout) => {
        // The same plural shape as share above: one broken checkout needs no machine to be told
        // apart, several do, and the machine belongs *inside* the sentence rather than concatenated
        // after it so a translation can put it where it belongs.
        const vars = { count: broken.length, project: entry.name, machine: machineName(machines, checkout) };
        return (
          <button
            key={checkoutKey(checkout)}
            type="button"
            aria-label={t("project.projectActions.reconnectAria", vars)}
            className="rounded bg-destructive/10 px-2 py-0.5 text-[10px] text-destructive hover:opacity-90"
            onClick={() => controller.reconnectProject(checkout.project.projectId)}
          >
            {checkout.project.health === "unauthenticated"
              ? t("project.projectActions.signInLabel", vars)
              : t("project.projectActions.reconnectLabel", vars)}
          </button>
        );
      })}
    </div>
  );
}

function checkoutKey(checkout: ProjectCheckout): string {
  return `${checkout.project.machineId}:${checkout.project.projectId}`;
}

/** What to call the machine a checkout is on. Falls back to the raw id, which is still an answer. */
function machineName(machines: Map<string, MachineInfo>, checkout: ProjectCheckout): string {
  const machineId = checkout.checkout?.machineId ?? checkout.project.machineId;
  return machines.get(machineId)?.name ?? machineId;
}
