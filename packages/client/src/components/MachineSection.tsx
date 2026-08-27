import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useT } from "../i18n/index.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { MachinePermissionIcon } from "./MachinePermissionIcon.js";
import { MachineRowMenu } from "./MachineRowMenu.js";
import { MachineStatusDot } from "./MachineRowMarks.js";
import { ThisMachineIcon, useThisMachineId } from "./ThisMachineBadge.js";
import { useMachineCollapse } from "./useMachineCollapse.js";
import type { HostGroup } from "./session-list.js";

/**
 * One machine's block in the chat list: a header naming the box, and its sessions under it.
 *
 * # The header is one line, in every state
 *
 * It used to be two. The second line existed because the first ran out of width -- five things plus
 * an elastic name, and the name is what truncates -- and it carried the permission glyph and the
 * sort/horizon selects. That cost more than it saved: the line was conditional on facts nobody was
 * scanning for (a machine with no sessions *and* no permission answer drew one line, either alone
 * drew two), so two machines with one chat each occupied six rows and the sidebar's rhythm depended
 * on the wrong thing.
 *
 * The fix was not to shorten the second line but to stop needing one (design 2026-08-28):
 *
 * - the two text badges became glyphs -- {@link ThisMachineIcon}, and `MachinePermissionIcon`,
 *   which now paints `none` red because it inherited the dropped `NO ACCESS` badge's job;
 * - the gear and the two selects became one `...`, {@link MachineRowMenu};
 * - the spawn `+` went up to the CHATS heading, which is the row that can mean "a new chat"
 *   without first naming a machine.
 *
 * What is left is statements and two controls: fold, and the menu. Everything after the name is
 * `shrink-0`, so the name is still the only thing that gives way.
 *
 * # Order after the name
 *
 * `⌂`, then permission, then the count. The glyphs qualify *which machine this is*, and a reader
 * scanning names should meet them as a suffix rather than as something to read past -- the rule the
 * badges followed before them. `⌂` leads because identity is the stabler fact: a machine either is
 * or is not the box you are sitting at, whereas its permission can change under you, and keeping
 * the volatile glyph next to the menu that explains it keeps the moving parts together.
 */
export function MachineSection({
  host,
  addSlot,
  children,
}: {
  host: HostGroup;
  /**
   * The pending row's enrol button, and nothing else.
   *
   * This was the slot the spawn `+` shared, which is why it is still a node rather than a branch:
   * enrolment needs the caller's in-flight state, and threading that in would make this component
   * know about something only `ChatList` has. A real machine passes nothing and gets
   * {@link MachineRowMenu} in its place -- see the call site for why a pending machine gets no menu.
   */
  addSlot?: ReactNode;
  /** The session rows. Rendered inside the `<ul>`, and not rendered at all while collapsed. */
  children: ReactNode;
}) {
  const t = useT();
  const { collapsed, toggle } = useMachineCollapse(host.machineId);
  const count = host.sessions.length;
  const thisMachineId = useThisMachineId();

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
        {/* At most one row in the list carries this: `useThisMachineId` returns a single id, or
            nothing at all in a local context, where the one machine is already *named* "This
            machine" and a mark saying the same would have nothing to distinguish it from. */}
        {host.machineId === thisMachineId ? <ThisMachineIcon /> : null}
        {/* Renders nothing until the relay has answered, which is why it needs no guard here: see its
            own note on why "not asked yet" must not be painted as a refusal. On the row rather than
            under it now, so the answer landing no longer changes the header's height. */}
        <MachinePermissionIcon machineId={host.machineId} />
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
        {addSlot ?? (
          <MachineRowMenu machineId={host.machineId} name={host.name} known={host.known} sessionCount={count} />
        )}
      </h3>
      {/* Unmounted rather than hidden while collapsed: these rows carry per-session subscriptions and
          a hidden list that still re-renders on every transcript event is the cost a fold exists to
          avoid. */}
      {collapsed ? null : <ul>{children}</ul>}
    </div>
  );
}
