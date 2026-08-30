import { useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useT } from "../i18n/index.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { MachineNewChatButton } from "./MachineNewChatButton.js";
import { MachinePermissionIcon } from "./MachinePermissionIcon.js";
import { MachineRowMenu, type MenuAnchor } from "./MachineRowMenu.js";
import { openMachineSettings } from "./workspacePages/route.js";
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
 * on the wrong thing. The fix was not to shorten the second line but to stop needing one: the two
 * text badges became glyphs, and the gear and the two selects became a menu (design 2026-08-28).
 *
 * # Two ends, and what each is for
 *
 * ```
 * ● Studio ⌂ ▾                    3 ⌨ +
 * ```
 *
 * The left end **identifies** the machine, and it reads as one phrase in reading order: the swatch
 * that says whether you can reach it, the name, the mark for the box you are sitting at, then the
 * fold. The fold trails the name rather than leading it because it is a control *over this machine*
 * and putting it first made the leftmost thing on every row the one thing that is identical on all of
 * them -- the reader's eye had to skip a column to reach the names it came for.
 *
 * The right end is the machine's **state and its one action**, in that order: how many chats the
 * fold is hiding, what you may do here, and the `+` that starts a chat. The action is outermost,
 * where the pointer already is when it comes in from the edge, and because a glyph moving under the
 * cursor as the row's state changes is worse than a count that does.
 *
 * Everything at both ends is `shrink-0`, so the name is still the only thing that gives way. The
 * spacer between them is what holds the two apart -- the name grows into it, so it collapses first.
 *
 * # The name is the way into the machine's settings
 *
 * A `⋯` sat between the permission glyph and the `+` for one release, opening the same menu as a
 * right-click. It is gone (design 2026-08-30) and the *name* is a button now, because the two were
 * answering the same question badly: a machine's settings are a place, and a place is reached by
 * pressing the thing that names it, not by finding a glyph that appears on hover and choosing an
 * item from a list. `openMachineSettings` opens {@link MachineSettingsPage} on Local folders.
 *
 * This is also what keeps the removal honest. The `⋯` came back once (#529) because right-click
 * alone left ordering, horizon and settings **unreachable** on touch and unannounced to a screen
 * reader. All three are now on a page a plain button opens, so nothing is mouse-only; what the row
 * lost is an accelerator, not a route.
 *
 * # Right-click is the rest of it
 *
 * Ordering and horizon are also on the row's context menu ({@link MachineRowMenu}), where they are a
 * click away rather than a page away. The handler is on the whole `<h3>` rather than on the name:
 * the target of a right-click is the row, and a reader who hits the gap between two glyphs has still
 * hit the machine. It also means the <kbd>Menu</kbd> key opens it from whichever control inside the
 * row has focus, since browsers deliver that as a `contextmenu` event that bubbles -- and the name
 * being a button is what guarantees every row has such a control in every state.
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
   * This is the slot the spawn `+` occupies on every other row, which is why it is a node rather
   * than a branch: enrolment needs the caller's in-flight state, and threading that in would make
   * this component know about something only `ChatList` has. A real machine passes nothing and gets
   * {@link MachineNewChatButton} -- and its context menu; a pending row gets neither, because a box
   * that is not enrolled has no id to spawn against, no sessions to order and no settings to open.
   */
  addSlot?: ReactNode;
  /** The session rows. Rendered inside the `<ul>`, and not rendered at all while collapsed. */
  children: ReactNode;
}) {
  const t = useT();
  const { collapsed, toggle } = useMachineCollapse(host.machineId);
  const count = host.sessions.length;
  const thisMachineId = useThisMachineId();
  /**
   * Where the context menu is open, or `null`.
   *
   * Held here rather than in `MachineRowMenu` because the event belongs to the row: the menu has no
   * trigger of its own to hang a handler on, which is the whole point of it being a context menu.
   */
  const [menuAt, setMenuAt] = useState<MenuAnchor | null>(null);
  const rowRef = useRef<HTMLHeadingElement>(null);
  /**
   * The control inside this row that was focused when the menu opened, if any.
   *
   * Radix hands focus back to its trigger when a menu closes, and this menu's trigger is a 0x0
   * `aria-hidden` anchor -- so the default leaves focus on an element a screen reader is told to
   * ignore and a pointer cannot reach. Escape from a keyboard-opened menu has to land back where it
   * came from, which is the control the reader pressed <kbd>Menu</kbd> on.
   *
   * `null` for a mouse right-click, where nothing in the row had focus to begin with. That case
   * falls back to the fold rather than to nothing: focus on the `<body>` is where **Tab resumes
   * from**, so leaving it there sends the next keystroke to the top of the document. Radix does the
   * same thing for the same reason -- its own default focuses the trigger on every close, including
   * a dismissing click -- and it is safe here because this menu is modal, so the click that
   * dismissed it had outside pointer events disabled and focused nothing to steal.
   */
  const returnFocusTo = useRef<HTMLElement | null>(null);
  /** The fallback, and the only control every row has in every state. */
  const foldRef = useRef<HTMLButtonElement>(null);
  /**
   * Where focus goes when the menu closes: the control it came from, else the fold.
   *
   * The recorded node is re-checked rather than trusted. It was captured before the menu opened and
   * anything can have happened to the row since -- and `focus()` on a node React has dropped is
   * silently a no-op, which would put us back to the `<body>` this exists to avoid.
   */
  const returnFocus = () => {
    const recorded = returnFocusTo.current;
    const live = recorded !== null && recorded.isConnected && rowRef.current?.contains(recorded) === true;
    (live ? recorded : foldRef.current)?.focus();
  };
  /**
   * No menu on the pending row, and therefore no right-click on it either -- and no settings, since
   * a box that is not enrolled has no id to configure.
   */
  const menu = addSlot === undefined;

  return (
    <div className="mb-1">
      {/* Louder than the rows under it (2026-08-29). The machine used to be set *below* its own
          sessions -- 10px medium against their 14px regular -- so the grouping read upside down: the
          thing that owns the block was the faintest text in it. `text-xs font-bold` against the
          rows' `text-xs` regular puts the weight where the hierarchy is, without either of them
          growing the row. The whole contrast is carried here rather than by thinning the titles,
          which at 12px only made them look washed out. */}
      <h3
        ref={rowRef}
        className="group flex items-center gap-1.5 px-2 py-1 text-xs font-bold uppercase tracking-wide text-muted-foreground"
        onContextMenu={
          menu
            ? (event) => {
                /*
                  The browser's own menu would otherwise appear beside ours -- and in the packaged
                  app it is a menu of `Reload` and `Inspect`, which is not what a reader asking about
                  a machine wants. `stopPropagation` because the workbench listens for `contextmenu`
                  further up and would open the pane's menu on top of this one.
                */
                event.preventDefault();
                event.stopPropagation();
                /*
                  Recorded before the menu takes focus, and only when it is one of this row's own
                  controls -- `document.activeElement` is the `<body>` for a mouse right-click.
                */
                const focused = document.activeElement;
                returnFocusTo.current =
                  focused instanceof HTMLElement && rowRef.current?.contains(focused) === true ? focused : null;
                setMenuAt({ x: event.clientX, y: event.clientY });
              }
            : undefined
        }
      >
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
        {/* No `flex-1`: the name takes the width it needs and the spacer below yields it, so a short
            name keeps its fold adjacent instead of stranding it half a row away.

            A button on every enrolled row, and plain text on the pending one -- the same gate the
            menu is behind, and for the same reason: there is nothing to open for a box with no id.

            `HIT_TARGET_24` like its neighbours, because the text line is **16px** and that is under
            the floor the rest of the row is held to -- measured, not assumed: the assertion in
            `e2e/hit-targets.spec.ts` was written first and failed at 16. The square is a centred
            `::before` and costs no layout, so the row keeps its height.

            **The truncation moved to an inner `<span>` for that to work at all.** `truncate` is
            `overflow: hidden`, which clips an absolutely-positioned pseudo-element to the padding
            box -- so a `truncate` button would have reported a 24px target to `getComputedStyle` and
            offered a 16px one to the pointer. Nothing but a real browser measurement catches that;
            `hitBox` reads the computed square, and the `hits()` check beside it is what proves the
            square is genuinely clickable rather than merely declared.

            `text-left` because a button centres its text and the row does not. */}
        {menu ? (
          <button
            type="button"
            aria-label={t("session.chatList.machineSettingsAria", { machine: host.name })}
            title={t("session.chatList.machineSettingsTitle")}
            className={`min-w-0 rounded text-left hover:text-foreground hover:underline ${HIT_TARGET_24} ${FOCUS_RING}`}
            onClick={() => openMachineSettings({ machineId: host.machineId, machineName: host.name, section: "folders" })}
          >
            <span className="block truncate">{host.name}</span>
          </button>
        ) : (
          <span className="min-w-0 truncate">{host.name}</span>
        )}
        {/* At most one row in the list carries this: `useThisMachineId` returns a single id, or
            nothing at all in a local context, where the one machine is already *named* "This
            machine" and a mark saying the same would have nothing to distinguish it from. */}
        {host.machineId === thisMachineId ? <ThisMachineIcon /> : null}
        <button
          ref={foldRef}
          type="button"
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? "session.chatList.expandAria" : "session.chatList.collapseAria", {
            machine: host.name,
          })}
          className={`shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
          onClick={toggle}
        >
          {collapsed ? (
            <ChevronRight className="h-3 w-3" aria-hidden />
          ) : (
            <ChevronDown className="h-3 w-3" aria-hidden />
          )}
        </button>
        {/* The gap that separates identity from state. `aria-hidden` and empty: it is layout, and a
            screen reader announcing a blank element between the name and the count would be reading
            out a margin. */}
        <span aria-hidden className="flex-1" />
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
        {/* Renders nothing until the relay has answered, which is why it needs no guard here: see its
            own note on why "not asked yet" must not be painted as a refusal. On the row rather than
            under it now, so the answer landing no longer changes the header's height. */}
        <MachinePermissionIcon machineId={host.machineId} />
        {addSlot ?? <MachineNewChatButton machineId={host.machineId} name={host.name} known={host.known} />}
        {menu ? (
          <MachineRowMenu
            machineId={host.machineId}
            name={host.name}
            sessionCount={count}
            at={menuAt}
            onClose={() => setMenuAt(null)}
            returnFocus={returnFocus}
          />
        ) : null}
      </h3>
      {/* Unmounted rather than hidden while collapsed: these rows carry per-session subscriptions and
          a hidden list that still re-renders on every transcript event is the cost a fold exists to
          avoid. */}
      {collapsed ? null : <ul>{children}</ul>}
    </div>
  );
}
