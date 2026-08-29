import { forwardRef, useState } from "react";
import { ArrowDownWideNarrow, CalendarRange, MoreHorizontal, Settings } from "lucide-react";
import { useT, type MessageKey } from "../i18n/index.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { MachineSettingsModal } from "./machine/MachineSettingsModal.js";
import { useMachineSessionView } from "./useMachineSessionView.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import type { MachineSessionSort, MachineSessionWindow } from "../store/machineSessionView.js";

/** Where the reader right-clicked, in viewport coordinates. The menu opens there. */
export interface MenuAnchor {
  x: number;
  y: number;
}

/**
 * Everything a machine can do that its row does not already show: on **right-click**, and from a
 * `⋯` that stays out of the way until it is wanted ({@link MachineRowMenuButton}).
 *
 * # Why right-click is the fast path, and not the only one
 *
 * These items were a gear and two `Select`s on a second line, then a `...` on the row itself. The
 * `...` bought the one-line row, and it cost the row's last trailing slot -- which is the slot the
 * `+` needs, because a chat can only start on a machine and the row is the only surface that names
 * one (design 2026-08-28). So the four things a reader *reads* stay on the row (dot, name, count,
 * permission), the one thing they *do* often is the `+`, and the rest moves to where every desktop
 * reader already looks for the rest: right-click.
 *
 * For one release that was the *whole* answer, and it was too narrow. The button is back as a
 * hover-and-focus-revealed control (design 2026-08-30) because right-click alone left the menu
 * unreachable on touch and unannounced to a screen reader -- see {@link MachineRowMenuButton} for
 * the three findings and how one button closes all of them. It costs no width at rest, so the
 * argument above survives intact.
 *
 * Keyboard readers get both routes. The menu opens from the `contextmenu` event, which browsers
 * also fire for the <kbd>Menu</kbd> key and <kbd>Shift+F10</kbd> -- and because {@link MachineSection}
 * listens on the whole header row, the event bubbles there from whichever control inside it has
 * focus. Tab reaches the `⋯` itself, which reveals on focus. There is no state reachable only by
 * mouse.
 *
 * # Anchored at the cursor, via a zero-size trigger
 *
 * Radix ships a `ContextMenu` primitive and this repo does not depend on it; adding one for a single
 * row is a dependency for a positioning trick. `DropdownMenu` positions against its trigger, so the
 * trigger is a 0x0 fixed-position `<span>` placed where the click landed. It is `aria-hidden` and
 * non-interactive: nothing can reach it, it exists only to be measured. The alternative -- anchoring
 * to the row -- would open the menu in the same place wherever you clicked, which reads as a
 * dropdown that has lost its button. The `⋯` opens it at *its own* corner for the same reason, so a
 * button-opened menu hangs off the button rather than off the last place a pointer happened to be.
 *
 * Because that trigger is unreachable, closing has to be told where focus goes: Radix would hand it
 * back to the anchor, which is `aria-hidden` and `pointer-events-none`, so a reader who pressed
 * Escape would be standing somewhere nothing on screen marks and Tab would resume from there. See
 * `onCloseAutoFocus` below and `returnFocus`.
 *
 * # Two groups, so later items have somewhere to go
 *
 * Change what I see of this machine, then configure it. `New chat here` has left: the `+` one glyph
 * away does it, and two controls with the same accessible name on the same row is a thing to
 * disambiguate rather than a thing to offer twice.
 */
