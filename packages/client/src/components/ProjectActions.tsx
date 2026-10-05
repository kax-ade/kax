import type { MachineInfo } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.js";
import { openMachineSettings } from "./workspacePages/route.js";
import type { ProjectCheckout, ProjectEntry } from "./session-list.js";
import { Button } from "./ui/button.js";

/**
 * The project-level actions the retired Projects pane owned, re-homed on the switcher.
 *
 * They are split across two exports because they want two different places on screen: the menu items
 * belong in the switcher's dropdown, and the reconnect prompt belongs under it, where a broken
 * project can say so without being opened.
 *
 * ## One project, several machines
 *
 * Over a relay one project can be checked out on several machines - and, now that it is a name
 * rather than a directory, on none. The pane drew a `+` and a `Share` per checkout; the switcher has
 * one row, so it kept the `Share` and gave the `+` away. What is never done is picking a checkout
 * silently - "spawn" landing on whichever one sorted first is the kind of mistake that is only
 * noticed after the agent has written files.
 *
 * The `+` itself went to the machine rows, spent one release on the CHATS heading inferring a target,
 * and is back on the rows for good (design 2026-08-28): see {@link ./MachineNewChatButton.js}. It has
 * no home here at all now -- a project is a name, and a name cannot say where to run.
 */

/**
 * The menu half: reaching the permissions of the machines the selected project lives on.
 *
 * Rendered inside the switcher's `DropdownMenuContent`, so it returns a fragment of items rather
 * than a menu of its own. That used to mean it could **own no dialog state**: selecting an item
 * unmounts the menu content and everything React rendered inside it, so a modal -- or the
 * `useState` that decided to show one -- held here was destroyed in the same tick it was asked for,
 * and the action silently did nothing. The choice was reported upwards, and the switcher opened the
 * dialog from a sibling that outlived the menu.
 *
 * Machine settings is a workspace page now, so the request survives on its own: `openMachineSettings`
 * writes to a module-level route that no React tree owns. The item calls it here, and the switcher
 * is one piece of state and one prop lighter for it.
 */
export function ProjectActions({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState((s) => s.machines);
  const activeServer = useSessionState(selectActiveServer);
  /*
    The health fix, as menu items as well as on the card ({@link ProjectHealthAction}).

    The card used to be the only home, and it was reachable by keyboard because a click on the
    heading opened it with focus inside. That click folds the project now and the card no longer
    takes the keyboard, so without these the one button that might make a broken checkout work
    again would be pointer-only. Same labels and same call as the card's, so the two cannot drift.
  */
  const broken = entry.checkouts.filter((checkout) => checkout.project.health !== "ok");

  // §4.2.2: permissions are a relay concept about a machine the relay registry knows. In a local
  // context there is no server and no registry, so the affordance is absent rather than failing on
  // click.
  const shareable = activeServer
    ? [...new Set(entry.checkouts.map((checkout) => checkout.project.machineId))].filter((machineId) =>
        machines.has(machineId),
      )
    : [];
  if (shareable.length === 0 && broken.length === 0) return null;

  return (
    <>
      <DropdownMenuSeparator />
      {broken.map((checkout) => {
        const vars = { count: broken.length, project: entry.name, machine: machineName(machines, checkout) };
        return (
          <DropdownMenuItem
            key={`health:${checkoutKey(checkout)}`}
            aria-label={t(checkout.project.health === "unauthenticated" ? "project.projectActions.signInAria" : "project.projectActions.reconnectAria", vars)}
            className="text-destructive"
            onSelect={() => { void controller.reconnectProject(checkout.project.projectId); }}
          >
            <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">
              {checkout.project.health === "unauthenticated"
                ? t("project.projectActions.signInLabel", vars)
                : t("project.projectActions.reconnectLabel", vars)}
            </span>
          </DropdownMenuItem>
        );
      })}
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
            /* No `returnTo`: this menu hangs off the switcher, not off a page, so the way back is
               the chat underneath -- which is exactly what closing the page gives. */
            onSelect={() =>
              openMachineSettings({ machineId, machineName: vars.machine, section: "permissions" })
            }
          >
            <span className="min-w-0 flex-1 text-sm [overflow-wrap:anywhere]">{t("project.projectActions.permissionsLabel", vars)}</span>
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
          <Button
            key={checkoutKey(checkout)}
            type="button"
            size="xs"
            variant="ghost"
            aria-label={t(checkout.project.health === "unauthenticated" ? "project.projectActions.signInAria" : "project.projectActions.reconnectAria", vars)}
            // The shared compact action, keeping the destructive *tint* the chip had (a broken checkout
            // is a problem to fix, and `e2e/palette-alpha.spec.ts` holds that tint at 10%), but now with
            // the primitive's focus ring and disabled state, which the hand-rolled 20px chip lacked.
            // `h-auto whitespace-normal`: several broken checkouts put a machine name in each label, and
            // a long one has to wrap inside the card rather than push the button past its edge.
            className="h-auto min-h-7 max-w-full whitespace-normal break-words bg-destructive/10 py-1 text-left text-destructive hover:bg-destructive/15 hover:text-destructive"
            onClick={() => controller.reconnectProject(checkout.project.projectId)}
          >
            {checkout.project.health === "unauthenticated"
              ? t("project.projectActions.signInLabel", vars)
              : t("project.projectActions.reconnectLabel", vars)}
          </Button>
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
