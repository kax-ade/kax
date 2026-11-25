import { useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { DisclosureBody } from "./ui/DisclosureBody.js";
import { DisclosureChevron } from "./ui/ListDisclosure.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { MachineNewChatButton } from "./MachineNewChatButton.js";
import { MachineAccessMark } from "./MachineSharingToggle.js";
import { CachedBadge } from "./MachineRowMarks.js";
import { MachineRowMenu, type MenuAnchor } from "./MachineRowMenu.js";
import { openMachineSettings } from "./workspacePages/route.js";
import { ThisMachineIcon, useThisMachineId } from "./ThisMachineBadge.js";
import { useMachineCollapse } from "./useMachineCollapse.js";
import type { HostGroup } from "./session-list.js";
import { SECTION_LABEL } from "./ui/typography.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * **Is this machine's session count still outstanding?**
 *
 * Read from the store here rather than threaded through `buildChatListModel`, which is the pattern
 * the rest of this row already follows: `MachineStatusDot` takes a `machineId` and asks
 * `useMachinePermission` itself. A per-machine fact that only one row needs does not belong in the
 * pure model, and `ChatListInput` would have grown two more inputs to carry it.
 *
 * The store answers the first half -- `awaitingSessionList` holds the machines a session list has
 * been asked of and not heard back from -- and it is a *positive* record, so a row is quiet unless
 * something really asked. That is what keeps fixtures, scenarios and screenshots free of spinners
 * without any of them having to say so.
 *
 * Two further rows never spin, and each `false` is a different statement:
 *
 * - a **synthetic off-roster** row (`!known`) was invented from sessions the client already holds -
 *   nothing will ever answer for it, and it has its sessions by construction;
 * - an **unreachable** one (a recorded dial failure) is a machine we could not *ask*. The dot
 *   already says so in red, and a spinner beside it would read as progress where the pool is sitting
 *   in a backoff.
 *
 * `online` is deliberately **not** among them. A machine can go offline with a question outstanding,
 * and the honest reading of that is still "we asked and have not heard" -- `forgetMachine` settles
 * the question when the pool actually drops it, which is the event that ends the wait.
 */
export function useMachineSessionsPending(
  host: Pick<HostGroup, "machineId" | "online" | "known">,
): boolean {
  const awaiting = useSessionState((s) => s.awaitingSessionList.has(host.machineId));
  const unreachable = useSessionState((s) => s.machineDialFailures.has(host.machineId));
  if (!host.known || unreachable) return false;
  return awaiting;
}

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
 * ONLINE
 *   ⌨ Studio ⌂ ▾                  3 +
 * ```
 *
 * The left end **identifies** the machine, and it reads as one phrase in reading order: the mark for
 * what you may do here, the name, the mark for the box you are sitting at, then the fold. The fold
 * trails the name rather than leading it because it is a control *over this machine* and putting it
 * first made the leftmost thing on every row the one thing that is identical on all of them -- the
 * reader's eye had to skip a column to reach the names it came for.
 *
 * The right end is the machine's **count and its one action**: how many chats the fold is hiding, and
 * the `+` that starts one. The action is outermost, where the pointer already is when it comes in
 * from the edge, and because a glyph moving under the cursor as the row's state changes is worse
 * than a count that does.
 *
 * # Liveness is not on this row at all
 *
 * There was a coloured swatch in front of the name for two releases, carrying reachability *and*
 * access in one mark. It is gone (design 2026-09-02), and what removed it was the session rows one
 * indent below: they draw the same 6px circle in the same `bg-ok` for whether a **chat** is running.
 * Two unrelated questions, one picture, and nothing in the column to say which had been answered.
 *
 * So reachability moved out of the row and into its **position**: `ChatList` stacks the roster under
 * ONLINE and OFFLINE headings (`categorizeHosts`), which leaves the dot beneath meaning exactly one
 * thing. What the row kept is the *other* half of that swatch -- access -- and it inherited the
 * leading slot, because it is now the only qualifier here and it qualifies the name it sits beside.
 *
 * The consequence worth knowing: **nothing on this row reports liveness at all**, not even the ink of
 * the name. Two inks were tried first and read wrong: the row is `text-xs font-bold`, so darkening
 * the online name turned it into the loudest thing in the pane and made every offline machine look
 * like a disabled control rather than a machine you can still open (2026-09-02). The heading above
 * the group already says which category the row is in, and it says it once for the whole group
 * instead of once per row.
 *
 * So `host.online` is not read here. A section rendered on its own is a machine with no stated
 * liveness, which is what the tests do and is honest.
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
 * item from a list. `openMachineSettings` opens the Machine settings dialog on General, which carries the machine identity.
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
 * hit the machine. Explicit keyboard handling also opens it from the focused row control on
 * macOS, where Shift+F10 does not synthesize a contextmenu event.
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
  const sessionsPending = useMachineSessionsPending(host);
  const thisMachineId = useThisMachineId();
  // When the cached rows were recorded, for the mark's `title`. Read here rather than in the badge
  // so a list of rows makes one store read between them instead of one each.
  const snapshotTakenAt = useSessionState((s) => s.snapshotTakenAt);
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
        className={`${SECTION_LABEL} group group/disclosure flex items-center gap-1.5 px-2 py-1`}
        /*
          **The one liveness claim left on the row**, and it is here because the category above it
          cannot make it. A machine the roster never described (`known: false`) sits under OFFLINE
          because that is where the reader looks for machines they cannot start work on -- but
          "offline" is a report, and nobody reported anything about this one. The heading is a
          coarser sentence than the truth, so the row keeps the finer one.

          It was the `MachineStatusDot` tooltip until the dot came off this row (2026-09-02), which
          is a regression this attribute repairs rather than a new idea: the split was designed with
          the promise that the row would go on saying "liveness unknown", and for a few hours it did
          not. `title` rather than `aria-label` deliberately -- the accessible name of a heading
          comes from its content, so this reaches a screen reader as a *description* and leaves
          `getByRole("heading", { name })` alone.

        */
        title={!host.known ? t("session.chatList.machineLivenessUnknown") : undefined}
        onKeyDown={menu ? (event) => {
          if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
          event.preventDefault();
          event.stopPropagation();
          if (menuAt !== null) return;
          const focused = document.activeElement;
          returnFocusTo.current =
            focused instanceof HTMLElement && event.currentTarget.contains(focused) ? focused : null;
          const bounds = (returnFocusTo.current ?? event.currentTarget).getBoundingClientRect();
          setMenuAt({ x: bounds.left, y: bounds.bottom });
        } : undefined}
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
                if (menuAt !== null) return;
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
        {/* **Access leads the row**, where the liveness dot used to be (design 2026-09-02). It is the
            only qualifier the row still carries -- liveness moved to the category heading above it --
            and a mark saying whether you may *use* this machine belongs in front of the thing it
            qualifies rather than eight columns away beside the `+`.

            The wrapper is what reserves the column, and it is not decoration. `MachineAccessMark`
            renders **nothing** until the relay answers, and nothing at all in a local context, so
            without a fixed box every name in the list would sit 12px left of where it lands once
            `GET /machines/access` does -- a roster that reflows as it loads. `h-3 w-3` is the glyph's
            own size, so the box costs exactly what the glyph costs and the row's height is unchanged.

            On a machine of *this user's own* it is the sharing padlock rather than the permission
            glyph -- one component decides, so this row and the other two cannot disagree about which.
            See `MachineAccessMark`. That padlock is a real button, which makes it this row's first tab
            stop now; the name is one Tab further in. The permission glyph is a `role="img"` span and
            takes no focus, so on everybody else's machine the name is still the first stop. */}
        <span data-slot="access" className="flex h-3 w-3 shrink-0 items-center justify-center">
          <MachineAccessMark machineId={host.machineId} />
        </span>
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
            className={cn("min-w-0 rounded text-left hover:text-foreground hover:underline", HIT_TARGET_24, FOCUS_RING)}
            onClick={() => openMachineSettings({ machineId: host.machineId, machineName: host.name, section: "general" })}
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
        {/* Beside the name rather than out by the count, because it qualifies what the name is
            *about*: this row describes a machine as it was, not as it is. The date is in its
            `title`; the reason is on the bar above the workbench. */}
        <CachedBadge seeded={host.seeded} takenAt={snapshotTakenAt} />
        <Tooltip label={t(collapsed ? "session.chatList.expandAria" : "session.chatList.collapseAria", {
            machine: host.name,
          })}><button
          ref={foldRef}
          type="button"
          aria-expanded={!collapsed}
          aria-label={t(collapsed ? "session.chatList.expandAria" : "session.chatList.collapseAria", {
            machine: host.name,
          })}
          className={`shrink-0 rounded p-0.5 hover:bg-accent hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
          onClick={toggle}
        >
          <DisclosureChevron open={!collapsed} />
        </button></Tooltip>
        {/* The gap that separates identity from state. `aria-hidden` and empty: it is layout, and a
            screen reader announcing a blank element between the name and the count would be reading
            out a margin. */}
        <span aria-hidden className="flex-1" />
        {/*
          **Always**, folded or not, and including a bare zero.

          It used to be folded-only, on the reasoning that a machine whose rows you can see does not
          need to be told how many there are. True, and beside the point: the count is what makes the
          row comparable to the rows *above and below* it, and a number that appears only in one
          state cannot be scanned down a column. It also made the header's contents depend on a fold,
          so the one place a reader looks for "how much is on this box" moved as they worked.

          Zero is shown for the same reason, and it is a real answer here rather than an absence: a
          machine in the workspace with nothing in the selected project is exactly the row somebody
          is deciding whether to start work on.

          One slot, two renderings, and the slot is what is load-bearing: `MachineSection.test.tsx`
          pins the header's child order, so the spinner replaces the number *in place* rather than
          appearing beside it - otherwise the `+` would slide under the cursor as an answer lands.

        */}
        {sessionsPending ? (
          /* Wrapped, not labelled directly: a lucide icon takes no `title`, and an `aria-label` on a
             bare `<svg>` labels a node assistive tech may skip. The same span-around-glyph shape
             `ThisMachineIcon` and `MachinePermissionIcon` use, for the reason they state. */
          <span
            role="img"
            aria-label={t("session.chatList.sessionCountLoading")}
            title={t("session.chatList.sessionCountLoading")}
            className="inline-flex shrink-0 text-muted-foreground"
          >
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
          </span>
        ) : (
          <span
            className="shrink-0 tabular-nums"
            title={t("session.chatList.sessionCountTitle", { count: String(count) })}
          >
            {count}
          </span>
        )}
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
      <DisclosureBody open={!collapsed} as="ul">{children}</DisclosureBody>
    </div>
  );
}