export function MachineRowMenu({
  machineId,
  name,
  sessionCount,
  at,
  onClose,
  returnFocus,
}: {
  machineId: string;
  name: string;
  /**
   * How many sessions this machine has **before** its own horizon filters them.
   *
   * Only used to decide whether ordering and horizon are worth offering: on a machine with no
   * sessions they are two groups of radio items over an empty list. A machine whose horizon is
   * currently hiding everything still has a non-zero count, which is the case that most needs them.
   */
  sessionCount: number;
  /**
   * Where to open, or `null` for closed.
   *
   * The position is the caller's because the caller owns the event -- and it is one piece of state
   * rather than two (`open` plus `at`) so the two cannot disagree about whether the menu is up.
   */
  at: MenuAnchor | null;
  /** The menu closed itself: Escape, a click outside, or an item selected. */
  onClose: () => void;
  /**
   * Put focus back where the menu took it from. Called after the anchor has been blurred.
   *
   * The caller owns this for the same reason it owns {@link MenuAnchor}: it owns the event, so it is
   * the only side that knows which of its controls had focus when the right-click arrived. A no-op
   * here is a legitimate answer -- see the focus note on this component.
   */
  returnFocus?: () => void;
}) {
  const t = useT();
  /*
    The modal's open state lives here rather than on the item that opens it.

    Selecting an item unmounts the menu's content and everything React rendered inside it, so a
    `useState` held in there would be destroyed in the same tick the modal was asked for and the
    action would silently do nothing. This component is the menu's *owner*, outside the portal, so
    it survives the menu closing. `ProjectActions` states the same rule for the same reason.
  */
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <>
      <DropdownMenu
        open={at !== null}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        {/*
          `asChild` with a `<span>`, so the anchor is not a control at all.

          Radix renders a `<button>` by default, and `tabIndex={-1}` only takes it out of *sequential*
          navigation -- a native button stays programmatically focusable, so an `aria-hidden` one is a
          thing assistive technology is told to ignore that can still receive focus. That pairing is
          exactly what makes a stray `focus()` invisible to a screen reader instead of merely wrong.
          A `<span>` has nothing to take, which is the honest shape for something whose entire job is
          to be measured.
        */}
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            /*
              Zero-size and unclickable: this is an anchor, not a control. `fixed` because the
              coordinates are the event's `clientX/Y`, which are viewport-relative -- offsetting them
              by the scroll position of whatever the sidebar is inside would be one more thing to get
              wrong on every scroll.
            */
            className="pointer-events-none fixed h-0 w-0 p-0 opacity-0"
            style={{ left: at?.x ?? 0, top: at?.y ?? 0 }}
          />
        </DropdownMenuTrigger>
        {/* The machine's name is on the menu itself. It is the only thing here that says *which*
            machine these answers are about: the two groups name it, but `Machine settings` cannot
            without repeating it in the one item where it reads worst.

            `aria-labelledby={undefined}` because Radix points the content at its trigger by default,
            and `aria-labelledby` beats `aria-label`. That default is right for an ordinary dropdown,
            where the button you pressed names the menu -- and exactly wrong here, where the trigger
            is a 0x0 `aria-hidden` anchor with no text in it, so the menu would compute an *empty*
            name and the label below would never be read. */}
        <DropdownMenuContent
          align="start"
          className="w-52"
          aria-label={t("session.chatList.machineMenuAria", { machine: name })}
          aria-labelledby={undefined}
          /*
            Radix returns focus to the trigger when a menu closes, and this trigger is the 0x0
            `aria-hidden` anchor above -- so the default parks the caret on an element screen readers
            are told to ignore, `pointer-events-none` keeps a mouse off, and a subsequent Tab
            continues from a point nothing on screen marks. Prevented, then handed back to the
            control the reader opened the menu from.
          */
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            returnFocus?.();
          }}
        >
          {/* Nothing to order and no horizon worth naming on a machine with no sessions: the two
              groups would act on an empty list. This is the gate the second line carried, kept
              rather than dropped because a menu of dead controls is worse than a short one. */}
          {sessionCount > 0 ? <MachineViewControls machineId={machineId} name={name} /> : null}
          <DropdownMenuItem
            aria-label={t("session.chatList.machineSettingsAria", { machine: name })}
            title={t("session.chatList.machineSettingsTitle")}
            onSelect={() => setSettingsOpen(true)}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="text-sm">{t("session.chatList.machineSettingsTitle")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Mounted only while open, and outside the menu for the reason above. `MachineSettingsModal`
          is per machine rather than a singleton, so a mounted-always version would hold one modal
          and one `LocalFoldersSection` subscription for every machine in the list. */}
      {settingsOpen ? (
        <MachineSettingsModal open machineId={machineId} machineName={name} onClose={() => setSettingsOpen(false)} />
      ) : null}
    </>
  );
}

/** The sort's two answers, and the horizon's three, as their label keys. Order is menu order. */
const SORT_LABELS: Record<MachineSessionSort, MessageKey> = {
  activity: "session.chatList.sortActivity",
  created: "session.chatList.sortCreated",
};

const WINDOW_LABELS: Record<MachineSessionWindow, MessageKey> = {
  "7d": "session.chatList.window7d",
  "1m": "session.chatList.window1m",
  all: "session.chatList.windowAll",
};

/**
 * The sort and horizon groups, and **the only thing that reads this machine's view state**.
 *
 * A component rather than two calls in the menu's body, so that `useMachineSessionView` runs where
 * it is used: inside the content, which Radix mounts when the menu opens and unmounts when it
 * closes. Its owner is rendered on every non-pending row in the sidebar -- it has to be, since it
 * holds the open state and the settings modal -- so a hook up there would be one store subscription
 * per machine, permanently, for a value only a menu that is open can show. Twenty machines, twenty
 * subscribers re-checking a slice nothing is drawing.
 */
function MachineViewControls({ machineId, name }: { machineId: string; name: string }) {
  const t = useT();
  const { sort, window, setSort, setWindow } = useMachineSessionView(machineId);
  return (
    <>
      <MachineViewGroup
        icon={<ArrowDownWideNarrow className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />}
        label={t("session.chatList.sortByLabel")}
        aria={t("session.chatList.sortByAria", { machine: name })}
        value={sort}
        options={SORT_LABELS}
        onChange={(next) => setSort(next as MachineSessionSort)}
      />
      <DropdownMenuSeparator />
      <MachineViewGroup
        icon={<CalendarRange className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden />}
        label={t("session.chatList.showLabel")}
        aria={t("session.chatList.displayAria", { machine: name })}
        value={window}
        options={WINDOW_LABELS}
        onChange={(next) => setWindow(next as MachineSessionWindow)}
      />
      <DropdownMenuSeparator />
    </>
  );
}

