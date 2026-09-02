import { ArrowDownWideNarrow, CalendarRange, Settings } from "lucide-react";
import { useT, type MessageKey } from "../i18n/index.js";
import { openMachineSettings } from "./workspacePages/route.js";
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
 * Everything a machine can do that its row does not already show, on **right-click**.
 *
 * # An accelerator, not the only route
 *
 * These items were a gear and two `Select`s on a second line, then a `...` on the row itself. The
 * `...` bought the one-line row, and it cost the row's last trailing slot -- which is the slot the
 * `+` needs, because a chat can only start on a machine and the row is the only surface that names
 * one (design 2026-08-28). So the four things a reader *reads* stay on the row (dot, name, count,
 * permission), the one thing they *do* often is the `+`, and the rest moved here.
 *
 * For one release right-click was the *whole* answer and that was too narrow: it left ordering,
 * horizon and settings unreachable on touch and unannounced to a screen reader, so a hover-revealed
 * `...` came back to carry them (#529). Both of those are true and neither needs a glyph on the row.
 * The machine's **name** is a button now (design 2026-08-30), it opens
 * `MachineSettingsPage`, and that page carries all three -- the two view controls as its View
 * section. So the `...` is gone again and this menu is what it always read as: the fast path for a
 * reader who already has a pointer on the row.
 *
 * Keyboard readers keep it. The menu opens from the `contextmenu` event, which browsers also fire
 * for the <kbd>Menu</kbd> key and <kbd>Shift+F10</kbd> -- and because {@link MachineSection} listens
 * on the whole header row, the event bubbles there from whichever control inside it has focus, which
 * is now guaranteed to include the name. There is no state reachable only by mouse.
 *
 * # Anchored at the cursor, via a zero-size trigger
 *
 * Radix ships a `ContextMenu` primitive and this repo does not depend on it; adding one for a single
 * row is a dependency for a positioning trick. `DropdownMenu` positions against its trigger, so the
 * trigger is a 0x0 fixed-position `<span>` placed where the click landed. It is `aria-hidden` and
 * non-interactive: nothing can reach it, it exists only to be measured. The alternative -- anchoring
 * to the row -- would open the menu in the same place wherever you clicked, which reads as a
 * dropdown that has lost its button.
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
          {/*
            Kept beside the name's own route into the page rather than replaced by it. It costs one
            item, and a reader who opened this menu looking for settings should not have to close it
            and find a different target -- the menu is where these three things have lived for two
            releases.

            No local open state any more, and that is the point of the page: `openMachineSettings`
            writes to a module-level route, so selecting the item can unmount this entire subtree in
            the same tick without losing the request. The `useState` that used to hold a modal open
            had to live out here, outside the portal, precisely because it could not.
          */}
          <DropdownMenuItem
            aria-label={t("session.chatList.machineSettingsAria", { machine: name })}
            title={t("session.chatList.machineSettingsTitle")}
            onSelect={() => openMachineSettings({ machineId, machineName: name, section: "general" })}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="text-sm">{t("session.chatList.machineSettingsTitle")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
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
