import { useState } from "react";
import { Plus } from "lucide-react";
import type { MachineInfo } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { SpawnFlow } from "./SpawnFlow.js";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.js";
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
 * Start a session on one machine, under the selected project.
 *
 * One of these per machine row, which is what replaced the single project-level `+`. The project
 * says *which* tree; the machine row says *where*; and the dialog behind this button asks for the
 * one thing neither of them fixes, the path. That is the whole reason the control moved: a relay
 * project is a name, so "spawn in this project" had no machine to aim at and the old button had to
 * either act on whichever checkout sorted first or refuse.
 *
 * Holds the `SpawnFlow` state itself rather than reporting the click upwards, and can, because it is
 * a plain button on a heading rather than an item inside a `DropdownMenuContent` - see the note on
 * `ProjectActions` for what happens to dialog state held inside one of those.
 *
 * Not gated on `host.online`: the dot beside the name already reports liveness, and a daemon that
 * reconnects between the click and Spawn is ordinary. What *is* refused is a machine with nowhere to
 * run - and it says so rather than vanishing, for the reason `SpawnFlow` states at its own button.
 */
export function MachineSpawnButton({ host, entry }: { host: HostGroup; entry?: ProjectEntry }) {
  const [open, setOpen] = useState(false);
  // A relay project can always be checked out somewhere new, so it is spawnable with no paths at
  // all - but only on a machine the roster names, because "somewhere new" is a path this user has to
  // register on a real machine and `host.known` is false for the synthetic group a session invents.
  // A local project is a registered directory, so without a path there is nothing to run in.
  const spawnable =
    entry !== undefined && (host.paths.length > 0 || (entry.orgProject !== undefined && host.known));

  if (!spawnable) {
    return (
      <button
        type="button"
        aria-label={`new session on ${host.name}`}
        title={entry ? `${entry.name} is not registered on ${host.name}` : "No project selected"}
        disabled
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground opacity-50"
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        aria-label={`new session on ${host.name}`}
        title={`New session on ${host.name}`}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        onClick={() => setOpen(true)}
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
      </button>
      {open ? (
        <SpawnFlow
          /*
            Keyed on the entry so a change of selected project gives a *fresh* dialog rather than one
            still holding a path chosen for the previous one - which would otherwise be registered as
            a checkout of the project now on screen. The modal traps focus, so this is not a click a
            reader can make; the active entry can still move underneath it when an org tree lands.
          */
          key={entry.key}
          machineId={host.machineId}
          entryName={entry.name}
          paths={host.paths}
          orgProject={entry.orgProject}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * The menu half: sharing the machines the selected project lives on.
 *
 * Rendered inside the switcher's `DropdownMenuContent`, so it returns a fragment of items rather
 * than a menu of its own - and therefore **owns no dialog state**. Selecting an item unmounts the
 * menu content and everything React rendered inside it, so a `ShareDialog` (or the `useState` that
 * decides to show one) held here would be destroyed in the same tick it was asked for, and the
 * action would silently do nothing. The choice is reported upwards instead, and the switcher opens
 * the dialog from a sibling that outlives the menu.
 */
export function ProjectActions({
  entry,
  onShare,
}: {
  entry: ProjectEntry;
  onShare: (machineId: string) => void;
}) {
  const t = useT();
  const machines = useSessionState((s) => s.machines);
  const activeServer = useSessionState(selectActiveServer);

  // §4.2.2: sharing is a relay operation on a machine the relay registry knows. In a local context
  // there is no server and no registry, so the affordance is absent rather than failing on click.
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
            aria-label={t("project.projectActions.shareAria", vars)}
            onSelect={() => onShare(machineId)}
          >
            <span className="text-sm">{t("project.projectActions.shareLabel", vars)}</span>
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
