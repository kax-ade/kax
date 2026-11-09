import { sessionPinKey } from "../store/sessionPins.js";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { Archive, ArchiveRestore, Bot, Folder, Globe, MessageSquarePlus, MonitorSmartphone, MoreHorizontal, Pencil, Pin, PinOff, Plus } from "lucide-react";
import { redactEndpoint, type SessionSummary } from "@cadre/protocol";
import { VENDOR_LABELS } from "./machine/sections.js";
import { SessionProviderIcon } from "./ProviderIcon.js";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { useChatListModel } from "./use-chat-list.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.js";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover.js";
import { setDoneReason, useIsSessionObserver } from "./session-done.js";
import { AddThisMachineCallout } from "./AddThisMachine.js";
import { openDraftPane } from "../workbench/openDraft.js";
import { useEnrolThisMachine } from "../daemon/useEnrolThisMachine.js";
import { lastActivityAt, relativeTime, sessionTitle } from "./session-list.js";
import { useMachineSessionView } from "./useMachineSessionView.js";
import { useSidebarTree } from "./use-sidebar-tree.js";
import { SessionGroup } from "./SessionGroup.js";
import { AddFolderHost } from "./project/AddFolderToProjectDialog.js";
import { useAddProjectTarget } from "./project/addProjectTarget.js";
import { PinnedPluginBand } from "./PinnedPluginBand.js";
import { openNewProject, openWorkspacePage } from "./workspacePages/route.js";
import { useClock } from "../hooks/useClock.js";
import { badgeLabel, pendingFor } from "./transcript/mentions.js";
import { EYEBROW } from "./ui/typography.js";
import { HEADING_ACTION, HEADING_ACTION_REVEAL } from "./ui/heading-action.js";
import { Tooltip } from "./ui/tooltip.js";
import { CARD_EXEMPT, onCardExemptControl, useCardClickPause, useSoleHoverCard } from "./hoverCard.js";
import { truncateForTooltip } from "../lib/tooltip.js";
import { useAutomatedFilter } from "./use-automated-filter.js";
import { SessionProvenance } from "./SessionProvenance.js";
import { isAutomatedSession, isListedRow, partitionAutomated } from "../store/automated.js";
import { filedMachineId } from "./machine-overview.js";
import { rowStatus } from "../store/sessionStatus.js";

const STATUS: Record<string, string> = {
  running: "bg-ok",
  ended: "bg-muted-foreground",
  error: "bg-destructive",
};


/**
 * **The conversation list: one machine's sessions, under the projects or folders they belong to.**
 *
 * The scope chain above it is workspace (the rail) then machine (`MachineSwitcher`), so everything
 * here belongs to one box and the headings are free to be projects. That is the 2026-09-12 exchange:
 * the machine used to be the heading and the project used to be the filter, which meant a
 * single-machine user -- the normal case -- got one heading over an undifferentiated list.
 *
 * Rows are deliberately one line and carry no path. Within a group every session shares a checkout,
 * so a path per row is a column of identical text; the path is said once, on the group's card, which
 * is also the only place it can say *all* of them for a project that spans several folders.
 *
 * The ONLINE / OFFLINE headings are gone with the roster that needed them -- liveness is now a word
 * per row inside the switcher's menu, which is where a reader chooses between machines.
 */
