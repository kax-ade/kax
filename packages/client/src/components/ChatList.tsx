import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Archive, ArchiveRestore, MessageSquarePlus, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24_POSITIONED } from "./ui/hit-target.js";
import { useChatListModel } from "./use-chat-list.js";
import { MachineSection } from "./MachineSection.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { setDoneReason, useIsSessionObserver } from "./session-done.js";
import { AddThisMachineButton } from "./AddThisMachine.js";
import { openDraftPane } from "../workbench/openDraft.js";
import { useEnrolThisMachine } from "../daemon/useEnrolThisMachine.js";
import { applyMachineSessionView, categorizeHosts, lastActivityAt, relativeTime, sessionTitle } from "./session-list.js";
import { useMachineSessionView } from "./useMachineSessionView.js";
import type { HostGroup } from "./session-list.js";
import { badgeLabel, pendingFor } from "./transcript/mentions.js";

/**
 * The ONLINE / OFFLINE headings over the machine roster.
 *
 * Quieter than the machines under it and louder than nothing, which is the whole job: it is the CHATS
 * heading's own type (`text-[10px] uppercase tracking-wider text-muted-foreground`) one level in, so
 * the sidebar has two sizes of label rather than three. `px-2` lines the word up with the machine
 * names below it instead of with the section title above, because the group it opens is the rows.
 */
const CATEGORY_HEADING = "px-2 pt-1 text-[10px] uppercase tracking-wider text-muted-foreground";

const STATUS: Record<string, string> = {
  running: "bg-ok",
  ended: "bg-muted-foreground",
  error: "bg-destructive",
};

/**
 * How often the rows re-date themselves. Half a minute, so "just now" is never more than ~30s stale
 * at the one boundary a person is watching; every coarser boundary (m -> h -> d) is far enough away
 * that the same tick lands well inside it.
 */
const CLOCK_INTERVAL_MS = 30_000;

/**
 * A wall clock that ticks while it is mounted.
 *
 * `relativeTime` is computed during render, so with nothing subscribed changing - the idle sidebar,
 * which is most of the time - a row that said "just now" still said it hours later. One timer for
 * the whole list, not one per row, and it is bound to the mounted list: the sidebar unmounts this
 * section when the rail hides it, so a hidden chat section runs no timer at all.
 */