/**
 * One of the two view controls: a heading, then its answers as radio items **in the menu itself**.
 *
 * # Flat, not a submenu
 *
 * A submenu was the obvious shape and it was the wrong one, for two reasons found in that order.
 *
 * The first is what these replaced. The sort and the horizon used to be `Select`s on a second line
 * under the machine name, where the *chosen value* was on screen at all times -- and the argument
 * for that was explicit in the catalogue: a reader scanning the sidebar needs to know the list is
 * cut to a week, and a glyph says only that some cut exists. A submenu keeps that value one hover
 * away, which is a real loss for a fact that used to be free. Flat groups hand it back: opening the
 * menu shows both answers at once, marked, and changing one is a single click instead of two.
 *
 * The second is that Radix submenus proved undrivable in jsdom here. Inside the full sidebar the
 * `SubContent`'s items received no React events at all -- not `onSelect`, not even a plain `onClick`
 * -- while the same component worked when rendered alone, and the top-level items worked in both.
 * Rather than test the two controls through a seam that behaves differently under test than the rest
 * of the menu, they are drawn where every other item is. A control that is hard to drive from a test
 * is usually telling you something about how hard it is to drive.
 *
 * The cost is height: ten rows rather than five. Acceptable -- it is a dropdown, not the row, and
 * height is the one thing this whole change bought.
 *
 * `aria-label` on the group rather than only a visible heading, because the two labels these carry
 * (`sortByAria`/`displayAria`) name the machine, which nothing else inside the menu does.
 */
function MachineViewGroup({
  icon,
  label,
  aria,
  value,
  options,
  onChange,
}: {
  icon: React.ReactNode;
  label: string;
  aria: string;
  value: string;
  options: Record<string, MessageKey>;
  onChange: (next: string) => void;
}) {
  const t = useT();
  return (
    <DropdownMenuRadioGroup value={value} onValueChange={onChange} aria-label={aria}>
      <DropdownMenuLabel className="flex items-center gap-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
        {icon}
        {label}
      </DropdownMenuLabel>
      {Object.entries(options).map(([option, key]) => (
        <DropdownMenuRadioItem key={option} value={option}>
          <span className="text-sm">{t(key)}</span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}

/**
 * The `⋯` that opens {@link MachineRowMenu} without a right-click.
 *
 * # Why it came back
 *
 * The row shed its `...` to make room for the `+` (design 2026-08-28), leaving `contextmenu` as the
 * only way in. That was defensible for a mouse and wrong for everyone else, in three ways a review
 * caught together: a touch device has no right-click and no reliable long-press `contextmenu`, so
 * ordering, horizon and settings were **unreachable**; nothing on the row carried `aria-haspopup`,
 * so a screen reader was never told a menu existed to press <kbd>Menu</kbd> for; and the only
 * element with menu semantics was the `aria-hidden` anchor, which announces nothing by design.
 *
 * A real button answers all three at once. Right-click still works and is still the fast path.
 *
 * # Why it costs no width at rest
 *
 * `opacity-0` until the row is hovered, this control is focused, or the menu it owns is open -- the
 * same idiom the chat row's `...` already uses one level down, which is also the answer to "why does
 * the machine row behave differently from its own children". Opacity rather than conditional
 * rendering keeps the slot reserved, so nothing on the row moves when it appears, and keeps the
 * button in the accessibility tree and the tab order while invisible: the announcement is the point.
 *
 * `any-pointer-coarse:opacity-100` is the touch half. `group-hover` never fires there, so without it the
 * button would be permanently invisible and permanently tappable -- reachable only by readers who
 * already knew. See the variant's note in `tailwind.config.js`.
 */
export const MachineRowMenuButton = forwardRef<
  HTMLButtonElement,
  {
    name: string;
    /** Whether the menu is up, for `aria-expanded` and for staying lit while it is. */
    open: boolean;
    /** Open at this button. The caller positions the menu, for the reason {@link MenuAnchor} gives. */
    onOpen: () => void;
  }
>(function MachineRowMenuButton({ name, open, onOpen }, ref) {
  const t = useT();

  return (
    <button
      ref={ref}
      type="button"
      /*
        `aria-haspopup` and `aria-expanded` by hand rather than by being Radix's trigger. The trigger
        slot is spent on the 0x0 anchor -- the menu has to open at the pointer for a right-click, and
        Radix positions against its trigger -- so this button drives the same controlled state from
        the outside and states its own semantics. The two never disagree, because `open` is that one
        piece of state rather than a second copy of it.
      */
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={t("session.chatList.machineMenuAria", { machine: name })}
      title={t("session.chatList.machineMenuTitle")}
      className={`shrink-0 rounded p-0.5 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100 any-pointer-coarse:opacity-100 ${open ? "bg-accent text-foreground opacity-100" : ""} ${HIT_TARGET_24} ${FOCUS_RING}`}
      onClick={onOpen}
    >
      <MoreHorizontal className="h-3 w-3" aria-hidden />
    </button>
  );
});