export function ChatList({
  onOpenSession,
  heading = true,
  headingHost,
}: {
  onOpenSession: (sessionId: string) => void;
  /** False to draw no PROJECTS heading at all. */
  heading?: boolean;
  /**
   * Where the PROJECTS heading is drawn, when that is not at the top of the list.
   *
   * The workbench passes the VS Code pane's own title strip. The pane draws a title there, and its
   * Add project used to be a codicon contributed as a view-title action -- styled by VS Code, so it
   * could not match the project headings' `+` beside it. Drawing *our* heading into the strip makes
   * them one control, and leaves VS Code's layout alone: hiding the strip instead was measured to
   * leave a dead 35px band, because the pane's content is positioned under it in inline pixels.
   *
   * `undefined` draws the heading in place (the scenario frames and the component tests); `null`
   * means a host is coming but not found yet, and draws nothing rather than a heading that would
   * jump into the strip a frame later.
   */
  headingHost?: Element | null;
}) {
  const t = useT();
  /*
    The offer to add *this* machine, and the click that fulfils it (#51). Held here rather than
    inside the tree hook because the switcher reads the roster too, and a second copy of this hook
    would give the two surfaces two `busy` latches and two error slots for one act.
  */
  const enrolment = useEnrolThisMachine({ label: t("session.chatList.thisMachine") });
  const addProject = useAddProjectControl();
  const now = useClock();
  const { machine, groups, pinnedSessions: pinnedRows, naming, heldCount, archivedCount } = useSidebarTree(now);
  // For the first-run advice below, which asks about *projects* rather than about this machine.
  const { entries, unlistedSessions } = useChatListModel();
  const view = useMachineSessionView(machine?.machineId ?? "");
  const drafts = useSessionState((s) => s.drafts);
  const setDraft = useSessionState((s) => s.setDraft);
  const transcripts = useSessionState((s) => s.transcripts);
  // Not derivable from `transcripts`: whether an event is a witness to activity depends on the state
  // the session was in when it arrived, which only the store saw. See `lastActivityAt`.
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeDraftMachineId = useSessionState((s) => s.activeDraftMachineId);
  /*
    The @-mention badges, and *this reader's* own id to filter them by. `mention.state` carries a map
    for everybody in the session rather than an addressed count, because the daemon broadcasts it;
    picking your own row out of it is the client's job and this is where it happens.
  */
  const mentions = useSessionState((s) => s.mentions);
  const viewerUserId = useSessionState((s) => s.userId);
  /**
   * Whether the emptiness below is a fact or an absence of facts.
   *
   * The projects and the sessions both arrive over the socket, so before it is open the entry count
   * is zero for a reason that has nothing to do with what exists - and the advice keyed on it told a
   * first-run user to add a project they may well already have.
   */
  const connection = useSessionState((s) => s.connection);
  /*
    Sessions scripts and agents started on this machine (#977): how many the list is leaving out, or
    - once shown - how many it is showing, so the foot can offer the other state. Counted here, per
    machine, because the list under it is one machine's; the model's own count spans every machine.
    Only sessions in folders the list shows (`unlistedSessions`): one in a folder it does not list is
    not a row either setting would draw, so counting it offers to reveal nothing.
  */
  const automated = useAutomatedFilter();
  const allSessions = useSessionState((s) => s.sessions);
  const roster = useSessionState((s) => s.machines);
  const showAutomated = useSessionState((s) => s.showAutomatedSessions);
  const setShowAutomated = useSessionState((s) => s.setShowAutomatedSessions);
  const automatedCount = useMemo(() => {
    if (machine === undefined) return 0;
    const rosterList = [...roster.values()];
    const mine = [...allSessions.values()].filter((s) =>
      // Filed as the list files it, so a `local`-stamped session of this machine counts here.
      filedMachineId(rosterList, s.machineId) === machine.machineId && s.done !== true && !unlistedSessions.has(s.sessionId));
    if (!showAutomated) return partitionAutomated(mine, automated).hidden;
    const byId = new Map(mine.map((s) => [s.sessionId, s]));
    return mine.filter((s) => isListedRow(s, byId) && isAutomatedSession(s)).length;
  }, [allSessions, roster, machine, automated, showAutomated, unlistedSessions]);

  /*
    The editor area shows one thing, so the sidebar highlights one row. When that thing is a draft
    the session marker is deliberately left alone -- clearing it would delete this machine's
    selection memory -- so the two are resolved here instead: a live draft marker wins, and the
    session rows go quiet behind it.
  */
  const draftIsListed =
    machine !== undefined
    && activeDraftMachineId === machine.machineId
    && drafts[machine.machineId] !== undefined;
  const highlight = draftIsListed ? undefined : activeSessionId;

  /**
   * One row, wherever it is drawn.
   *
   * A function rather than a component because everything it closes over -- the clock, the
   * transcripts and the active marker -- belongs to this render. Shared by the pinned band and the
   * groups so a session cannot look different in the two places it appears.
   */
  const row = (session: SessionSummary) => (
    <SessionRow
      key={session.sessionId}
      session={session}
      title={sessionTitle(session, transcripts)}
      when={relativeTime(lastActivityAt(session, transcripts, liveEventAt), now)}
      active={session.sessionId === highlight}
      mentions={pendingFor(mentions.get(session.sessionId), viewerUserId)}
      onOpenSession={onOpenSession}
    />
  );

  const shown = groups.reduce((total, group) => total + group.sessions.length, 0);
  /** Nothing project-like is listed: the empty-state sentence below tells the reader to press `+`. */
  const noProjects = entries.every((entry) => entry.kind === "none");
  const addPendingId = useId();

  /*
    PROJECTS and its `+`, drawn by us in every frame -- in place, or into the workbench pane's title
    strip (`headingHost`). The `+` is a project heading's `+` (`HEADING_ACTION`): the same glyph, box
    and hover, and revealed the same way, except while there are no projects, when the sentence
    under it names it and it has to be there to be found.
  */
  const projectsHeading = (
    <div className={cn("group flex min-w-0 items-center gap-1 px-3", headingHost ? "h-full w-full" : "pb-1 pt-2")}>
      <h2 className={`${EYEBROW} min-w-0 flex-1 truncate`}>
        {t("session.chatList.heading")}
      </h2>
      {addProject.offered ? (
        <Tooltip label={addProject.enabled ? t("session.chatList.addProject") : t("session.chatList.addProjectPending")}>
          <button
            type="button"
            aria-label={t("session.chatList.addProjectAria")}
            {...(addProject.enabled ? {} : { "aria-disabled": true, "aria-describedby": addPendingId })}
            className={cn(HEADING_ACTION, !noProjects && HEADING_ACTION_REVEAL, "aria-disabled:opacity-50")}
            onClick={(event) => {
              // Focused by hand: WebKit -- the macOS app's webview -- does not focus a button it
              // clicks, and the panel returns focus to whatever had it when it opened.
              event.currentTarget.focus();
              addProject.open();
            }}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            {/* Why it is inert, for the ear: the tooltip says it only to the eye, and only on hover. */}
            {addProject.enabled ? null : <span id={addPendingId} className="sr-only">{t("session.chatList.addProjectPending")}</span>}
          </button>
        </Tooltip>
      ) : null}
    </div>
  );

  return (
    /**
     * `min-w-0`, and it is what makes every `truncate` below work at all.
     *
     * In the scenario frame this section is a child of a fixed-width column, so its width was
     * decided for it. In the *real* sidebar it is portaled into VS Code's `.view-pane-content`,
     * which the pane sets to `display: flex` in a **row** direction -- so this becomes a flex item,
     * and a flex item's default `min-width: auto` refuses to shrink below its own min-content width.
     * That width is the longest chat title, since `truncate`'s `white-space: nowrap` makes a title
     * unbreakable. Measured in Chromium: a 287px pane held a 799px section.
     */
    <section aria-label={t("session.chatList.sectionAria")} className="flex min-h-0 min-w-0 flex-auto flex-col">
      {heading && headingHost !== null ? (
        headingHost === undefined ? projectsHeading : createPortal(projectsHeading, headingHost)
      ) : null}
      <div className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {enrolment.pending ? (
          <AddThisMachineCallout
            busy={enrolment.busy}
            error={enrolment.error}
            onAdd={async () => {
              const outcome = await enrolment.enrol();
              // The error is rendered below and `null` means no attempt was made.
              if (outcome === null || !("machineId" in outcome)) return;
              if (drafts[outcome.machineId] === undefined) setDraft(outcome.machineId, {});
              void openDraftPane(outcome.machineId);
            }}
          />
        ) : null}
        {/* The two curated bands, plugins over sessions. Each draws nothing at all when empty, so a
            fresh install sees exactly the list it saw before pinning existed. */}
        <PinnedPluginBand machineId={machine?.machineId} />
        {pinnedRows.length > 0 ? (
          <section aria-label={t("session.chatList.pinnedSessionsAria")} className="mb-1">
            <BandHeading label={t("session.chatList.pinnedSessionsHeading")} />
            <ul>{pinnedRows.map(row)}</ul>
          </section>
        ) : null}
        {/* The unsent chat, above the groups and never sorted among them: it is the newest thing on
            this machine by construction and it is not a conversation yet, so it does not compete for
            a position in an activity-ordered list. It belongs to the machine rather than to any one
            project, which is why it is not inside a group. */}
        {machine !== undefined && drafts[machine.machineId] !== undefined ? (
          <ul>
            <DraftRow machineId={machine.machineId} machineName={machine.name} active={draftIsListed} />
          </ul>
        ) : null}
        {/* Guidance, not a second control. "Add project" has exactly one home - the `+` in this
            section's own PROJECTS header - and a sidebar that says nothing at all leaves a first-run
            user with no way to guess it.

            Keyed on "no project-like entry is *listed*", which since #944 is not the same as
            "nothing is registered". An upgraded install keeps listing the folders it showed before
            (`localKeptFolders`), as `inferred` entries with a project heading each; keying on
            registration put "No projects yet" directly above that list of projects. `none` - the
            catch-all for sessions with no usable cwd - is not a project and does not count. */}
        {connection !== "connected" && entries.length === 0 ? (
          <p role="status" aria-label={t("session.chatList.unavailableAria")} className="px-2 py-3 text-xs text-muted-foreground">
            {connection === "connecting" || connection === "reconnecting"
              ? t("session.chatList.connecting")
              : t("session.chatList.disconnected")}
          </p>
        ) : entries.every((entry) => entry.kind === "none") ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            {t("session.chatList.noProjects")}
          </p>
        ) : null}
        {/* Owns the "Add folder…" dialog above the keyed groups: adding to an inferred project
            registers it, which re-keys its group, and a dialog held inside the group would close
            mid-add (#914). */}
        <AddFolderHost>
          {groups.map((group) => (
            <SessionGroup
              key={group.key}
              group={group}
              machine={machine}
              pageSize={view.pageSize}
              renderRow={row}
            />
          ))}
        </AddFolderHost>
        {/*
          Being read, not empty. Ahead of the horizon's message below and outranking it, because a
          row held back for naming is hidden by *this* and not by the window -- offering to widen the
          window would be an explanation that is simply untrue, attached to a button that would not
          help. Says nothing once anything is on screen.
        */}
        {shown === 0 && naming ? (
          <p role="status" className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground">
            <span aria-hidden className="animate-pulse motion-reduce:animate-none">{"✻"}</span>
            <span className="min-w-0 truncate">{t("session.chatList.naming")}</span>
          </p>
        ) : null}
        {/*
          The horizon hid everything it had. Only when the machine *has* sessions and the window is
          what is hiding them - a machine with nothing at all gets the sentence below instead, and
          saying both would be two explanations for one empty space. The button is the fix rather
          than a hint at where the fix lives, because pointing at a control four pixels away would be
          worse than doing it.
        */}
        {shown === 0 && !naming && heldCount > 0 && view.window !== "all" ? (
          <p className="flex flex-wrap items-center gap-x-1.5 px-2 py-1.5 text-xs text-muted-foreground">
            <span className="min-w-0">
              {t(view.window === "7d" ? "session.chatList.windowEmpty7d" : "session.chatList.windowEmpty1m")}
            </span>
            <button
              type="button"
              className={`shrink-0 rounded px-1 py-0.5 underline underline-offset-2 hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
              onClick={() => view.setWindow("all")}
            >
              {t("session.chatList.windowShowAll")}
            </button>
          </p>
        ) : null}
        {/* `archivedCount === 0` as well, or a machine whose only conversations are filed says "no
            sessions" immediately above "1 archived" -- two sentences contradicting each other about
            the same machine. The count below is the honest answer for that state and says where
            they went. Raised by an independent review. */}
        {/* And not with no entry at all, where the hint above has already said there is no project:
            "no sessions in this project" under "no projects yet" names a project that is not there.
            Since #944 that is how every fresh local workspace starts. */}
        {groups.length === 0 && entries.length > 0 && heldCount === 0 && archivedCount === 0 && automatedCount === 0 && !naming && connection === "connected" && machine !== undefined ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">{t("session.chatList.noSessions")}</p>
        ) : null}
        {/*
          Where the rows that left went.

          Archiving takes a conversation *out* of this list, which is the whole of what it is for --
          and that is exactly why the count has to be here. Without it the row simply vanishes, and
          the reader has no way to tell filing from losing. It sits at the foot rather than the head
          because it is a destination, not a section: nothing here needs reading before the chats.

          Drawn only when there is something in it. An always-present "0 archived" would be a row of
          chrome asserting the absence of a thing nobody had thought about.
        */}
        {archivedCount > 0 ? (
          <button
            type="button"
            className={cn(
              "mt-1 flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
              FOCUS_RING,
            )}
            onClick={() => openWorkspacePage("archived")}
          >
            <Archive className="h-3 w-3 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">
              {archivedCount === 1
                ? t("session.chatList.archivedCount_one", { count: 1 })
                : t("session.chatList.archivedCount_other", { count: archivedCount })}
            </span>
          </button>
        ) : null}
        {/*
          The agents' runs the list is leaving out (#977), in the archive count's own quiet style:
          without it they would simply not exist as far as the list could say. One click lists them -
          it is the Settings switch - and the same line then offers to put them away again.
        */}
        {automatedCount > 0 ? (
          <button
            type="button"
            data-testid="automated-sessions-toggle"
            className={cn(
              "flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
              archivedCount > 0 ? "" : "mt-1",
              FOCUS_RING,
            )}
            aria-pressed={showAutomated}
            onClick={() => setShowAutomated(!showAutomated)}
          >
            <Bot className="h-3 w-3 shrink-0" aria-hidden />
            <span className="min-w-0 truncate">
              {showAutomated
                ? automatedCount === 1
                  ? t("session.chatList.automatedShown_one", { count: 1 })
                  : t("session.chatList.automatedShown_other", { count: automatedCount })
                : automatedCount === 1
                  ? t("session.chatList.automatedHidden_one", { count: 1 })
                  : t("session.chatList.automatedHidden_other", { count: automatedCount })}
            </span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * **Add project**: the `+` in the PROJECTS header, and the panel it opens.
 *
 * The header's one action and the sidebar's one place to add a project (it used to be an item in the
 * machine switcher's menu, where nobody found it). What "add" means is `useAddProjectTarget`'s
 * verdict, the same one the start pages use: folders on a machine in the local workspace, a record
 * in a relay workspace. Not offered where there is nothing this user may add a project to; greyed
 * while a relay workspace's tree is still on its way.
 *
 * It opens the **new-project panel** in the editor area (`NewProjectPage`), not a dialog. The target
 * is snapshotted into the route when the `+` is pressed, so a relay tree landing while the panel is
 * open cannot re-point a half-typed create at another workspace or take the panel away when the
 * workspace went read-only.
 *
 * The button is always ours: in place in the scenario frames and tests, or portalled into the
 * workbench pane's title strip (see `ChatList`'s `headingHost`). It used to be a VS Code view-title
 * action in the workbench, which this hook published its handler to; that action is gone.
 */
function useAddProjectControl(): {
  offered: boolean;
  enabled: boolean;
  open: () => void;
} {
  const target = useAddProjectTarget();
  const offered = target.kind !== "none";
  const enabled = target.kind === "local" || target.kind === "org";
  // Read through a ref by `open`, so the handler's identity does not change per render.
  const targetRef = useRef(target);
  targetRef.current = target;
  const open = useCallback(() => {
    const current = targetRef.current;
    if (current.kind !== "local" && current.kind !== "org") return;
    openNewProject(current);
  }, []);

  return { offered, enabled, open };
}

/**
 * The word over a pinned band, with the pin that says the band is curated.
 *
 * The heading reads `Plugins` / `Sessions` rather than `Pinned plugins` / `Pinned sessions`: the
 * bands name what is in them, and the glyph carries the qualifier once instead of twice in words.
 * It is `aria-hidden` because the `<section>` around it is already labelled "pinned plugins" /
 * "pinned sessions", so a screen reader hears the qualifier in the name of the region.
 */
function BandHeading({ label }: { label: string }) {
  const t = useT();
  return (
    // `title` on the paragraph rather than on the glyph: lucide icons render an `<svg>` and take no
    // `title` prop, and the tooltip belongs to the whole heading anyway.
    <p
      aria-hidden
      title={t("session.chatList.pinnedBandTitle")}
      className={`${EYEBROW} flex items-center gap-1 px-2 pt-1`}
    >
      <Pin className="h-2.5 w-2.5" />
      {label}
    </p>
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
        active ? "bg-row-selected" : "hover:bg-row-hover",
      )}
    >
      <button
        type="button"
        aria-label={t("spawn.draft.rowAria", { machine: machineName, title })}
        aria-current={active ? "page" : undefined}
        className={`flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-2 text-left ${FOCUS_RING_ROW}`}
        onClick={() => void openDraftPane(machineId)}
      >
        {/* The one icon left in the list, and with the italics the only mark that says this row is
            not a conversation yet. Session rows carry no icon of their own any more - a vendor badge
            repeated down every row of a single-vendor machine said the same thing on all of them -
            so this glyph reads as *draft* rather than as *some other vendor*. It is not a vendor
            mark in any case: a draft with no provider chosen has no vendor to draw, and one that has
            would claim more certainty than a row for an unsent message should. */}
        <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-xs italic text-muted-foreground">{title}</span>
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
 * The row's `...` menu: rename, pin, archive, delete.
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
  const pinned = useSessionState((s) => !!s.pinnedSessions[sessionPinKey(session.machineId, session.sessionId)]);
  const setPinned = useSessionState((s) => s.setSessionPinned);
  const done = session.done === true;
  const archiveReason = setDoneReason(session.state, isObserver, done);

  return (
    <DropdownMenu>
      {/* The tooltip's wrapper takes the corner placement (see `Tooltip`'s `anchorClassName`): the
          trigger inside it is back in ordinary flow, so it is the *flow* hit target now. */}
      <Tooltip label={t("session.chatList.sessionMenuTitle")} anchorClassName="absolute right-1 top-1/2 -translate-y-1/2">
        <DropdownMenuTrigger
          {...CARD_EXEMPT}
          aria-label={t("session.chatList.sessionMenuAria", { title })}
          /* Its 20x20 box is a 24x24 target inside the `pr-7` the row already reserves, so nothing
             under it moves.

             `data-[popup-open]` keeps it lit while its own menu is up: the pointer has left the row to
             reach the items, so the `group-hover` that revealed it is gone, and a trigger that
             disappears under an open menu leaves the menu belonging to nothing. */
          className={`rounded p-1 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100 any-pointer-coarse:opacity-100 data-[popup-open]:bg-accent data-[popup-open]:text-foreground data-[popup-open]:opacity-100 ${HIT_TARGET_24} ${FOCUS_RING}`}
        >
          <MoreHorizontal className="h-3 w-3" aria-hidden />
        </DropdownMenuTrigger>
      </Tooltip>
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
          label={t(pinned ? "session.chatList.unpinSessionAria" : "session.chatList.pinSessionAria", { title })}
          reason={undefined}
          onSelect={() => setPinned(session.machineId, session.sessionId, !pinned)}
        >
          {pinned ? <PinOff className="h-3.5 w-3.5 shrink-0" aria-hidden /> : <Pin className="h-3.5 w-3.5 shrink-0" aria-hidden />}
          <span className="text-sm">{t(pinned ? "session.chatList.unpin" : "session.chatList.pin")}</span>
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
        {/*
          No Delete (#752). It used to be drawn dead, saying "Deleting a session isn't supported
          yet" - but no `session.delete` exists, and in an alpha a control that can only refuse reads
          as a bug. It comes back with the verb; Archive is the way to put a conversation away.
        */}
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
 * The prop that can quietly break this is `onOpenSession`. It is a `useCallback` at both production
 * call sites (`workbench/views.tsx`, and `ArchivedPage`, which draws archived conversations with this
 * same row); an inline arrow there would fail every row's compare and switch the memo off without
 * any test noticing.
 */
export const SessionRow = memo(function SessionRow({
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
  const pinned = useSessionState((s) => !!s.pinnedSessions[sessionPinKey(session.machineId, session.sessionId)]);
  const pinDescriptionId = useId();
  const providerDescriptionId = useId();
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
  const shell = cn("group relative rounded-md", active ? "bg-row-selected" : "hover:bg-row-hover");

  /*
    The two row actions, and the one refusal either of them can carry.

    `setDoneReason` is the *prediction of the daemon's answer* the `⋯` menu already states, read here
    too so the row and the menu cannot disagree about whether Archive will act -- a second prediction
    is a second chance to predict differently.
  */
  const setSessionPinned = useSessionState((s) => s.setSessionPinned);
  const isObserver = useIsSessionObserver(session.sessionId);
  const done = session.done === true;
  const archiveReason = setDoneReason(session.state, isObserver, done);

  /*
    Whether the card is up, and **ours to own** rather than Radix's.

    A `PopoverTrigger` would claim the row's click, and the row's click has to keep opening the
    session. So the open state is driven from the pointer entering the row and from focus reaching
    it -- which is also what makes the card reachable without a pointer at all.

    It opens the moment the pointer arrives. What stops a run down a list of twenty rows leaving a
    trail of cards is that only one card is ever up (`useSoleHoverCard`): each row's card takes the
    place of the last. A press on the row puts its card aside for `CARD_CLICK_PAUSE_MS`, so it is not
    sitting over the chat the click just opened, and brings it back if the pointer is still there.
  */
  const cardId = useId();
  const [cardOpen, setCardOpen] = useState(false);
  const cardTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rowRef = useRef<HTMLLIElement>(null);
  const rowPointer = useRef<{ clientX: number; clientY: number } | undefined>(undefined);
  const cardRef = useRef<HTMLDivElement>(null);
  const cardHadFocus = useRef(false);
  const restoringCardFocus = useRef(false);
  const cardPause = useCardClickPause(() => setCardOpen(true));
  const openCard = () => {
    // Back on a row whose card is up: what is pending, if anything, is a close -- cancel it.
    clearTimeout(cardTimer.current);
    cardTimer.current = undefined;
    if (cardOpen || restoringCardFocus.current || cardPause.paused()) return;
    setCardOpen(true);
  };
  const closeCard = () => {
    clearTimeout(cardTimer.current);
    cardTimer.current = undefined;
    setCardOpen(false);
  };
  const soleCard = useSoleHoverCard(cardOpen, closeCard, cardRef, () => openCard());
  const focusLeftCardArea = (next: EventTarget | null): boolean =>
    !(next instanceof Node)
    || (rowRef.current?.contains(next) !== true && cardRef.current?.contains(next) !== true);
  const keepCard = () => {
    clearTimeout(cardTimer.current);
    cardTimer.current = undefined;
  };
  const closeUnfocusedCard = () => {
    if (focusLeftCardArea(document.activeElement)) closeCard();
  };
  const closeCardSoon = () => {
    keepCard();
    if (!focusLeftCardArea(document.activeElement)) return;
    cardTimer.current = setTimeout(() => {
      if (focusLeftCardArea(document.activeElement)) setCardOpen(false);
    }, CARD_CLOSE_GRACE_MS);
  };
  // Crossing to the portalled card can pass over a row action before crossing the 8px gap.
  const onRowPointerOver = (event: React.PointerEvent) => {
    rowPointer.current = { clientX: event.clientX, clientY: event.clientY };
    if (onCardExemptControl(event.target)) {
      cardPause.pointer(false);
      soleCard.offTitle();
      if (cardOpen) closeCardSoon();
      else closeCard();
    } else {
      cardPause.pointer(true);
      if (soleCard.mayOpen(event)) openCard();
    }
  };
  useEffect(() => () => clearTimeout(cardTimer.current), []);
  useEffect(() => {
    if (!cardOpen) return;
    const onPointerMove = (event: PointerEvent) => {
      if (cardTimer.current === undefined || !focusLeftCardArea(event.target)) return;
      if (!soleCard.aimingAtCard(event) && focusLeftCardArea(document.activeElement)) closeCard();
    };
    document.addEventListener("pointermove", onPointerMove);
    return () => document.removeEventListener("pointermove", onPointerMove);
  });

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
          <StatusDot status={rowStatus(session)} />
          {pinned && <Pin className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />}
          <input
            autoFocus
            aria-label={t("session.chatList.sessionNameAria")}
            spellCheck={false}
            className={`min-w-0 flex-1 rounded-sm bg-accent px-1 text-sm leading-5 ${FOCUS_RING}`}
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
    /*
      `onOpenChange` is what makes Escape work. A controlled `Popover` given no handler *requests*
      closure and is refused by its own state, so the card sat there until the pointer moved -- and
      supplementary content that cannot be dismissed is a trap for a reader who cannot move it out
      of the way. Raised by an independent review.
    */
    <Popover open={cardOpen} onOpenChange={(open) => { if (!open) closeCard(); }}>
      <PopoverAnchor asChild>
    <li
      ref={rowRef}
      className={shell}
      onPointerOver={onRowPointerOver}
      onPointerMove={(event) => { rowPointer.current = { clientX: event.clientX, clientY: event.clientY }; }}
      onPointerLeave={(event) => {
        cardPause.pointer(false);
        const from = rowPointer.current;
        soleCard.pointerLeft(from ?? event);
        if (!focusLeftCardArea(event.relatedTarget)) {
          keepCard();
          return;
        }
        const card = cardRef.current?.getBoundingClientRect();
        // A diagonal path can leave through the row's bottom before crossing to the card.
        const towardCard = from && card && card.width > 0
          && (card.left >= from.clientX ? event.clientX > from.clientX : event.clientX < from.clientX)
          && soleCard.aimingAtCard(event);
        soleCard.pointerLeft(event);
        if (towardCard) closeCardSoon();
        else closeUnfocusedCard();
      }}
      onFocusCapture={(event) => {
        // Only the arrival that came from outside the row: a move between its own controls is not a
        // new visit, and reopening on one is what made the card flash.
        if (focusLeftCardArea(event.relatedTarget)) openCard();
      }}
      onBlurCapture={(event) => {
        if (focusLeftCardArea(event.relatedTarget)) closeCard();
      }}
    >
      <button
        ref={openRef}
        /*
          The card is **described by** this row while it is up.

          It opens on focus, and `onOpenAutoFocus` is prevented so the keyboard stays on the row --
          which left the card as portalled content associated with nothing, announced by nothing. A
          description is what it is: it qualifies the row rather than naming it, so it is announced
          after the row's own sentence and does not replace it. Space-joined with the pin note, since
          both can be true at once. Raised by an independent review.
        */
        aria-describedby={[providerDescriptionId, pinned ? pinDescriptionId : undefined, cardOpen ? cardId : undefined]
          .filter(Boolean).join(" ") || undefined}
        /*
          Which conversation the editor is showing, **said** rather than only painted.
          `bg-row-selected` was the whole of the claim, so a reader who cannot see the wash had
          no way to tell the open row from its neighbours -- in a list whose entire job is to say
          where you are. `aria-current="page"` is the same word `SessionViewSwitch` uses for the
          view you are on, and it is not `disabled`: the open row must stay clickable, because
          clicking it is how you get back to it from a plugin tab.
        */
        aria-current={active ? "page" : undefined}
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
              title, count: mentions, status: rowStatus(session), when,
            })
          : session.done === true
            ? t("session.chatList.openDoneSessionAria", { title, status: rowStatus(session), when })
            : t("session.chatList.openSessionAria", { title, status: rowStatus(session), when })}
        className={`flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-7 text-left ${FOCUS_RING_ROW}`}
        onPointerDown={(event) => {
          // On the press, not the click: the press focuses the row, and focus arriving opens the card.
          if (event.button !== 0) return;
          cardPause.pause();
          closeCard();
        }}
        onClick={() => onOpenSession(session.sessionId)}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" && cardOpen) {
            event.preventDefault();
            cardRef.current?.focus();
          }
        }}
      >
        <span data-session-provider title={VENDOR_LABELS[session.vendor]} className="grid size-3.5 shrink-0 place-items-center text-muted-foreground">
          <span data-session-status-dot className="col-start-1 row-start-1 flex group-hover:invisible"><StatusDot status={rowStatus(session)} /></span>
          <span className="invisible col-start-1 row-start-1 flex group-hover:visible"><SessionProviderIcon sessionId={session.sessionId} vendor={session.vendor} /></span>
        </span>
        {pinned && <Pin className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden />}
        {/* The only elastic cell on the row: everything on either side of it is `shrink-0`, so a
            long title is truncated rather than pushing the time off the end of a narrow sidebar.

            **An archived row is drawn like any other.** It used to be dimmed and struck through
            (design §3.3), which made sense while `done` sank a row to the bottom of this list. It now
            takes the row out of the list altogether, so the one place an archived row is drawn is
            the Archived page -- where *every* row is archived, and a strikethrough on all of them says
            nothing except that the page is hard to read. The label still says "done" in words, for
            the reader who cannot see which page they are on.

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
          /* Quieter than the machine heading above it (2026-08-29): `text-xs` regular against its
             `text-xs font-bold`. The titles are what you *scan*, and at 14px they were the largest
             text in the sidebar, which made a list of twenty chats read as twenty peers rather
             than as chats belonging to machines.
             The size carries that on its own -- `font-light` was tried and read as washed out at
             12px, so the weight stays at the body default and the contrast comes from the heading
             getting heavier instead. */
          className="min-w-0 flex-1 select-none truncate text-xs font-normal"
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
            className="shrink-0 rounded-full bg-primary px-1.5 text-2xs font-medium leading-4 tabular-nums text-primary-foreground"
          >
            {badge}
          </span>
        ) : null}
        {/*
          The clock **yields to the actions**, rather than the row reserving room for both.

          Three hover controls need ~72px, and a sidebar is 287px wide: reserving that permanently
          would take it from the title, which is the one cell on the row that is actually read. The
          time is the least urgent thing here the moment a pointer is on the row -- you are about to
          *do* something to it -- so it fades and the actions take its place.

          `group-focus-within` as well as `group-hover`, or the same collision returns for a reader
          using a keyboard: the actions appear on focus, and without this they would be drawn on top
          of a timestamp that never moved.
        */}
        {/* `min-w-12 text-right`: a short time ("2m ago") left less room than the Pin and Archive it
            gives way to, so they overlapped the end of the title. The gutter is now at least theirs. */}
        <span id={providerDescriptionId} className="sr-only">{VENDOR_LABELS[session.vendor]}</span>
        <span data-session-time className="min-w-12 shrink-0 text-right text-2xs tabular-nums text-muted-foreground opacity-100 transition-opacity group-hover:opacity-0 group-focus-within:opacity-0">{when}</span>
      </button>
      {pinned && <span id={pinDescriptionId} className="sr-only">{t("session.chatList.pinned")}</span>}
      {/*
        Pin and Archive are **on the row**, not only in the menu.

        Both are one-click, reversible and used often enough that a menu in front of them is most of
        the cost of doing them; the reference this came from puts exactly these two on the row. They
        stay in the `⋯` menu as well, which is not duplication for its own sake -- the menu is where
        a keyboard reader finds every verb in one place, and where the words are, since a glyph alone
        does not say "archive" to somebody who has not met it.
      */}
      <RowAction
        offset="right-14"
        label={t(pinned ? "session.chatList.unpinSessionAria" : "session.chatList.pinSessionAria", { title })}
        onClick={() => setSessionPinned(session.machineId, session.sessionId, !pinned)}
      >
        {pinned ? <PinOff className="h-3 w-3" aria-hidden /> : <Pin className="h-3 w-3" aria-hidden />}
      </RowAction>
      <RowAction
        offset="right-[1.875rem]"
        label={t(done ? "session.chatList.unarchiveSessionAria" : "session.chatList.archiveSessionAria", { title })}
        reason={archiveReason}
        onClick={() => controller.setSessionDone(session.sessionId, !done)}
      >
        {done ? <ArchiveRestore className="h-3 w-3" aria-hidden /> : <Archive className="h-3 w-3" aria-hidden />}
      </RowAction>
      <SessionRowMenu session={session} title={title} onRename={() => setDraft(session.name)} />
    </li>
      </PopoverAnchor>
      {/* Open beside the sidebar so the selectable details do not cover the rows being scanned. */}
      <PopoverContent
        ref={cardRef}
        id={cardId}
        side="right"
        align="start"
        sideOffset={8}
        aria-label={t("session.chatList.sessionCardAria", { title })}
        tabIndex={-1}
        className="w-64 select-text p-0"
        onOpenAutoFocus={(event) => {
          cardHadFocus.current = false;
          event.preventDefault();
        }}
        onFocusCapture={() => {
          cardHadFocus.current = true;
          keepCard();
        }}
        onFocusOutside={(event) => {
          if (event.target instanceof Node && rowRef.current?.contains(event.target)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const nowhere = document.activeElement === document.body || cardRef.current?.contains(document.activeElement);
          const hadFocus = cardHadFocus.current;
          cardHadFocus.current = false;
          if (hadFocus && nowhere) {
            restoringCardFocus.current = true;
            openRef.current?.focus();
            queueMicrotask(() => { restoringCardFocus.current = false; });
          }
        }}
        onPointerEnter={() => {
          soleCard.pointerInCard();
          keepCard();
        }}
        onPointerLeave={(event) => {
          if (focusLeftCardArea(event.relatedTarget)) closeUnfocusedCard();
        }}
        onBlurCapture={(event) => {
          if (focusLeftCardArea(event.relatedTarget)) closeCard();
        }}
      >
        <SessionCard session={session} title={title} when={when} />
      </PopoverContent>
    </Popover>
  );
});

const CARD_CLOSE_GRACE_MS = 200;

/**
 * One hover-revealed control on a session row.
 *
 * Absolutely positioned like the `⋯` trigger it sits beside, and for the same reason: the row's
 * button fills the whole width so that clicking anywhere on it opens the session, and a control in
 * that flow would be a hole in the target.
 *
 * **`aria-disabled`, never `disabled`.** A refused Archive has a reason, and a `disabled` button
 * leaves the focus order -- which puts that reason out of reach of exactly the reader who cannot see
 * the greyed ink. The click is guarded below, since `aria-disabled` stops nothing on its own. This
 * is the same rule `RowMenuItem` applies to the menu's copy of the same verb.
 */
function RowAction({
  offset,
  label,
  reason,
  onClick,
  children,
}: {
  /** A Tailwind `right-*` class. The three controls are 24px apart, right to left. */
  offset: string;
  label: string;
  /** Why this will not act, if it will not. Announced as a description, not folded into the label. */
  reason?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  const reasonId = useId();
  const blocked = reason !== undefined;
  return (
    /*
      The tooltip's wrapper carries the placement over the row (see `Tooltip`'s `anchorClassName`),
      and with it the **`pointer-events-none` while hidden** the button explains below: the wrapper
      is the same box as the button, so leaving it hit-testable would hand the invisible button's
      tap to an invisible span instead -- the touch hazard again, one element out.
    */
    <Tooltip
      label={truncateForTooltip(reason ?? label)}
      anchorClassName={cn(
        "absolute top-1/2 -translate-y-1/2 pointer-events-none group-focus-within:pointer-events-auto group-hover:pointer-events-auto",
        offset,
      )}
    >
    <button
      type="button"
      {...CARD_EXEMPT}
      aria-label={label}
      {...(blocked ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
      className={cn(
        /*
          `group-focus-within`, not `focus`, and the difference is a gap on screen.

          The row's timestamp fades whenever anything inside the row has focus, so that the actions
          can take its place. Revealing each action only on *its own* focus meant tabbing to the row
          hid the clock and put nothing where it had been -- the row simply lost its right-hand cell.
          Both halves key on the same condition now, so they swap rather than one of them vanishing.
        */
        /*
          **`pointer-events-none` while hidden**, because `opacity-0` hides paint and nothing else.

          A mouse cannot reach these without hovering the row first, so the hazard is a *touch*
          device, where there is no hover at all: a tap on the right of a row landed on an invisible
          Pin or Archive instead of opening the conversation -- and Archive made the row it was
          aimed at vanish. Raised by an independent review.
        */
        "rounded p-1 text-muted-foreground opacity-0 pointer-events-none",
        FOCUS_RING,
        "group-focus-within:pointer-events-auto group-focus-within:opacity-100",
        "group-hover:pointer-events-auto group-hover:opacity-100",
        blocked ? "cursor-default" : "hover:bg-accent hover:text-foreground",
        HIT_TARGET_24,
      )}
      /*
        No `stopPropagation`, and that is worth saying because it looks missing.

        These controls are **siblings** of the row's own button, not children of it -- the row button
        is `absolute`-free and fills the width, and each action is positioned over it. A click on one
        therefore never reaches the other, so a guard here would be an assertion about a path that
        does not exist. Nesting them inside the row button *would* need one, which is exactly what
        the structural case in `sidebar-panes.test.tsx` is there to catch if anybody ever does.
      */
      onClick={() => {
        if (blocked) return;
        onClick();
      }}
    >
      {children}
      {blocked ? <span id={reasonId} className="sr-only">{reason}</span> : null}
    </button>
    </Tooltip>
  );
}

/**
 * The card on a session row: what it is about, where it runs, and when it last moved.
 *
 * The same argument as the project card, one level down. A session row is one line and carries no
 * path, because within a group every row shares a checkout and a path per row is a column of
 * identical text -- so the folder is said here, once, on demand. The machine is here for the case
 * the group heading cannot cover: a reader who has switched machines and is looking at a title they
 * remember from the other one.
 *
 * # Why this is a hover-driven Popover rather than a HoverCard
 *
 * Radix ships a `HoverCard` for exactly this and the repo does not depend on it. Adding a primitive
 * for one surface is a poor trade against `Popover` plus an anchor, which is already here -- and the
 * open state has to be ours anyway, because the trigger is a row whose click must keep opening the
 * session. A `PopoverTrigger` would have claimed that click.
 */
function SessionCard({
  session,
  title,
  when,
}: {
  session: SessionSummary;
  title: string;
  when: string;
}) {
  const machineName = useSessionState((s) => s.machines.get(session.machineId)?.name);
  const t = useT();
  const endpoint = session.endpoint === undefined ? undefined : redactEndpoint(session.endpoint);
  return (
    <div className="flex min-w-0 flex-col gap-1.5 p-3 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        {/* More than the row, not all of it: the row truncates to one line, the card shows three.
            It used to be whole, and a session named with a pasted prompt grew this card taller than
            the window (#976). The full title is the session header's title field, one click away. */}
        <span data-session-card-title="" className="line-clamp-3 min-w-0 flex-1 text-sm font-medium [overflow-wrap:anywhere]">{title}</span>
        <span className="shrink-0 self-start tabular-nums text-muted-foreground">{when}</span>
      </div>
      <p aria-label={t("session.chatList.sessionCardProvider")} className="flex min-w-0 items-start gap-2 text-muted-foreground">
        <SessionProviderIcon sessionId={session.sessionId} vendor={session.vendor} />
        <span className="shrink-0">{VENDOR_LABELS[session.vendor]}</span>
        {session.model === undefined ? null : <>
          <span aria-hidden>·</span>
          <span className="min-w-0 break-all font-mono text-xs">{session.model}</span>
        </>}
      </p>
      {endpoint === undefined ? null : (
        <p className="flex min-w-0 items-start gap-2 text-muted-foreground">
          <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <span className="min-w-0 break-all font-mono text-xs">{endpoint}</span>
        </p>
      )}
      <p className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <MonitorSmartphone className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {/* The id when the roster has no name for it, which is what every other surface falls back
            to: a reader with no access to a machine can still say *which* machine. */}
        <span className="min-w-0 truncate">{machineName ?? session.machineId}</span>
      </p>
      <p className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <Folder className="h-3.5 w-3.5 shrink-0" aria-hidden />
        {/* The full path distinguishes separate checkouts and can be selected and copied. */}
        <span className="min-w-0 break-all font-mono text-xs">{session.cwd}</span>
      </p>
      {/* What started it, when, and when it last moved (#977). */}
      <SessionProvenance session={session} />
    </div>
  );
}
