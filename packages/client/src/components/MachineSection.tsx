import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useT } from "../i18n/index.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { MachinePermissionIcon, useMachinePermission } from "./MachinePermissionIcon.js";
import { MachineStatusDot, NoAccessBadge } from "./MachineRowMarks.js";
import { MachineSessionViewControls } from "./MachineSessionViewControls.js";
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
        {/* Liveness *and* access, in one swatch and one sentence - see `MachineRowMarks`. The three
            states were two here, so a machine the relay will refuse drew the same green dot as one
            you can drive. */}
        {/* `unknown` for any row the roster did not supply -- a synthetic group a session named, or a
            checkout on a machine with no roster entry. Those carry `online: false` because the shape
            demands a boolean, and saying "offline" on the strength of it is a claim about a machine
            the relay has told us nothing about. */}
        <MachineStatusDot
          machineId={host.machineId}
          online={host.online}
          pending={host.pending}
          unknown={!host.known && host.pending !== true}
        />
        <span className="min-w-0 flex-1 truncate">{host.name}</span>
        {/* After the name, before the count: the badges qualify *which machine this is*, and a
            reader scanning names should meet them as a suffix rather than as something to read past.
            Access first, because it is the one that decides whether the row is worth reading on. */}
        <NoAccessBadge machineId={host.machineId} />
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
      {/* A second line rather than more chips in the header row: that row is already six things wide
          and truncates the name first, so anything appended to it competes with the one thing the
          reader came for.

          Flush with the header row's own box (`px-2`, the h3's padding) rather than indented under
          the name. These are the machine's controls, not entries in its list, and an indent put them
          in the column the session rows occupy -- reading as the first two rows of the list they
          filter. Left-aligned, the line is chrome hanging off the heading, which is what it is.

          **Only while expanded**, the whole line, permission glyph included. Both things on it are
          about the list underneath -- what you may do in these sessions, which of them are shown --
          and a collapsed machine has no list. A folded row is one line: the name and its badges.

          Omitted entirely, padding and all, when neither half has anything to say: no permission
          answer yet (see the icon's own note on why "not asked yet" must not be painted as a
          refusal) and no sessions to order. */}
      {collapsed || (permission === undefined && count === 0) ? null : (
        <div className="-mt-0.5 flex min-w-0 items-center gap-1 px-2 pb-0.5">
          {permission === undefined ? null : <MachinePermissionIcon machineId={host.machineId} />}
          {/* Nothing to sort and no horizon worth naming on a machine with no sessions - the
              controls would be two menus over an empty list. */}
          {count > 0 ? (
            <MachineSessionViewControls machineId={host.machineId} machineName={host.name} />
          ) : null}
        </div>
      )}
      {/* Unmounted rather than hidden while collapsed: these rows carry per-session subscriptions and
          a hidden list that still re-renders on every transcript event is the cost a fold exists to
          avoid. */}
      {collapsed ? null : <ul>{children}</ul>}
    </div>
  );
}