function useClock(intervalMs: number = CLOCK_INTERVAL_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * The conversation list, scoped to the project the switcher above it selects and grouped by the
 * machine each session runs on.
 *
 * Deliberately one line and no path: within one project every session shares the checkout, so a
 * path on the row is a column of identical text. What differs is what the session is about and when
 * it last moved, and both fit on one line - which doubles how many conversations the sidebar shows
 * without scrolling.
 */
export function ChatList({
  onOpenSession,
  heading = true,
}: {
  onOpenSession: (sessionId: string) => void;
  /**
   * False when the list is a VS Code view pane: the pane already draws a
   * collapsible "CHATS" header, so ours would be the same word twice.
   */
  heading?: boolean;
}) {
  const t = useT();
  /*
    The offer to add *this* machine, and the click that fulfils it (#51). Held here rather than inside
    `useChatListModel` because the switcher reads that model too, and a second copy of this hook would
    give the two surfaces two `busy` latches and two error slots for one act.
  */
  const enrolment = useEnrolThisMachine({ label: t("session.chatList.thisMachine") });
  const { active, entries, hosts } = useChatListModel(enrolment.pending);
  /*
    Unsent chats, one per machine. Read here rather than inside `SessionRow` so the placeholder row
    and the `+` above it are decided in the same render from the same value - the whole point of the
    row is that it says a draft exists, and two subscriptions could disagree for a frame.
  */
  const drafts = useSessionState((s) => s.drafts);
  const setDraft = useSessionState((s) => s.setDraft);
  const transcripts = useSessionState((s) => s.transcripts);
  // Not derivable from `transcripts`: whether an event is a witness to activity depends on the state
  // the session was in when it arrived, which only the store saw. See `lastActivityAt`.
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  /*
    The editor area shows one thing, so the sidebar highlights one row. When that thing is a draft
    the session marker is deliberately left alone -- clearing it would delete this project's
    selection memory, and coming back from a new chat would land nowhere -- so the two are resolved
    here instead: a live draft marker wins, and the session rows go quiet behind it.
  */
  const activeDraftMachineId = useSessionState((s) => s.activeDraftMachineId);
  /*
    ...but only when that draft has a row here to take the highlight. The marker is set the moment
    the editor says a draft tab became active, which is *before* the panel mounts and mints the
    draft, and it names a machine this list may not even be drawing under the current project. Both
    cases would otherwise read as "nothing is selected" while something plainly is.
  */
  const draftIsListed =
    activeDraftMachineId !== undefined &&
    drafts[activeDraftMachineId] !== undefined &&
    hosts.some((host) => host.machineId === activeDraftMachineId);
  /**
   * Whether the emptiness below is a fact or an absence of facts.
   *
   * The projects and the sessions both arrive over the socket, so before it is open the entry count
   * is zero for a reason that has nothing to do with what exists - and the advice keyed on it told a
   * first-run user to add a project they may well already have. A disconnected sidebar knows nothing
   * and has to say that instead.
   */
  const connection = useSessionState((s) => s.connection);
  const now = useClock();
  /*
    Display order, computed from `hosts` rather than baked into it. `hosts` keeps its build order for
    the consumers that read it positionally; how a sidebar chooses to stack rows is this file's
    business. See `categorizeHosts` for the three buckets and why `pending` is one of them.
  */
  const machines = useMemo(() => categorizeHosts(hosts), [hosts]);
  /**
   * One machine, wherever its category put it.
   *
   * A function rather than a component because everything it closes over -- the enrolment latch, the
   * drafts, the clock, the active markers -- belongs to this render and would otherwise be eleven
   * props threaded through a wrapper that adds nothing. It is called from three places now (online,
   * offline, the enrol offer), which is precisely why it is written once: three copies of a
   * `<MachineSection>` invocation is three chances for one category's rows to drift from another's.
   *
   * No hooks in here, and there must not be: it runs a variable number of times per render.
   * `MachineSection` and `MachineSessions` are real components, so the hooks they need are their own.
   */
  const renderHost = (host: HostGroup) => (
    <MachineSection
      key={host.machineId}
      host={host}
      /*
        Only the pending row passes anything here, and a pending row gets *no* `...`.

        Not a `+` that spawns: there is no machine to spawn on yet. One click enrols this box
        and then opens a draft against the id the relay just gave it. A menu in its place would
        be three dead items - a machine that is not enrolled has no sessions to order and no
        settings to open - and the enrol button is the one affordance a reader in this state
        needs. Every other row gets `MachineRowMenu` by default.
      */
      addSlot={
        host.pending ? (
          <AddThisMachineButton
            name={host.name}
            busy={enrolment.busy}
            onAdd={async () => {
              const outcome = await enrolment.enrol();
              // A `problem` is already rendered below as the section's error, and `null` means
              // nothing was attempted; either way there is nothing to open.
              if (outcome === null || !("machineId" in outcome)) return;
              /*
                Straight into a draft chat. This used to hoist a `SpawnFlow` up to this
                component, because enrolment succeeding is exactly what removes the pending row
                and a dialog owned by that row would be unmounted in the tick it opened. A draft
                does not have that problem at all: it is store state keyed by the machine id the
                relay just minted and a tab in the editor area, neither of which is inside the
                row that vanishes. So the hoisted state is gone rather than moved.
              */
              if (drafts[outcome.machineId] === undefined) setDraft(outcome.machineId, {});
              void openDraftPane(outcome.machineId);
            }}
          />
        ) : undefined
      }
    >
      <MachineSessions
        host={host}
        transcripts={transcripts}
        liveEventAt={liveEventAt}
        now={now}
        activeSessionId={draftIsListed ? undefined : activeSessionId}
        hasDraft={drafts[host.machineId] !== undefined}
        draftActive={activeDraftMachineId === host.machineId}
        onOpenSession={onOpenSession}
      />
    </MachineSection>
  );

  return (
    /**
     * `min-w-0`, and it is what makes every `truncate` below work at all.
     *
     * In the scenario frame this section is a child of a fixed-width column, so its width was
     * decided for it and the rows truncated. In the *real* sidebar it is portaled into VS Code's
     * `.view-pane-content`, which the pane sets to `display: flex; align-items: stretch` in a **row**
     * direction - so this becomes a flex item, and a flex item's default `min-width: auto` refuses to
     * shrink below its own min-content width. Its min-content width is the longest chat title, since
     * `truncate`'s `white-space: nowrap` makes a title unbreakable. Measured in Chromium: a 287px
     * pane held a 799px section, so the title ran under the editor and the time and the row's action
     * menu were pushed clean off the pane. Nothing inside could fix it - `truncate` can only
     * ellipsize against a width, and there was no width to ellipsize against.
     *
     * `min-w-0` restores the width: the section shrinks to the pane's 287px, the rows are handed a
     * bound, and the elastic title cell gives way while everything `shrink-0` to its right stays put.
     * A no-op in the block and column-flex parents this component has elsewhere.
     */
    <section aria-label={t("session.chatList.sectionAria")} className="flex min-h-0 min-w-0 flex-auto flex-col">
      {/*
        A word, and no control beside it.

        This row carried a `+` that started a chat on a machine it *inferred*, because the CHATS row
        names none. That inference is gone: a chat runs somewhere, so the control that starts one
        lives on the machine row that says where (design 2026-08-28). The workbench's own pane title
        no longer contributes one either -- see the deleted `chatsViewActions`.
      */}
      {heading ? (
        <h2 className="truncate px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-muted-foreground">
          {t("session.chatList.heading")}
        </h2>
      ) : null}
      <div className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {/* Guidance, not a second control. "Add project" has exactly one home - the project menu -
            and a sidebar that says nothing at all leaves a first-run user with no way to guess it.
            It moved here from the retired Projects pane, which was the only surface that said it.

            Keyed on "nothing is *registered*", not "there are no entries", because the case that
            needs the advice most is the one where entries exist anyway: a machine whose sessions
            were all discovered on disk shows an inferred directory per cwd, and testing the entry
            count would hide the pointer from precisely the user who has never added a project. */}
        {connection !== "connected" && entries.length === 0 ? (
          <p aria-label={t("session.chatList.unavailableAria")} className="px-2 py-3 text-xs text-muted-foreground">
            {connection === "connecting" || connection === "reconnecting"
              ? t("session.chatList.connecting")
              : t("session.chatList.disconnected")}
          </p>
        ) : entries.every((entry) => entry.kind !== "registered") ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            {t("session.chatList.noProjects")}
          </p>
        ) : hosts.every((host) => host.sessions.length === 0) ? (
          /* Keyed on the sessions rather than on `hosts`, which is no longer the same question: a
             host is listed for a machine the project *could* run on, so an untouched project draws a
             row and a `+` per machine and would otherwise say nothing about being empty. */
          <p className="px-2 py-2 text-xs text-muted-foreground">{t("session.chatList.noSessions")}</p>
        ) : null}
        {/* **The roster, stacked by liveness rather than dotted with it** (design 2026-09-02).

            The headings are emitted here rather than inside `MachineSection` for a structural reason,
            not a stylistic one: that component owns a `<div>` holding its `<h3>` and its `<ul>`, and
            two of its tests assert that nothing else is in there. A heading rendered as a sibling of
            the row it labels would live in the block belonging to *one* machine while naming a group
            of them, which is wrong in the DOM before it is wrong in a test.

            `role="group"` rather than a heading level. The pane above is an `<h2>` and every machine
            is an `<h3>`; slotting a third level between them would push every row to `<h4>` and
            rewrite every `getByRole("heading", { level: 3 })` in the suite to buy an announcement a
            labelled group already makes. The visible word is `aria-hidden` beside it so the group is
            named once rather than twice.

            **Only non-empty categories draw.** A single-machine local user has no offline machines
            and an OFFLINE heading over nothing would be a question with no answer under it; the
            surviving ONLINE heading still earns its place, because it is what says the other category
            exists at all.

            **A machine that changes liveness remounts**, and that is a cost of grouping rather than
            an oversight. Its `key` is stable, but its DOM *parent* is not: React reconciles by key
            within a parent, so crossing from one wrapper to the other unmounts `MachineSection` and
            mounts a fresh one. It loses that row local state -- an open context menu, and focus if it
            was inside the row -- on an event the reader did not cause. Before the split a flip only
            repainted a dot.

            Kept anyway, because the alternatives are worse than the symptom. One flat parent with
            the headings as siblings would reconcile, but then the group has no element to be, and
            `aria-owns` buys the announcement back by hand-maintaining an id list -- a much larger
            thing to get wrong. And the row is *moving between two places on screen* by design: a
            reader watching a machine drop off sees it jump regardless, so the menu closing with it
            is nearer to right than to surprising. Revisit if liveness ever flaps. */}
        {machines.online.length > 0 ? (
          <div role="group" aria-label={t("session.chatList.categoryOnlineAria")}>
            <p aria-hidden className={CATEGORY_HEADING}>{t("session.chatList.categoryOnline")}</p>
            {machines.online.map(renderHost)}
          </div>
        ) : null}
        {machines.offline.length > 0 ? (
          <div role="group" aria-label={t("session.chatList.categoryOfflineAria")}>
            <p aria-hidden className={CATEGORY_HEADING}>{t("session.chatList.categoryOffline")}</p>
            {machines.offline.map(renderHost)}
          </div>
        ) : null}
        {/* Last, and under neither heading. The enrol offer is *this* box before the relay has given
            it an identity, so it has no liveness to be grouped by -- filing it under OFFLINE would
            state a fact about a machine the relay has never heard of. See `categorizeHosts`. */}
        {machines.pending.map(renderHost)}
        {/* No banner between the list and the error. There used to be one carrying "this machine
            was added; it joins the workspace when the local daemon restarts", with [Restart now]
            beside it. The daemon picks the binding up on its own, so the sentence has nothing left to
            say and the button has nothing left to do. */}
        {enrolment.error !== null ? (
          <p role="alert" className="mx-1 mb-1 px-2 py-1 text-xs text-destructive">
            {/* The CLI's own sentence. It names the role gate an ordinary member hits, which is what
                tells them to ask an admin for a key rather than retry the click. */}
            {enrolment.error}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/**
 * The row an unsent chat gets, under the machine it will run on.
 *
 * It exists so that a draft is not something you can only reach from the tab that opened it: close the
 * tab, come back tomorrow, and the machine still says there is a message waiting on it. Clicking it
 * focuses the pane -- the same "create or focus" the `+` performs, minus the create, because there is
 * demonstrably a draft here already.
 *
 * Labelled from the draft's own text when there is any, because that is what tells two visits apart;
 * from the machine otherwise. No timestamp and no status dot: neither is a fact about something that
 * has not happened yet, and inventing "just now" for a draft would put it in the same visual class as
 * a conversation that is actually moving.
 */
/**
 * One machine's rows: its draft, then the sessions its own view lets through.
 *
 * A component rather than the body of a `map`, because the per-machine order and horizon come from
 * a hook and a hook cannot be called in a loop. Which is the right shape anyway: the list under a
 * machine now depends on that machine's own state, so a change to one machine's window re-renders
 * one of these rather than the whole sidebar.
 */
function MachineSessions({
  host,
  transcripts,
  liveEventAt,
  now,
  activeSessionId,
  hasDraft,
  draftActive,
  onOpenSession,
}: {
  host: HostGroup;
  transcripts: Map<string, SessionEventMsg[]>;
  liveEventAt: Map<string, string>;
  now: number;
  /** The open session, or `undefined` when a draft holds the highlight instead. */
  activeSessionId: string | undefined;
  hasDraft: boolean;
  draftActive: boolean;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const { sort, window, setWindow } = useMachineSessionView(host.machineId);
  /*
    The @-mention badges, and *this reader's* own id to filter them by.

    `mention.state` carries a map for everybody in the session rather than an addressed count, because
    the daemon broadcasts it (see the protocol's `MentionState`); picking your own row out of it is
    the client's job and this is where it happens.
  */
  const mentions = useSessionState((s) => s.mentions);
  const viewerUserId = useSessionState((s) => s.userId);
  /*
    `activeSessionId` is passed as the session to keep regardless of the horizon - see
    `applyMachineSessionView`. Note this is the *open* session rather than the highlighted one: when
    a draft holds the highlight the caller sends `undefined`, so a month-old session that happens to
    still be open elsewhere is not pinned into a list that has stopped pointing at it.
  */
  const sessions = applyMachineSessionView(
    host.sessions, { sort, window }, transcripts, liveEventAt, now, activeSessionId,
  );
  /*
    Rows the daemon has not yet named, which `applyMachineSessionView` is holding back so that none
    of them appears as its folder and renames itself a moment later.

    Needed here because the horizon's own empty state below would otherwise explain their absence
    wrongly: "no sessions in the last 7 days", beside a button offering to widen a window that is
    not what hid them. A machine whose conversations are merely being read is a machine that is
    busy, not one that is empty.
  */
  const naming = host.sessions.some((session) => session.titlePending === true);

  return (
    <>
      {/*
        The draft, above the sessions and never sorted among them.

        It is the newest thing under this machine by construction and it is not a conversation
        yet, so it does not compete for a position in an activity-ordered list. When the spawn
        lands the controller retires the draft and the roster already holds the real session, so
        this row is *replaced in place* by that session's own - which is why the two are
        deliberately drawn at the same indent and the same height.

        Above the horizon as well as above the sort: a draft has no last response to measure, and a
        new chat vanishing the moment it is created would be the filter contradicting the button
        that made it.
      */}
      {hasDraft ? (
        <DraftRow machineId={host.machineId} machineName={host.name} active={draftActive} />
      ) : null}
      {sessions.map((session) => (
        <SessionRow
          key={session.sessionId}
          session={session}
          title={sessionTitle(session, transcripts)}
          when={relativeTime(lastActivityAt(session, transcripts, liveEventAt), now)}
          active={session.sessionId === activeSessionId}
          mentions={pendingFor(mentions.get(session.sessionId), viewerUserId)}
          onOpenSession={onOpenSession}
        />
      ))}
      {/*
        The horizon hid everything it had.

        Only when the machine *has* sessions and the window is what is hiding them - a machine with
        nothing at all is the list's own `noSessions` sentence, one level up, and saying both would
        be two different explanations for one empty space. The button is the fix rather than a hint
        at where the fix lives, because the control that caused this is four pixels above it and
        pointing at it would be worse than doing it.
      */}
      {/*
        Being read, not empty. Ahead of the horizon's message below and outranking it, because a row
        held back for naming is hidden by *this* and not by the window — offering to widen the
        window would be an explanation that is simply untrue, attached to a button that would not
        help. Says nothing once anything is on screen: a machine listing nine conversations while a
        tenth is read does not need a note about the tenth.
      */}
      {sessions.length === 0 && naming ? (
        <li
          role="status"
          className="flex items-center gap-1.5 px-2 py-1.5 pl-9 text-[11px] text-muted-foreground"
        >
          <span aria-hidden className="animate-pulse motion-reduce:animate-none">{"✻"}</span>
          <span className="min-w-0 truncate">{t("session.chatList.naming")}</span>
        </li>
      ) : null}
      {sessions.length === 0 && !naming && host.sessions.length > 0 && window !== "all" ? (
        <li className="flex items-center gap-1.5 px-2 py-1.5 pl-9 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">
            {t(window === "7d" ? "session.chatList.windowEmpty7d" : "session.chatList.windowEmpty1m")}
          </span>
          <button
            type="button"
            className={`shrink-0 rounded px-1 py-0.5 underline underline-offset-2 hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
            onClick={() => setWindow("all")}
          >
            {t("session.chatList.windowShowAll")}
          </button>
        </li>
      ) : null}
    </>
  );
}

function DraftRow({
  machineId,
  machineName,
  active,
}: {
  machineId: string;
  machineName: string;
  /** Whether the editor area is showing this draft. Same wash, same numbers, as `SessionRow`. */
  active: boolean;
}) {
  const t = useT();
  const draft = useSessionState((s) => s.drafts[machineId]);
  const summary = draft?.text?.trim().split(/\r?\n/, 1)[0] ?? "";
  const title = summary === "" ? t("spawn.draft.rowUntitled") : summary;

  return (
    /* The active/hover pair `SessionRow` documents at length: hover only when not active, so the
       row does not go *fainter* under the pointer than it is at rest. */
    <li
      className={cn(
        "group relative rounded-md",
        active ? "bg-foreground/[0.16]" : "hover:bg-foreground/[0.08]",
      )}
    >
      <button
        type="button"
        aria-label={t("spawn.draft.rowAria", { machine: machineName, title })}
        className="flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-2 text-left"
        onClick={() => void openDraftPane(machineId)}
      >
        {/* The one icon left in the list, and with the italics the only mark that says this row is
            not a conversation yet. Session rows carry no icon of their own any more - a vendor badge
            repeated down every row of a single-vendor machine said the same thing on all of them -
            so this glyph reads as *draft* rather than as *some other vendor*. It is not a vendor
            mark in any case: a draft with no provider chosen has no vendor to draw, and one that has
            would claim more certainty than a row for an unsent message should. */}
        <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm italic text-muted-foreground">{title}</span>
      </button>
    </li>
  );
}

/**
 * The status dot, and it leads the row rather than trailing it.
 *
 * It used to sit at the far right, after the timestamp, where it was the last thing a left-to-right
 * reader reached and the first thing a narrowing sidebar squeezed. Liveness is what somebody scans a
 * conversation list *for* - "which of these is still going" - so it belongs at the eye's entry
 * point, ahead of the name, in one straight column the reader can run down.
 * Every other cell on the row is elastic or right-aligned; this one is a fixed 6px at a fixed
 * offset, which is what makes a column out of it.
 *
 * Still decorative, and for the unchanged reason: the row's own `aria-label` states the status in
 * words, so announcing it again would be the same fact twice. Colour alone is fine for a *duplicate*
 * cue.
 */
function StatusDot({ status }: { status: string }) {
  const t = useT();
  return (
    <span
      aria-hidden
      title={t("session.chatList.statusTitle", { status })}
      className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS[status] ?? "bg-muted-foreground")}
    />
  );
}

/**
 * One item of {@link SessionRowMenu}, which may be dead - and if it is, says why *reachably*.
 *
 * **`aria-disabled`, not Radix's `disabled`**, which is the same choice `SessionHeader` makes for
 * the Done button and for a sharper reason here. Radix renders a `disabled` item as
 * `RovingFocusGroup.Item focusable={false}`, so arrow keys step straight over it: a keyboard reader
 * never lands on Delete and so never hears that deleting is not built yet. The shared item class
 * adds `data-[disabled]:pointer-events-none` on top, which kills the `title` as well - so the one
 * sentence explaining the dead item was reachable by neither input device. Left as
 * `aria-disabled`, the item keeps its place in the menu's roving focus, announces itself as
 * unavailable, and carries the reason as a description.
 *
 * `aria-describedby` rather than text inside the item, because these items set `aria-label` and a
 * label *replaces* the children: a bare `sr-only` span would be swallowed. A description is
 * announced beside the name instead of replacing it.
 *
 * `preventDefault` on a blocked select, because Radix closes the menu on `onSelect` unless told
 * otherwise - and a dead item that dismisses the menu when pressed looks exactly like one that did
 * something.
 */
function RowMenuItem({
  label,
  reason,
  onSelect,
  children,
}: {
  label: string;
  reason: string | undefined;
  onSelect?: () => void;
  children: ReactNode;
}) {
  const reasonId = useId();
  const blocked = reason !== undefined;
  return (
    <DropdownMenuItem
      aria-label={label}
      {...(blocked ? { title: reason, "aria-disabled": true, "aria-describedby": reasonId } : {})}
      className={cn(blocked && "cursor-default opacity-40")}
      onSelect={(event) => {
        if (blocked) {
          event.preventDefault();
          return;
        }
        onSelect?.();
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

/**
 * The row's `...` menu: rename, archive, delete.
 *
 * ## Why a menu where there used to be a pencil
 *
 * The pencil was one verb wearing the whole gutter, and the gutter is the only place a row-scoped
 * action can go. Adding archive beside it would have meant two 24px targets in 28px of reserved
 * space - they would have had to overlap, which is the exact defect `HIT_TARGET_24`'s own doc was
 * written to prevent - and delete would have made three. One trigger holding a list scales instead:
 * the row keeps its single 24px target and its density, and the next verb costs a line rather than a
 * redesign.
 *
 * ## Archive is `session.setDone`
 *
 * There is no separate archive command, and this is a decision rather than a gap: `session.setDone`
 * is exactly "file this conversation away, reversibly", which is what the verb means here. What it
 * is *not* is `/archives/*`, the encrypted transcript backup - a different feature that owns the
 * word elsewhere in the protocol, which is why this paragraph exists. The header's button still says
 * `Done` for the same flag; one state, two words, and the word here is the one the sidebar was asked
 * for.
 *
 * The item is disabled under the same prediction that button makes ({@link setDoneReason}), so the
 * two surfaces refuse in the same cases with the same stated reason instead of one of them sending a
 * command the daemon is known to reject.
 *
 * ## Delete is inert on purpose
 *
 * No command backs it - `session.*` has no delete at all. It is drawn rather than omitted because
 * "can I delete this?" is a question the menu should answer, and a menu that simply lacks the item
 * answers with silence, which reads as "look elsewhere" rather than as "not yet". Dead, but
 * reachable, and carrying the sentence that says why - see {@link RowMenuItem}.
 */
function SessionRowMenu({
  session,
  title,
  onRename,
}: {
  session: SessionSummary;
  title: string;
  onRename: () => void;
}) {
  const t = useT();
  const controller = useController();
  const isObserver = useIsSessionObserver(session.sessionId);
  const done = session.done === true;
  const archiveReason = setDoneReason(session.state, isObserver, done);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t("session.chatList.sessionMenuAria", { title })}
        title={t("session.chatList.sessionMenuTitle")}
        /* The *positioned* variant: this trigger is already `absolute`, and `HIT_TARGET_24`'s
           `relative` would silently win over it (Tailwind emits `.relative` after `.absolute`, and a
           template-literal `className` gets no `tailwind-merge` to arbitrate) - dropping the glyph
           out of its corner and back into the row's flow. Its 20x20 box becomes a 24x24 target
           inside the `pr-7` the row already reserves, so nothing under it moves.

           `data-[state=open]` keeps it lit while its own menu is up: the pointer has left the row to
           reach the items, so the `group-hover` that revealed it is gone, and a trigger that
           disappears under an open menu leaves the menu belonging to nothing. */
        className={`absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100 data-[state=open]:bg-accent data-[state=open]:text-foreground data-[state=open]:opacity-100 ${HIT_TARGET_24_POSITIONED}`}
      >
        <MoreHorizontal className="h-3 w-3" aria-hidden />
      </DropdownMenuTrigger>
      {/* `align="end"`, so the menu hangs off the gutter it was opened from rather than off the far
          side of a 280px sidebar, and narrow enough that three one-word verbs do not look lost. */}
      <DropdownMenuContent align="end" className="w-44">
        <RowMenuItem
          label={t("session.chatList.renameSessionAria", { title })}
          reason={undefined}
          onSelect={onRename}
        >
          <Pencil className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="text-sm">{t("session.chatList.renameTitle")}</span>
        </RowMenuItem>
        <RowMenuItem
          label={done
            ? t("session.chatList.unarchiveSessionAria", { title })
            : t("session.chatList.archiveSessionAria", { title })}
          reason={archiveReason}
          onSelect={() => controller.setSessionDone(session.sessionId, !done)}
        >
          {done ? (
            <ArchiveRestore className="h-3.5 w-3.5 shrink-0" aria-hidden />
          ) : (
            <Archive className="h-3.5 w-3.5 shrink-0" aria-hidden />
          )}
          <span className="text-sm">
            {done ? t("session.chatList.unarchive") : t("session.chatList.archive")}
          </span>
        </RowMenuItem>
        <DropdownMenuSeparator />
        <RowMenuItem
          label={t("session.chatList.deleteSessionAria", { title })}
          reason={t("session.chatList.deleteUnavailable")}
        >
          <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="text-sm">{t("session.chatList.delete")}</span>
        </RowMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One conversation.
 *
 * **`memo`ised, and the reason is measured.** Titles arrive behind the roster, one
 * `session.lifecycle` per conversation, and each one replaces a single entry in a map the store
 * clones wholesale — so without this every title landing re-rendered *every* row. At 287
 * conversations that was 19.0s of storm against 2.4s to paint the list once
 * (`e2e/chat-list-roster-size.spec.ts`). Shallow comparison is enough because every prop is either a
 * primitive or an identity the store preserves for a session that did not change: `session` is the
 * summary object itself, and `title`/`when` are strings.
 *
 * The prop that can quietly break this is `onOpenSession`. It is a `useCallback` at the one
 * production call site (`workbench/views.tsx`); an inline arrow there would fail every row's compare
 * and switch the memo off without any test noticing.
 */
const SessionRow = memo(function SessionRow({
  session,
  title,
  when,
  active,
  mentions,
  onOpenSession,
}: {
  session: SessionSummary;
  title: string;
  when: string;
  active: boolean;
  /** Unanswered @-mentions of *this reader*, already filtered. 0 draws nothing. */
  mentions: number;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const controller = useController();
  const [draft, setDraft] = useState<string | undefined>();
  // `undefined` rather than 0 so there is one test for "is there a badge", used by both the numeral
  // and the label that replaces the row's sentence.
  const badge = badgeLabel(mentions);

  /**
   * Where the keyboard goes when the editor closes.
   *
   * Leaving the input is not the same as *leaving the row*: `setDraft(undefined)` unmounts the
   * focused element, and the browser's answer to that is `document.body` - so a reader who renamed
   * from the keyboard was dropped out of the list and had to tab back in from the top of the app.
   *
   * A flag rather than a call at the keystroke, because the button to focus does not exist yet at
   * that moment: it is the editor's *replacement*, rendered on the next pass. And set only on Enter
   * and Escape, never on blur - a blur means the focus has already gone somewhere the reader chose,
   * and pulling it back would be this row fighting the click that left it.
   */
  const openRef = useRef<HTMLButtonElement>(null);
  const [returnFocus, setReturnFocus] = useState(false);
  useEffect(() => {
    if (draft !== undefined || !returnFocus) return;
    openRef.current?.focus();
    setReturnFocus(false);
  }, [draft, returnFocus]);

  function commit() {
    const next = draft?.trim();
    if (next && next !== session.name) controller.renameSession(session.sessionId, next);
    setDraft(undefined);
  }

  /** Close the editor with the keyboard, and take the keyboard back to the row. */
  function close(save: boolean) {
    setReturnFocus(true);
    if (save) commit();
    else setDraft(undefined);
  }

  /**
   * A wash of `--foreground`, not of `--accent`, and measured rather than picked.
   *
   * This row used to be `hover:bg-accent/60` with `bg-accent` for the active one, and **both were
   * invisible**, for two independent reasons that hid each other. The alpha modifier compiled to no
   * rule at all (`tailwind.config.js`), and even repaired it would have changed nothing here:
   * `theme/resolve.ts` gives `--accent` the same `p.surface` value it gives `--card`, and this list
   * *sits on* `--card` - so 60% of the accent over the sidebar is the sidebar. Measured in Chromium:
   * `color(srgb 0.968627 0.968627 0.972549 / 0.6)` over `rgb(247, 247, 248)`, i.e. exactly the same
   * pixels. The active row had the same problem without even the modifier to blame.
   *
   * `--foreground` is the colour a palette guarantees is legible against its own surface, so a wash
   * of it moves in a visible direction by construction. 0.08 and 0.16 are the numbers
   * `workbench/theme.ts` calibrated for `list.hoverBackground` and
   * `list.activeSelectionBackground` - the VS Code trees in the same window - so a chat row and an
   * Explorer row now highlight by the same amount instead of two unrelated amounts.
   *
   * Hover is applied **only when the row is not active**: both classes set `background-color`, the
   * `hover:` variant wins on specificity order, and an active row would otherwise get *fainter*
   * under the pointer than it is at rest.
   *
   * Hoisted to a `const` because the rename editor below is the same row and has to look like it -
   * two copies of this would be two chances for the edit to change the row's colour.
   */
  const shell = cn("group relative rounded-md", active ? "bg-foreground/[0.16]" : "hover:bg-foreground/[0.08]");

  /*
    Renaming in place, inside the row's own shape rather than instead of it.

    The editor used to replace the whole `<li>` with a full-width input in different padding, so the
    list twitched at the moment of the edit and the row being renamed stopped looking like the row
    that had been clicked. Keeping the dot costs one element and buys the one thing an inline editor
    is for: the thing being renamed stays visibly the thing being renamed.

    The `...` trigger is dropped for the duration - its verbs are all "do something to this row", and
    this row is mid-edit - which also frees the gutter, so the input gets the `pr-2` a text field
    wants rather than sharing space with a control that cannot be used yet.
  */
  if (draft !== undefined) {
    return (
      <li className={shell}>
        <div className="flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-2">
          <StatusDot status={session.status} />
          <input
            autoFocus
            aria-label={t("session.chatList.sessionNameAria")}
            spellCheck={false}
            className={`min-w-0 flex-1 rounded border border-border bg-background px-1 text-sm leading-5 ${FOCUS_RING}`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") close(true);
              if (event.key === "Escape") close(false);
            }}
          />
        </div>
      </li>
    );
  }

  return (
    <li className={shell}>
      <button
        ref={openRef}
        type="button"
        /* The label carries what the row shows. A flat `open session ${title}` **replaces** the
           button's children, so the timestamp and the status dot inside it - the two facts that
           distinguish one row from the next - were invisible to a screen reader. */
        /* A done session says so **in the label**, not only in the pixels. Gray-plus-strikethrough
           is a styling-only cue, so a screen reader reading the row above would have no way to tell
           a filed conversation from a live one. Its own key rather than a fragment spliced into the
           other sentence: where "done" goes in a sentence is the language's business. */
        /* A badge is a numeral, and a numeral in a row that already carries a timestamp says
           nothing on its own to a screen reader. So the count goes *into the sentence* rather than
           being appended as a fragment - the same rule the "done" row follows, and for the same
           reason: where a count belongs in a sentence is the language's business.

           Ordered before `done` deliberately. A filed conversation somebody has just asked you a
           question in is a conversation you are being asked to reopen, so the question is the more
           urgent of the two facts. */
        aria-label={badge !== undefined
          ? t("session.chatList.openSessionMentionsAria", {
              title, count: mentions, status: session.status, when,
            })
          : session.done === true
            ? t("session.chatList.openDoneSessionAria", { title, status: session.status, when })
            : t("session.chatList.openSessionAria", { title, status: session.status, when })}
        className="flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-7 text-left"
        onClick={() => onOpenSession(session.sessionId)}
      >
        <StatusDot status={session.status} />
        {/* The only elastic cell on the row: everything on either side of it is `shrink-0`, so a
            long title is truncated rather than pushing the time off the end of a narrow sidebar.

            **No vendor mark leads it**, only the dot. Sessions are grouped under the machine that
            runs them and a machine is one vendor's, so a badge on the row restated its own heading -
            the same glyph on every row of the group, carrying nothing that told one row from the
            next. The vendor is still on the session's own header, read once rather than N times.

            **Only the title is dimmed and struck through.** The status dot and the timestamp keep
            their own colours deliberately (design §3.3): a session that ended in error is still an
            error after somebody files it, and its age is still its age. Striking the whole row would
            overwrite two facts to restate one.

            **Double-click renames**, which is the gesture a name in any file tree already answers to
            and the reason the menu is not the only way in. `select-none` because the alternative to
            renaming on a double-click is selecting the word under it, and getting both is worse than
            either.

            The *first* click still opens the session, deliberately: deferring the open until a
            second click could not arrive would put a 250ms delay on the row's primary action to
            serve its rarest one, so the gesture is "open it and rename it", which is what somebody
            double-clicking a title is doing anyway.

            The *second* click is swallowed, which is not the same thing. A double-click dispatches
            `click`, `click`, `dblclick`, and `stopPropagation` on the last of the three cannot
            retract the first two - so the row was sending a second `session.attach` for the session
            it had just opened, and the whole transcript came back over the wire as duplicates.
            `event.detail` is the browser's own click counter, so reading it costs nothing and asks
            exactly the right question: is this a *new* request to open the row, or the tail of the
            one already served. */}
        <span
          className={cn(
            /* Quieter than the machine heading above it (2026-08-29): `text-xs` regular against its
               `text-xs font-bold`. The titles are what you *scan*, and at 14px they were the largest
               text in the sidebar, which made a list of twenty chats read as twenty peers rather
               than as chats belonging to machines.
               The size carries that on its own -- `font-light` was tried and read as washed out at
               12px, so the weight stays at the body default and the contrast comes from the heading
               getting heavier instead. */
            "min-w-0 flex-1 select-none truncate text-xs font-normal",
            session.done === true && "text-muted-foreground line-through",
          )}
          onClick={(event) => {
            if (event.detail > 1) event.stopPropagation();
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
            setDraft(session.name);
          }}
        >
          {title}
        </span>
        {/* Before the timestamp, so the eye reaches "somebody needs you" before "when it last
            moved". `aria-hidden` because the row's own label already states the count in words;
            announcing it twice is the same fact twice.

            Not a status dot in a different colour: the dot means "how is the session", and a
            question waiting for you is a fact about *you*, not about the session. Overloading it
            would make a healthy session with a question look broken. */}
        {badge !== undefined ? (
          <span
            aria-hidden
            title={t("session.chatList.mentionBadgeTitle", { count: mentions })}
            className="shrink-0 rounded-full bg-primary px-1.5 text-[10px] font-medium leading-4 tabular-nums text-primary-foreground"
          >
            {badge}
          </span>
        ) : null}
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{when}</span>
      </button>
      <SessionRowMenu session={session} title={title} onRename={() => setDraft(session.name)} />
    </li>
  );
});
