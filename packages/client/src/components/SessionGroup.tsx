import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { SessionSummary } from "@cadre/protocol";
import { ChevronDown, ChevronRight, Folder, FolderGit2, FolderPlus, Icon as SvgIcon, MessageSquare, MoreHorizontal, Pin, PinOff, Plus, Settings, X } from "lucide-react";
import type { IconNode } from "lucide-react";
import { Tooltip } from "./ui/tooltip.js";
import { HEADING_ACTION, HEADING_ACTION_REVEAL } from "./ui/heading-action.js";
import { CARD_EXEMPT, onCardExemptControl, useCardClickPause, useSoleHoverCard } from "./hoverCard.js";
import { useSessionState, useStoreApi } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover.js";
import { ProjectActions, ProjectHealthAction } from "./ProjectActions.js";
import { AddFolderToProjectDialog, useOpenAddFolder } from "./project/AddFolderToProjectDialog.js";
import { useOpenNewChat } from "./newChat.js";
import { projectPinKey } from "../store/pins.js";
import type { SidebarGroup } from "./sidebar-tree.js";
import type { HostGroup } from "./session-list.js";
import { pluginHeaderActions } from "./pluginHeaderActions.js";
import { selectLocalMachineId } from "../store/context.js";
import { contributionAvailability, openPlugin } from "./openPlugin.js";
import { closeWorkspacePage, openProjectSettings } from "./workspacePages/route.js";
import { SECTION_LABEL } from "./ui/typography.js";

// Keep the standard dot diameter, with a little more room between centers.
const MORE_CHATS_ICON: IconNode = [
  ["circle", { cx: "5", cy: "12", r: "1", key: "left" }],
  ["circle", { cx: "15", cy: "12", r: "1", key: "center" }],
  ["circle", { cx: "25", cy: "12", r: "1", key: "right" }],
];

/**
 * **One heading in the chat list, and everything that acts on what is under it.**
 *
 * The heading is a project (or a folder, when the machine is set to group that way), which is the
 * axis a reader navigates by. It replaces the machine heading that used to be here, and it inherits
 * the project-scoped controls that had nowhere else to go when `ProjectSwitcher` was retired:
 * `Project settings…`, `Share…` and the health action are on the `⋯` menu, and `Edit project` is the
 * card's one action.
 *
 * # Why the path is on a card rather than on the rows
 *
 * `ProjectSwitcher` already made this argument and could not act on it: a path repeated on every
 * session row "says the same thing twenty-five times and buries the thing that differs". A card on
 * the heading says it once. And it is the only surface that can say *all* of them — a project owns
 * its checkout plus every worktree cut from it, so a single `path` field was never going to be the
 * whole answer.
 *
 * The card is a hover/focus popover rather than a menu, because its contents are mostly there to be
 * **read**. A menu is a list of commands, and four of these five lines are facts.
 *
 * # One batch at a time
 *
 * A heading draws `pageSize` rows and offers the rest. That is deliberately *not* a page number:
 * there is no going back, nothing is hidden that one click does not reveal, and the count on the
 * button says exactly how much is left -- so the reader is choosing how much to look at rather than
 * navigating. The horizon above it answers a different question ("how far back does this reach"),
 * and the two compose: widening the window makes the remainder bigger, it does not draw it.
 *
 * How many are shown is **this component's own state**, not the tree's. It is a fact about one
 * heading in one window -- two windows on the same machine should not share it, and it must not
 * survive a reload -- and the key is `group.key`, so a heading that becomes a different project
 * remounts and starts at one batch again rather than inheriting the last one's scroll.
 *
 * It counts **batches, not rows**, and that has a consequence worth stating rather than discovering:
 * a batch you have already asked for stays asked for as the list changes under it. Expand a project
 * of eleven at ten a batch and you have asked for two batches; if ten more conversations then
 * arrive, all twenty-one draw without another press, because the second batch had nine unused slots
 * in it. The alternative -- counting rows revealed -- makes the batch size unable to re-scale what is
 * already open, which is the more surprising of the two. Raised by an independent review.
 *
 * # The `+` is per heading
 *
 * It starts a chat *in this project*, which is what the reader is pointing at. The machine-level `+`
 * beside the switcher still exists and still means "a chat on this box, choose the folder"; this one
 * means "here". On a project with several folders it opens the same picker rather than guessing
 * which checkout was meant.
 */
