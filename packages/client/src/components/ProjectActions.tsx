import { useState } from "react";
import { Plus } from "lucide-react";
import type { MachineInfo } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { SpawnFlow } from "./SpawnFlow.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import type { ProjectCheckout, ProjectEntry } from "./session-list.js";

/**
 * The project-level actions the retired Projects pane owned, re-homed on the switcher.
 *
 * They are split across three exports because they want three different places on screen: the menu
 * items belong in the switcher's dropdown, the `+` belongs beside its trigger where it is one click
 * away, and the reconnect prompt belongs under both, where a broken project can say so without
 * being opened.
 *
 * ## One project, several checkouts
 *
 * Over a relay one org project can be checked out on several machines, and the pane handled that by
 * drawing a `+` and a `Share` per checkout. The switcher has one row, so the plural case asks:
 * a single checkout acts immediately, several offer a menu naming machine and path. What is never
 * done is picking one silently - "spawn" landing on whichever machine sorted first is the kind of
 * mistake that is only noticed after the agent has written files.
 */

/** Start a session in the selected project. */
export function SpawnButton({ entry }: { entry?: ProjectEntry }) {
  const t = useT();
  const [spawnIn, setSpawnIn] = useState<ProjectCheckout | undefined>();
  const machines = useSessionState((s) => s.machines);
  const checkouts = entry?.checkouts ?? [];
  const label = (checkout: ProjectCheckout) => machineName(machines, checkout);

  // Disabled rather than absent: the control's place should not move as projects come and go, and
  // "there is nothing registered to spawn into" is a state worth showing rather than hiding.
  if (checkouts.length === 0) {
    return (
      <button
        type="button"
        aria-label={t("project.projectActions.newSessionAria")}
        title={entry
          ? t("project.projectActions.notRegisteredTitle", { name: entry.name })
          : t("project.projectActions.noProjectSelectedTitle")}
        disabled
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-50"
      >
        <Plus className="h-4 w-4" aria-hidden />
      </button>
    );
  }

  const only = checkouts.length === 1 ? checkouts[0] : undefined;

  return (
    <>
      {only ? (
        <button
          type="button"
          aria-label={t("project.projectActions.newSessionInAria", { name: entry!.name })}
          title={t("project.projectActions.newSessionInTitle", { name: entry!.name })}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => setSpawnIn(only)}
        >
          <Plus className="h-4 w-4" aria-hidden />
        </button>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t("project.projectActions.newSessionInAria", { name: entry!.name })}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <Plus className="h-4 w-4" aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-72">
            {checkouts.map((checkout) => (
              <DropdownMenuItem
                key={checkoutKey(checkout)}
                aria-label={t("project.projectActions.newSessionOnAria", { machine: label(checkout) })}
                className="items-start gap-2"
                onSelect={() => setSpawnIn(checkout)}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{label(checkout)}</span>
                  <span className="block truncate text-[10px] text-muted-foreground">{checkout.project.path}</span>
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {spawnIn ? (
        <SpawnFlow
          project={spawnIn.project}
          checkout={spawnIn.checkout}
          orgProject={entry?.orgProject}
          onClose={() => setSpawnIn(undefined)}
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
