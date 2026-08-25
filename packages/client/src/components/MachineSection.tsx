import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { MachinePermissionIcon, useMachinePermission } from "./MachinePermissionIcon.js";
import { MachineSettingsButton } from "./MachineSettingsButton.js";
import { ThisMachineBadge, useThisMachineId } from "./ThisMachineBadge.js";
import { useMachineCollapse } from "./useMachineCollapse.js";
import type { HostGroup } from "./session-list.js";

/**
 * One machine's block in the chat list: a header naming the box, and its sessions under it.
 *
 * Extracted from `ChatList` so that the three affordances on the header -- fold, settings, add -- are
 * each a separate module rather than three edits to the same forty-five lines. Everything variable
 * here is either its own component (`MachineSettingsButton`, and whatever the caller passes as
 * `addSlot`) or its own hook (`useMachineCollapse`), which is what lets those three land
 * independently without touching this file.
 */
export function MachineSection({
  host,
  addSlot,
  children,
}: {
  host: HostGroup;
  /**
   * The trailing control: a spawn `+` for a real machine, an enrol button for the pending row.
   *
   * A node rather than a branch here because the pending case needs the caller's enrolment state,
   * and threading that through would make this component know about something only `ChatList` has.
   */
  addSlot: ReactNode;
  /** The session rows. Rendered inside the `<ul>`, and not rendered at all while collapsed. */
  children: ReactNode;
}) {
  const t = useT();
  const { collapsed, toggle } = useMachineCollapse(host.machineId);
  const count = host.sessions.length;
  const thisMachineId = useThisMachineId();
  const permission = useMachinePermission(host.machineId);

  return (
    <div className="mb-1">
      <h3 className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? "session.chatList.expandAria" : "session.chatList.collapseAria", {
            machine: host.name,
          })}
          className={`-ml-0.5 shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
          onClick={toggle}
        >
          {collapsed ? (
            <ChevronRight className="h-3 w-3" aria-hidden />
          ) : (
            <ChevronDown className="h-3 w-3" aria-hidden />
          )}
        </button>
        {/* `role="img"`: an `aria-label` on a bare `span` labels an element whose implicit role is
            `generic`, which assistive tech may ignore entirely - and this dot is the only thing that
            says whether the machine is reachable. `VendorIcon` already does it this way. */}
        <span
          role="img"
          /* A pending row is not an offline machine, and calling it one is a lie the user would act
             on: "offline" says a box that belongs here is unreachable, when the truth is that this
             box has never been added. Same dot, different sentence. */
          aria-label={t(
            host.pending
              ? "session.chatList.thisMachineNotAdded"
              : host.online ? "session.chatList.machineOnline" : "session.chatList.machineOffline",
          )}
          className={cn(
            "h-1.5 w-1.5 shrink-0 rounded-full",
            /* Hollow rather than grey while pending. The label already said "not on this server yet",
               but the dot was painted `bg-muted-foreground` - the *offline* swatch - so the row was
               read as an unreachable machine by anyone looking at it rather than listening to it,
               which is exactly how it got reported. */
            host.pending ? "border border-muted-foreground" : host.online ? "bg-ok" : "bg-muted-foreground",
          )}
        />
        <span className="min-w-0 flex-1 truncate">{host.name}</span>
        {/* After the name, before the count: the badge qualifies *which machine this is*, and a
            reader scanning names should meet it as a suffix rather than as something to read past. */}
        {host.machineId === thisMachineId ? <ThisMachineBadge /> : null}
        {/* Only while folded, and only when there is something to count. A collapsed machine that
            said nothing would be indistinguishable from an empty one, which is the whole thing a
            fold is supposed to let you skip past safely. */}
        {collapsed && count > 0 ? (
          <span
            className="shrink-0 tabular-nums"
            title={t("session.chatList.sessionCountTitle", { count: String(count) })}
          >
            {count}
          </span>
        ) : null}
        <MachineSettingsButton machineId={host.machineId} name={host.name} />
        {addSlot}
      </h3>
      {/* A second line rather than another chip in the header row: that row is already six things
          wide and truncates the name first, so anything appended to it competes with the one thing
          the reader came for. Indented to sit under the name rather than under the chevron.

          Omitted entirely, padding and all, when there is no answer yet -- see the icon's own note
          on why "not asked yet" must not be painted as a refusal. */}
      {permission === undefined ? null : (
        <div className="-mt-0.5 pb-0.5 pl-9">
          <MachinePermissionIcon machineId={host.machineId} />
        </div>
      )}
      {/* Unmounted rather than hidden while collapsed: these rows carry per-session subscriptions and
          a hidden list that still re-renders on every transcript event is the cost a fold exists to
          avoid. */}
      {collapsed ? null : <ul>{children}</ul>}
    </div>
  );
}