export function SessionGroup({
  group,
  machine,
  pageSize,
  renderRow,
}: {
  group: SidebarGroup;
  /** The machine in scope, for the spawn target. Absent only before a roster lands. */
  machine?: HostGroup;
  /** How many rows one batch is. See `MachineSessionView.pageSize`. */
  pageSize: number;
  /**
   * One session's row.
   *
   * A render function rather than ready-made `children`, because the slicing has to happen *here*:
   * the caller would otherwise need this component's own `shown` state to know what to render, and
   * lifting that into `ChatList` would put one heading's local state in the component that draws
   * all of them.
   */
  renderRow: (session: SessionSummary) => ReactNode;
}) {
  const t = useT();
  const [batches, setBatches] = useState(1);
  /*
    Counted in *batches*, not rows, so that changing the batch size in the switcher re-scales what is
    already on screen instead of freezing it: a reader who asks for 25 after loading three lots of 10
    gets 75, which is the same *amount of looking* they had asked for, at the new granularity.
  */
  const shown = Math.min(pageSize * batches, group.sessions.length);
  const remaining = group.sessions.length - shown;
  /**
   * Where the keyboard goes when a batch arrives: **the first row of it**.
   *
   * The button unmounts when it reveals the last batch, and a focused control that disappears drops
   * the keyboard on `<body>` -- so a reader who pressed Enter on "5 more chats" lost their place at
   * the exact moment they acted. Sending focus into the first new row fixes that and is the better
   * answer anyway: it is what they asked to see, and moving focus onto it is what *announces* that
   * ten rows appeared, which a button quietly relabelling itself does not. Raised by an independent
   * review.
   *
   * A ref rather than a `key` trick because the rows are the caller's to render: this holds the
   * index to reach for, and the effect below claims it once the row exists.
   */
  const focusFrom = useRef<number | undefined>(undefined);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const index = focusFrom.current;
    if (index === undefined) return;
    focusFrom.current = undefined;
    /*
      The **first** button of the nth row, not the nth button in the list.

      A row is an `<li>` holding four buttons -- open, pin, archive, and its menu -- so a flat
      `li > button` query indexes into a list four times too long and lands on some other row's pin.
      The row's own control is always the first one inside it, and that is what a reader arriving at
      a new conversation wants: `<li>` itself takes no focus, and the actions are not the point.
    */
    const row = listRef.current?.querySelectorAll("li")[index];
    row?.querySelector("button")?.focus();
  }, [shown]);
  const pinned = useSessionState((s) => s.pinnedProjects[projectPinKey(group.entryKey)] === true);
  /*
    Folded or not, by heading. A boolean selector for `useMachineCollapse`'s reason - selecting the
    record would re-render every heading whenever any one folds - and the target read from the store
    at call time rather than from this render, so two clicks before a re-render are two flips.
  */
  const collapsed = useSessionState((s) => s.collapsedProjects[group.key] === true);
  const toggleCollapsed = () => {
    const state = store.getState();
    state.setProjectCollapsed(group.key, state.collapsedProjects[group.key] !== true);
    /*
      And the card stays out of it. A real click focuses the button before it clicks, and focus
      arriving opens the card - so without this a fold was followed by a card nobody asked for,
      and a click while the card was already up left it there over the change. Cleared here rather
      than by skipping the focus handler, because keyboard focus arriving *without* a click should
      still open it. A pointer press also pauses the card (`cardPause`), so it comes back after
      `CARD_CLICK_PAUSE_MS` if the pointer is still resting on the name; Enter only closes it.
    */
    clearTimeout(cardTimer.current);
    setCardOpen(false);
  };
  const listId = useId();
  const setProjectPinned = useSessionState((s) => s.setProjectPinned);
  const openNewChat = useOpenNewChat();
  const store = useStoreApi();
  const installed = useSessionState(s => s.installedPlugins);
  const pluginMachine = useSessionState(s => machine ? s.machines.get(machine.machineId) : undefined);
  const isLocal = useSessionState(s => s.active.contextId === "local" && selectLocalMachineId(s) === machine?.machineId);
  const assets = pluginHeaderActions(pluginMachine?.plugins, "project", installed).find(action => action.pluginId === "cadre.gear-zero-assets");
  const [pluginError, setPluginError] = useState<string>();
  async function openAssets(workspacePath: string) {
    if (!assets || !machine) return;
    setPluginError(undefined);
    try {
      const result = await openPlugin({ store }, assets, { machineId: machine.machineId, workspacePath });
      if (result === "opened") closeWorkspacePage();
      else if (typeof result === "object") setPluginError(t("workspace.pluginSidebar.openFailed"));
    } catch { setPluginError(t("workspace.pluginSidebar.openFailed")); }
  }
  /*
    "Add folder…" -- the local workspace only (#914). A shared workspace files folders under its org
    projects from machine settings; here a project is a daemon folder and those filed under it, and
    this is where one is added. Offered on a project somebody could add to: a registered one, or an
    inferred folder (which the add registers first). Never on "Not in project".
  */
  const localContext = useSessionState((s) => s.active.contextId === "local");
  const canAddFolder = localContext && machine !== undefined && machine.known
    && (group.entry?.kind === "registered" || group.entry?.kind === "inferred");
  // Opened through the chat list's host when there is one (see `AddFolderHost`), else held here.
  const openAddFolder = useOpenAddFolder();
  const [addFolderOpen, setAddFolderOpen] = useState(false);
  const Icon = group.kind === "folder" ? Folder : FolderGit2;

  /*
    The project card: hover-triggered and interactive, like a session row's.

    It used to open on click only (a `PopoverTrigger`), below the heading, so it was the one card in
    the sidebar a reader had to know to click for. It now uses `SessionRow`'s mechanism -- open as soon
    as the pointer reaches the heading or keyboard focus arrives there, close on leave, blur and
    Escape, step aside for a second on a click, and give way to any other card (`hoverCard.ts`) --
    and opens to the right of the heading like the session card, so it never
    covers the rows under it.

    Its buttons (Pin, the health fix, Edit project) stay reachable across pointer and focus moves:

    - **A grace period on leave.** The card is portalled and sits `sideOffset` px away, so the
      pointer crosses a gap and leaves the heading on its way to a button. Closing at once would take
      the card away under it; instead leaving schedules the close, and entering the card cancels it.
      Leaving the card schedules it again.
    - **No click route any more.** A click or Enter on the name folds the project, so the card opens
      only on hover and on focus arriving, and never takes the keyboard (`onOpenAutoFocus` prevented,
      as on the session row). Its controls are not lost to the keyboard by that: Pin, the health
      fix and Edit project are all on the `...` menu, which is in the Tab order.
  */
  const cardId = useId();
  const [cardOpen, setCardOpen] = useState(false);
  const cardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const cardTriggerRef = useRef<HTMLButtonElement>(null);
  /** Set by the menu's Edit project; the panel opens once the menu has closed. */
  const editFromMenu = useRef(false);
  /*
    Edit project opens the **edit-project panel** in the editor area (`ProjectSettingsPage`), not a
    dialog: the project's name, its folders on this machine and on every other, and its worktrees.
    The machine in scope rides along, because "this machine" in the panel is the one this sidebar is
    showing. The keyboard is parked on the heading first, so it is what closing the panel returns to
    -- the card and the menu that offered the action are gone by then.
  */
  const openEdit = () => {
    if (!group.entry) return;
    cardTriggerRef.current?.focus();
    openProjectSettings({
      entryKey: group.entry.key,
      projectName: group.entry.name,
      ...(machine === undefined ? {} : { machineId: machine.machineId, machineName: machine.name }),
    });
  };
  /** Set when Escape closes the card, cleared after the restoration completes, so the focus arriving
   *  back at the heading after `onCloseAutoFocus` does not reopen it. */
  const restoringFocusAfterEscape = useRef(false);
  /**
   * Whether the keyboard was in the card during this opening. Read on close to decide whether focus
   * goes back to the heading: by then the card has unmounted and `document.activeElement` is
   * `<body>` either way, so the DOM cannot say whether focus was ever inside.
   */
  const cardHadFocus = useRef(false);
  const cardPause = useCardClickPause(() => setCardOpen(true));
  const openCard = () => {
    // Back on a heading whose card is up: what is pending, if anything, is a close -- cancel it.
    clearTimeout(cardTimer.current);
    if (cardOpen || restoringFocusAfterEscape.current || cardPause.paused()) return;
    setCardOpen(true);
  };
  /*
    The pointer on the heading: the card for the heading, **not** for its buttons.

    `pointerover` rather than `pointerenter`, because it fires again as the pointer crosses from the
    name onto the `+` or the `...` -- neither of which leaves the heading. On one of those the card is
    closed, since the button's own tooltip is what belongs there; back on
    the name, it opens as before. See `hoverCard.ts`. The keyboard is left alone: a card the reader
    has tabbed into stays up.
  */
  const onHeadingPointerOver = (event: React.PointerEvent) => {
    if (!onCardExemptControl(event.target)) {
      cardPause.pointer(true);
      if (soleCard.mayOpen(event)) openCard();
      return;
    }
    cardPause.pointer(false);
    soleCard.offTitle();
    clearTimeout(cardTimer.current);
    if (!cardRef.current?.contains(document.activeElement)) setCardOpen(false);
  };
  const closeCardSoon = () => {
    clearTimeout(cardTimer.current);
    // Don't close if focus is inside the card - the reader tabbed or clicked into it, and the
    // pointer leaving the heading for elsewhere should not dismiss what the keyboard is using.
    if (cardRef.current?.contains(document.activeElement)) return;
    cardTimer.current = setTimeout(() => {
      // Re-checked when it fires: the keyboard may have entered the card during the grace period.
      if (cardRef.current?.contains(document.activeElement)) return;
      setCardOpen(false);
    }, CARD_CLOSE_GRACE_MS);
  };
  const keepCard = () => clearTimeout(cardTimer.current);
  const closeCard = () => {
    clearTimeout(cardTimer.current);
    setCardOpen(false);
  };
  const soleCard = useSoleHoverCard(cardOpen, closeCard, cardRef, () => openCard());
  /**
   * Focus leaving the heading *and* its card, as opposed to moving between them or about inside
   * either. The same test `SessionRow` makes, widened to the card because the card is portalled out
   * of the heading's subtree and focus moving into it is not a leave.
   */
  const inHeading = (target: EventTarget | null): boolean =>
    target instanceof Node && headingRef.current?.contains(target) === true;
  const focusLeftCardArea = (next: EventTarget | null): boolean =>
    !(next instanceof Node)
    || (headingRef.current?.contains(next) !== true && cardRef.current?.contains(next) !== true);
  useEffect(() => () => clearTimeout(cardTimer.current), []);

  return (
    /*
      A **named group**, not a bare `<div>`. The heading labels it for a sighted reader, but the
      rows under it are a set and nothing said so: a screen reader met one long run of session
      buttons with headings scattered through it, and had to remember which heading it had last
      passed to know which project a row belonged to. `role="group"` with the project's name says
      it once, on the container, which is also what lets a test address "the sessions under cadre"
      rather than guessing at DOM adjacency.
    */
    <div className="mb-1" role="group" aria-label={group.name}>
      {/*
        `text-xs font-bold uppercase` — the weight the machine heading carried, inherited deliberately
        so the hierarchy reads the same way round: the thing that owns the block is louder than the
        rows in it, without either of them growing the row.
      */}
      <Popover open={cardOpen} onOpenChange={(open) => { if (!open) closeCard(); }}>
      {/*
        Anchored to the **whole heading row**, as the session card is to its whole row, so the card
        lands beside the sidebar rather than beside the name and over the rows below it.
      */}
      <PopoverAnchor asChild>
      <h3
        ref={headingRef}
        className={`${SECTION_LABEL} group flex items-center gap-1 px-2 py-1`}
        onPointerOver={onHeadingPointerOver}
        onPointerLeave={(event) => {
          cardPause.pointer(false);
          soleCard.pointerLeft(event);
          closeCardSoon();
        }}
        onFocusCapture={(event) => {
          // Only the heading's own DOM. The `...` menu is portalled but still a React child of this
          // heading, so its items' focus events bubble here too; moving between them is not a visit
          // to the heading, and treating it as one opened the card behind the open menu.
          if (!inHeading(event.target)) return;
          // Only an arrival from outside: a move between the heading's own controls, or back from
          // the card, is not a new visit.
          if (focusLeftCardArea(event.relatedTarget)) openCard();
        }}
        onBlurCapture={(event) => {
          if (!inHeading(event.target)) return;
          if (focusLeftCardArea(event.relatedTarget)) closeCard();
        }}
      >
        {/*
          **The name folds the project.** A click (or Enter) on it hides the chats under it and shows
          them again; `aria-expanded` and the chevron say which, and the choice persists like a
          machine's fold (`collapsedProjects`).

          It used to open the card instead, and that click was the keyboard's way *into* the card.
          The card still opens on hover and on keyboard focus arriving here, but it no longer takes
          the keyboard: everything it offers that acts - Pin, the health fix, Edit project - is also
          on the `...` menu beside it, which is in the Tab order. The card's own job is the facts.

          No `aria-label`: the accessible name is the text, so a health mark ("Offline") is read with
          the name rather than hidden behind a label that would have to repeat it.
        */}
        <button
          ref={cardTriggerRef}
          type="button"
          // A stable handle for the specs and the scenarios: the name is the text, and the `...`
          // trigger beside it carries `aria-expanded` too (Radix sets it), so neither finds this alone.
          data-project-fold=""
          aria-expanded={!collapsed}
          aria-controls={collapsed ? undefined : listId}
          aria-describedby={cardOpen ? cardId : undefined}
          className={cn("flex min-w-0 items-center gap-1.5 rounded text-left hover:text-foreground", FOCUS_RING, HIT_TARGET_24)}
          onPointerDown={(event) => {
            // On the press, not the click: the press focuses the name, and focus arriving opens the card.
            if (event.button === 0) cardPause.pause();
          }}
          onClick={toggleCollapsed}
        >
          {collapsed
            ? <ChevronRight className="h-3 w-3 shrink-0" aria-hidden />
            : <ChevronDown className="h-3 w-3 shrink-0" aria-hidden />}
          <Icon className="h-3 w-3 shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{group.name}</span>
          {/* The pin is on the heading as well as in the card, because a pinned group needs to
              say so while the card is closed — otherwise the order looks arbitrary. */}
          {pinned ? <Pin className="h-2.5 w-2.5 shrink-0" aria-hidden /> : null}
          {/*
            A checkout that cannot be driven, marked while the card is shut.

            The *fix* lives in the card (`ProjectHealthAction`); a mark is what makes anybody open
            the card to find it. Without this, "why is nothing working in this project" has an
            answer reachable only by hovering a heading you had no reason to hover -- which is how
            the health affordance came to be unreachable altogether when `ProjectSwitcher`, its
            previous home, was retired.
          */}
          {group.entry && group.entry.health !== "ok" ? (
            <span className="shrink-0 rounded bg-destructive/10 px-1 text-2xs normal-case tracking-normal text-destructive">
              {t(group.entry.health === "unauthenticated" ? "session.chatList.healthSignIn" : "session.chatList.healthOffline")}
            </span>
          ) : null}
          {/* How much is folded away, while it is: a folded heading with no count reads the same
              whether it hides one chat or forty. Drawn rows say it themselves when it is open. */}
          {collapsed && group.sessions.length > 0 ? (
            <span className="shrink-0 font-normal tabular-nums text-muted-foreground">{group.sessions.length}</span>
          ) : null}
        </button>

        <span className="flex-1" />
        {/* Both controls are revealed on hover and on focus, like the session row's own menu: a
            heading that carries two permanent glyphs per group is a column of chrome down a sidebar
            whose whole job is to be scanned. `focus:opacity-100` is what keeps them reachable by
            keyboard, where there is no hover to trigger. Each has a tooltip, and the heading's card
            does not open over either (`CARD_EXEMPT`). */}
        {machine !== undefined ? (
          <Tooltip label={t("session.chatList.newChatIn", { name: group.name })}>
            <button
              type="button"
              {...CARD_EXEMPT}
              aria-label={t("session.chatList.newChatIn", { name: group.name })}
              className={cn(HEADING_ACTION, HEADING_ACTION_REVEAL)}
              onClick={() => openNewChat(machine.machineId, group.folders[0]?.path)}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden />
            </button>
          </Tooltip>
        ) : null}
        <DropdownMenu>
          <Tooltip label={t("session.chatList.projectMenuTitle")}>
            <DropdownMenuTrigger
              {...CARD_EXEMPT}
              aria-label={t("session.chatList.projectMenuAria", { name: group.name })}
              className={cn(HEADING_ACTION, HEADING_ACTION_REVEAL, "data-[popup-open]:bg-accent data-[popup-open]:opacity-100")}
            >
              <MoreHorizontal className="h-3 w-3" aria-hidden />
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuContent
            align="end"
            className="w-56"
            onCloseAutoFocus={(event) => {
              /*
                Edit project opens its panel *here*, once the menu has finished closing, rather than in
                the item's `onSelect`. The menu is modal and traps focus until it unmounts, so a panel
                opened from `onSelect` had its caret pulled back into the closing menu and then dropped
                on <body>; and the menu's own hand-back to its trigger would take it out of the panel.
              */
              if (!editFromMenu.current) return;
              editFromMenu.current = false;
              event.preventDefault();
              openEdit();
            }}
          >
            <DropdownMenuItem onSelect={() => setProjectPinned(group.entryKey, !pinned)}>
              {pinned ? <PinOff className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <Pin className="h-3.5 w-3.5 shrink-0" aria-hidden />}
              <span className="text-sm">{t(pinned ? "session.chatList.unpinProject" : "session.chatList.pinProject")}</span>
            </DropdownMenuItem>
            {assets && machine && isLocal ? group.folders.map(folder => <DropdownMenuItem
              key={`assets:${folder.path}`}
              disabled={contributionAvailability(store.getState(), assets, { machineId: machine.machineId, workspacePath: folder.path }) !== undefined}
              aria-label={group.folders.length > 1 ? `${assets.title} · ${folder.path}` : undefined}
              onSelect={() => { void openAssets(folder.path); }}>
              <span className="min-w-0 text-sm">
                {assets.title}
                {group.folders.length > 1 ? <span className="block font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{folder.path}</span> : null}
              </span>
            </DropdownMenuItem>) : null}
            {/* `Share…`, the health action and anything else a project affords. It reads the same
                entry the heading was built from, so it cannot offer an action for another project. */}
            {group.entry ? <ProjectActions entry={group.entry} /> : null}
            {canAddFolder ? (
              <DropdownMenuItem
                onSelect={() => {
                  if (openAddFolder && group.entry && machine) {
                    openAddFolder({ entry: group.entry, machineId: machine.machineId, machineName: machine.name });
                  } else setAddFolderOpen(true);
                }}
              >
                <FolderPlus className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="text-sm">{t("session.chatList.addFolderToProject")}</span>
              </DropdownMenuItem>
            ) : null}
            {group.entry ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => { editFromMenu.current = true; }}>
                  <Settings className="h-3.5 w-3.5 shrink-0" aria-hidden />
                  <span className="text-sm">{t("session.chatList.editProject")}</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </h3>
      </PopoverAnchor>
      {/*
        `side="right"`, like the session card: the sidebar is on the left, and a card below the
        heading covered the very rows a reader was scanning.
      */}
      <PopoverContent
        ref={cardRef}
        id={cardId}
        side="right"
        align="start"
        sideOffset={8}
        role="dialog"
        aria-label={t("session.chatList.projectCardLabel", { name: group.name })}
        className="w-72 p-0 text-xs"
        onOpenAutoFocus={(event) => {
          cardHadFocus.current = false;
          // Every opening is a hover or a focus arrival now - the click folds the project - so none
          // of them takes the keyboard. See the trigger's comment.
          event.preventDefault();
        }}
        onFocusCapture={() => {
          cardHadFocus.current = true;
          keepCard();
        }}
        onFocusOutside={(event) => {
          // Focus moving back to the heading (Shift+Tab from the card's first control) is still the
          // card's own area; Radix would otherwise dismiss on it, since the heading is not a trigger.
          if (event.target instanceof Node && headingRef.current?.contains(event.target)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          // Back to the heading when focus was in the card; otherwise leave it where it is (a
          // hover close must not pull the keyboard anywhere).
          event.preventDefault();
          // Only when the close left focus nowhere: it was in the card, and now it is on <body> (the
          // card unmounted under it) or still inside. Tabbing or clicking out to another control put
          // focus somewhere the reader chose, and pulling it back would steal it.
          const nowhere = document.activeElement === document.body || cardRef.current?.contains(document.activeElement) === true;
          const hadFocus = cardHadFocus.current;
          cardHadFocus.current = false;
          if (hadFocus && nowhere) {
            restoringFocusAfterEscape.current = true;
            cardTriggerRef.current?.focus();
            // Clear after the focus event completes, so onFocusCapture sees it and doesn't reopen.
            queueMicrotask(() => { restoringFocusAfterEscape.current = false; });
          }
        }}
        onPointerDownOutside={(event) => {
          // A press on the heading is handled by its own click; letting Radix dismiss first
          // would close and reopen the card in one gesture.
          if (event.target instanceof Node && headingRef.current?.contains(event.target)) event.preventDefault();
        }}
        onPointerEnter={() => {
          soleCard.pointerInCard();
          keepCard();
        }}
        onPointerLeave={closeCardSoon}
        onBlurCapture={(event) => {
          if (focusLeftCardArea(event.relatedTarget)) closeCard();
        }}
      >
        <ProjectCard group={group} pinned={pinned} onTogglePin={() => setProjectPinned(group.entryKey, !pinned)} onEdit={() => { closeCard(); openEdit(); }} />
      </PopoverContent>
      </Popover>
      {pluginError ? (
        <p role="alert" className="flex items-start gap-1 px-2 text-xs text-destructive">
          <span className="min-w-0 flex-1">{pluginError}</span>
          <button
            type="button"
            onClick={() => setPluginError(undefined)}
            aria-label={t("misc.dialog.close")}
            className={`-my-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground ${FOCUS_RING}`}
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        </p>
      ) : null}
      {/* Unmounted rather than hidden while folded, as `MachineSection` does with its rows: each one
          carries per-session subscriptions that a folded project has no reason to keep paying for. */}
      {collapsed ? null : <ul ref={listRef} id={listId}>{group.sessions.slice(0, shown).map(renderRow)}</ul>}
      {/*
        The rest, and how much of it there is.

        A quiet continuation marker at rest, with the remaining count on hover. The accessible name
        always includes the count and project; the row has no fold chevron to confuse with a heading.
      */}
      {!collapsed && remaining > 0 ? (
        <button
          type="button"
          data-more-chats
          aria-label={t("session.chatList.loadMoreAria", { count: remaining, name: group.name })}
          className={cn(
            "group/more flex w-full items-center rounded-md py-1.5 pl-[1.875rem] pr-2 text-left text-xs text-muted-foreground hover:bg-accent",
            FOCUS_RING,
          )}
          onClick={() => {
            focusFrom.current = shown;
            setBatches((held) => held + 1);
          }}
        >
          <span aria-hidden data-more-chats-content className="inline-flex h-4 min-w-0 items-center opacity-60">
            <SvgIcon iconNode={MORE_CHATS_ICON} viewBox="0 0 30 24" data-more-chats-rest className="h-4 w-5 group-hover/more:hidden" />
            <span data-more-chats-label className="hidden min-w-0 truncate group-hover/more:block">{t("session.chatList.loadMore", { count: remaining })}</span>
          </span>
        </button>
      ) : null}
      {/* Held outside both the menu and the popover, which Radix unmounts the moment an item is
          selected — state owned in there is destroyed in the same tick it is set. */}
      {addFolderOpen && canAddFolder && group.entry && machine ? (
        <AddFolderToProjectDialog
          entry={group.entry}
          machineId={machine.machineId}
          machineName={machine.name}
          onClose={() => setAddFolderOpen(false)}
        />
      ) : null}
    </div>
  );
}

/**
 * What the heading knows, said once: the name, how much is in it, where it is, and the one action.
 *
 * The count is `sessionCount` — what the group holds **before** the horizon — rather than the number
 * of rows drawn. A count that shrank when the reader narrowed the window would read as sessions
 * having been lost, and the card is not the place to re-explain a filter.
 */
function ProjectCard({
  group,
  pinned,
  onTogglePin,
  onEdit,
}: {
  group: SidebarGroup;
  pinned: boolean;
  onTogglePin: () => void;
  onEdit: () => void;
}) {
  const t = useT();
  const Icon = group.kind === "folder" ? Folder : FolderGit2;
  const count = group.sessionCount === 1
    ? t("session.chatList.sessionCount_one", { count: 1 })
    : t("session.chatList.sessionCount_other", { count: group.sessionCount });

  return (
    <>
      <div className="flex items-center gap-2 px-3 py-2">
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">{group.name}</span>
        <Tooltip label={t(pinned ? "session.chatList.unpinProject" : "session.chatList.pinProject")}>
        <button
          type="button"
          aria-label={t(pinned ? "session.chatList.unpinProject" : "session.chatList.pinProject")}
          className={cn(
            "flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-accent",
            pinned ? "text-foreground" : "text-muted-foreground",
            HIT_TARGET_24, FOCUS_RING,
          )}
          onClick={onTogglePin}
        >
          <Pin className="h-3.5 w-3.5" aria-hidden />
        </button>
        </Tooltip>
      </div>
      <div className="flex items-center gap-2 px-3 pb-2 text-muted-foreground">
        <MessageSquare className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>{count}</span>
        {/* A folder heading names a folder, so the project it belongs to is not otherwise on screen.
            A project heading already is its project, so this would be the same word twice. */}
        {group.kind === "folder" && group.entry ? (
          <span className="min-w-0 truncate">{t("session.chatList.inProject", { name: group.entry.name })}</span>
        ) : null}
      </div>
      {group.folders.length > 0 ? (
        <div className="border-t border-border px-3 py-2">
          {/* Every folder, which is the thing a single `path` field could never say. `dir="rtl"`
              with `text-left` truncates a long path from the *front*, keeping the leaf visible —
              the end of a checkout path is what tells two of them apart. */}
          {group.folders.map((folder) => (
            <p key={folder.path} className="flex items-center gap-2 py-0.5 text-muted-foreground">
              <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden />
              <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono text-xs" title={folder.path}>{folder.path}</span>
            </p>
          ))}
        </div>
      ) : null}
      {/*
        "This checkout cannot be driven right now, and here is the button that might fix it."

        It hung under `ProjectSwitcher`'s trigger and had no home after the inversion -- the design
        said health moves onto the project heading and only half of that landed, leaving a reader
        with an unreachable checkout no surface anywhere that said so. The card is where it belongs:
        one button per broken checkout, beside the folders those checkouts are.
      */}
      {group.entry ? (
        <div className="px-3 pb-2 empty:hidden">
          <ProjectHealthAction entry={group.entry} />
        </div>
      ) : null}
      {group.entry ? (
        <div className="border-t border-border">
          <button
            type="button"
            className={cn("flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent", FOCUS_RING_ROW)}
            onClick={onEdit}
          >
            <Settings className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span>{t("session.chatList.editProject")}</span>
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * How long the card waits after the pointer leaves the heading (or the card) before closing: long
 * enough to cross the `sideOffset` gap into the card, short enough that moving on reads as moving on.
 */
const CARD_CLOSE_GRACE_MS = 200;
