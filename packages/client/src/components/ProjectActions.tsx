import { useId } from "react";
import { Plus } from "lucide-react";
import type { MachineInfo } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { useNewChatTarget, useOpenNewChat } from "./newChat.js";
import { DropdownMenuItem, DropdownMenuSeparator } from "./ui/dropdown-menu.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import type { HostGroup, ProjectCheckout, ProjectEntry } from "./session-list.js";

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
 * The `+` itself went to the machine rows, and has since moved on again: to the CHATS heading, with
 * the per-machine version inside each machine's `...` (design 2026-08-28). Both live in
 * {@link ../newChat.js}, which owns the one behaviour they share.
 */

/**
 * The `+` on the CHATS heading: a new chat, without first naming a machine.
 *
 * It replaces one `+` per machine row, which was the surface that could name a target without
 * guessing - and that is exactly what this has to do instead, so it does the guessing in the open:
 * {@link useNewChatTarget} applies four ordered rules and answers `undefined` rather than picking
 * something indefensible. Disabled in that case, with a sentence saying what would fix it.
 *
 * There is deliberately no gate on whether anything is *registered* on the target. The old spawn
 * dialog needed one, because a path was the one thing it could not obtain; the composer's
 * `Add folder…` obtains it, so a machine with nothing checked out is a machine you can start on.
 */
export function NewChatButton({ hosts }: { hosts: readonly HostGroup[] }) {
  const t = useT();
  const openNewChat = useOpenNewChat();
  const target = useNewChatTarget(hosts);
  const reasonId = useId();
  const blocked = target === undefined;

  return (
    <button
      type="button"
      aria-label={t("project.projectActions.newChatAnyAria")}
      title={blocked ? t("project.projectActions.newChatNoMachine") : t("project.projectActions.newChatAnyTitle")}
      /*
        `aria-disabled`, not `disabled`, and for the reason `MachineRowMenu`'s blocked item gives:
        a natively disabled button leaves the focus order, so the sentence explaining the refusal is
        reachable only by hovering -- which a keyboard or screen-reader user cannot do. Focusable and
        inert instead, with the reason named by `aria-describedby`. The click is guarded below, since
        `aria-disabled` stops nothing on its own.
      */
      {...(blocked ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
      className={cn(
        `flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground ${HIT_TARGET_24} ${FOCUS_RING}`,
        blocked ? "cursor-default opacity-50" : "hover:bg-accent hover:text-foreground",
      )}
      onClick={() => {
        if (target !== undefined) openNewChat(target);
      }}
    >
      <Plus className="h-3.5 w-3.5" aria-hidden />
      {blocked ? (
        <span id={reasonId} className="sr-only">
          {t("project.projectActions.newChatNoMachine")}
        </span>
      ) : null}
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
