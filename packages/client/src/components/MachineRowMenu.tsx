import { useId, useState } from "react";
import { ArrowDownWideNarrow, CalendarRange, MoreHorizontal, Plus, Settings } from "lucide-react";
import { useT, type MessageKey } from "../i18n/index.js";
import { MachineSettingsModal } from "./machine/MachineSettingsModal.js";
import { useOpenNewChat } from "./newChat.js";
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
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { cn } from "../lib/utils.js";
import type { MachineSessionSort, MachineSessionWindow } from "../store/machineSessionView.js";

/**
 * Everything a machine row can do, behind the same `...` its chats have.
 *
 * # Why one menu instead of four controls
 *
 * The row carried a gear and a `+`, and hung a second line under itself for the permission glyph and
 * two `Select`s. That second line existed because the first ran out of width -- and it made the
 * sidebar's vertical rhythm depend on facts nobody was reading, since a machine with no sessions and
 * no permission answer drew one line and a machine with either drew two. Folding the controls in
 * here is what lets the header be one line in every state (design 2026-08-28); the glyphs that
 * remain on the row are *statements*, not controls, so they cost no width worth arguing about.
 *
 * The shape is `SessionRowMenu`'s, deliberately, down to the wording of the trigger's labels: these
 * are the same affordance one level apart, and a reader who has learned the chat row's `...` should
 * not have to learn a second grammar for the machine's.
 *
 * # Three groups, so later items have somewhere to go
 *
 * Act on this machine, change what I see of it, configure it. The instruction was that this menu
 * absorb "anything else we add later", and a flat list would make every addition a fresh argument
 * about ordering.
 */
export function MachineRowMenu({
  machineId,
  name,
  known,
  sessionCount,
}: {
  machineId: string;
  name: string;
  /**
   * Whether the roster actually names this machine.
   *
   * `false` for a synthetic group invented because a session named a machine the roster does not
   * have. Such a machine advertises no capabilities and has no owner to ask, so a draft aimed there
   * would have nothing to offer -- the same gate the `+` carried, with the same sentence.
   */
  known: boolean;
  /**
   * How many sessions this machine has **before** its own horizon filters them.
   *
   * Only used to decide whether ordering and horizon are worth offering: on a machine with no
   * sessions at all they are two submenus over an empty list. A machine whose horizon is currently
   * hiding everything still has a non-zero count, which is the case that most needs them.
   */
  sessionCount: number;
}) {
  const t = useT();
  const openNewChat = useOpenNewChat();
  const { sort, window, setSort, setWindow } = useMachineSessionView(machineId);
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
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("session.chatList.machineMenuAria", { machine: name })}
          title={t("session.chatList.machineMenuTitle")}
          /*
            Always visible, unlike the chat row's `opacity-0 group-hover:opacity-100`.

            A chat row's menu hides because the row's own text is the thing being scanned and the
            menu is a rarely-wanted extra. This one is the only route to the sort and the horizon --
            controls that were on screen at all times until now -- and the gear it replaced never
            hid either. Hiding it would be a discoverability regression dressed as consistency.
          */
          className={`shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
        >
          <MoreHorizontal className="h-3 w-3" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <MachineMenuItem
            label={t("project.projectActions.newChatAria", { machine: name })}
            reason={known ? undefined : t("project.projectActions.newChatUnknown", { machine: name })}
            title={t("project.projectActions.newChatTitle", { machine: name })}
            onSelect={() => openNewChat(machineId)}
          >
            <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="text-sm">{t("project.projectActions.newChatHere")}</span>
          </MachineMenuItem>
          {/* Nothing to order and no horizon worth naming on a machine with no sessions: the two
              submenus would be menus over an empty list. This is the gate the second line carried,
              kept rather than dropped because a menu of dead controls is worse than a short one. */}
          {sessionCount > 0 ? (
            <>
              <DropdownMenuSeparator />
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
            </>
          ) : null}
          <DropdownMenuSeparator />
          <MachineMenuItem
            label={t("session.chatList.machineSettingsAria", { machine: name })}
            reason={undefined}
            title={t("session.chatList.machineSettingsTitle")}
            onSelect={() => setSettingsOpen(true)}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
            <span className="text-sm">{t("session.chatList.machineSettingsTitle")}</span>
          </MachineMenuItem>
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
 * A menu item that may be refused, with the refusal reachable.
 *
 * `ChatList`'s `RowMenuItem` in all but name, and the rule it exists for is worth restating: a
 * blocked item uses `aria-disabled` plus a described-by sentence and swallows its own `onSelect`,
 * **never** Radix's `disabled`. `disabled` removes the item from roving focus and kills its pointer
 * events, so the reason it is disabled becomes the one thing on screen nobody can reach.
 *
 * Not shared with `ChatList`'s copy because the two differ in what they take -- this one carries a
 * `title` for the hover case, since a machine's refusal names the machine and the visible label
 * deliberately does not.
 */
function MachineMenuItem({
  label,
  title,
  reason,
  onSelect,
  children,
}: {
  label: string;
  title: string;
  reason: string | undefined;
  onSelect: () => void;
  children: React.ReactNode;
}) {
  const reasonId = useId();
  const blocked = reason !== undefined;
  return (
    <DropdownMenuItem
      aria-label={label}
      title={reason ?? title}
      {...(blocked ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
      className={cn(blocked && "cursor-default opacity-40")}
      onSelect={(event) => {
        if (blocked) {
          event.preventDefault();
          return;
        }
        onSelect();
      }}
    >
      {children}
      {blocked ? (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      ) : null}
    </DropdownMenuItem>
  );
}
