import { useEffect, useState } from "react";
import { MessageSquarePlus, Pencil } from "lucide-react";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { useChatListModel } from "./use-chat-list.js";
import { MachineSection } from "./MachineSection.js";
import { MachineSpawnButton } from "./ProjectActions.js";
import { AddThisMachineButton } from "./AddThisMachine.js";
import { openDraftPane } from "../workbench/openDraft.js";
import { useEnrolThisMachine } from "../daemon/useEnrolThisMachine.js";
import { lastActivityAt, relativeTime, sessionTitle } from "./session-list.js";

const STATUS: Record<string, string> = {
  running: "bg-ok",
  ended: "bg-muted-foreground",
  error: "bg-destructive",
};

/**
 * The left step that makes a row read as *belonging to* the machine heading above it.
 *
 * `pl-9` (36px) - the same token `MachineSection` already gives the permission sub-line, so every
 * child of a heading takes one indent rather than each picking its own. The heading's own `px-2`
 * leaves the machine's name 40px in, past the fold chevron and the liveness dot; neither of those is
 * indentation, so a row stepped to 36px lands under the name with 4px to spare.
 *
 * One constant for the draft row and the session rows together, because a draft is *replaced in
 * place* by the session it spawns: two paddings maintained separately would show that swap as a
 * sideways jump.
 */
const ROW_INDENT = "pl-9";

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
     * pane held a 799px section, so the title ran under the editor and the time, the status dot and
     * the rename pencil were pushed clean off the pane. Nothing inside could fix it - `truncate` can
     * only ellipsize against a width, and there was no width to ellipsize against.
     *
     * `min-w-0` restores the width: the section shrinks to the pane's 287px, the rows are handed a
     * bound, and the elastic title cell gives way while everything `shrink-0` to its right stays put.
     * A no-op in the block and column-flex parents this component has elsewhere.
     */
    <section aria-label={t("session.chatList.sectionAria")} className="flex min-h-0 min-w-0 flex-auto flex-col">
      {heading ? (
        <h2 className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-muted-foreground">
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
        {hosts.map((host) => (
          <MachineSection
            key={host.machineId}
            host={host}
            addSlot={
              host.pending ? (
                /* Not a `+` that spawns: there is no machine to spawn on yet. One click enrols this
                   box and then opens a draft against the id the relay just gave it. */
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
              ) : (
                /* The `+` lives here, not beside the project name: a project is a name, so it has no
                   machine to aim a spawn at, and this row is the first place on screen that does. */
                <MachineSpawnButton host={host} entry={active} />
              )
            }
          >
            {/*
              The draft, above the sessions and never sorted among them.

              It is the newest thing under this machine by construction and it is not a conversation
              yet, so it does not compete for a position in an activity-ordered list. When the spawn
              lands the controller retires the draft and the roster already holds the real session, so
              this row is *replaced in place* by that session's own - which is why the two are
              deliberately drawn at the same height and off the same `ROW_INDENT`. Only the draft's
              own marker sets its text in any further; a session row has no icon to set.
            */}
            {drafts[host.machineId] !== undefined ? (
              <DraftRow
                machineId={host.machineId}
                machineName={host.name}
                active={activeDraftMachineId === host.machineId}
              />
            ) : null}
            {host.sessions.map((session) => (
              <SessionRow
                key={session.sessionId}
                session={session}
                title={sessionTitle(session, transcripts)}
                when={relativeTime(lastActivityAt(session, transcripts, liveEventAt), now)}
                active={!draftIsListed && session.sessionId === activeSessionId}
                onOpenSession={onOpenSession}
              />
            ))}
          </MachineSection>
        ))}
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
        className={`flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 ${ROW_INDENT} pr-2 text-left`}
        onClick={() => void openDraftPane(machineId)}
      >
        {/* The one icon left in the list, and with the italics the only mark that says this row is
            not a conversation yet. Session rows carry no icon of their own any more - a vendor badge
            repeated down every row of a single-vendor machine said the same thing on all of them -
            so this glyph now reads as *draft* rather than as *some other vendor*. It sits in the
            indent's own column, where a session row starts its title. */}
        <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm italic text-muted-foreground">{title}</span>
      </button>
    </li>
  );
}

function SessionRow({
  session,
  title,
  when,
  active,
  onOpenSession,
}: {
  session: SessionSummary;
  title: string;
  when: string;
  active: boolean;
  onOpenSession: (sessionId: string) => void;
}) {
  const t = useT();
  const controller = useController();
  const [draft, setDraft] = useState<string | undefined>();

  function commit() {
    const next = draft?.trim();
    if (next && next !== session.name) controller.renameSession(session.sessionId, next);
    setDraft(undefined);
  }

  if (draft !== undefined) {
    return (
      <li className="px-1 py-1">
        <input
          autoFocus
          aria-label={t("session.chatList.sessionNameAria")}
          className={`w-full rounded bg-background px-2 py-1 text-sm ${FOCUS_RING}`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            if (event.key === "Escape") setDraft(undefined);
          }}
        />
      </li>
    );
  }

  return (
    <li
      /**
       * A wash of `--foreground`, not of `--accent`, and measured rather than picked.
       *
       * This row used to be `hover:bg-accent/60` with `bg-accent` for the active one, and **both
       * were invisible**, for two independent reasons that hid each other. The alpha modifier
       * compiled to no rule at all (`tailwind.config.js`), and even repaired it would have changed
       * nothing here: `theme/resolve.ts` gives `--accent` the same `p.surface` value it gives
       * `--card`, and this list *sits on* `--card` - so 60% of the accent over the sidebar is the
       * sidebar. Measured in Chromium: `color(srgb 0.968627 0.968627 0.972549 / 0.6)` over
       * `rgb(247, 247, 248)`, i.e. exactly the same pixels. The active row had the same problem
       * without even the modifier to blame.
       *
       * `--foreground` is the colour a palette guarantees is legible against its own surface, so a
       * wash of it moves in a visible direction by construction. 0.08 and 0.16 are the numbers
       * `workbench/theme.ts` calibrated for `list.hoverBackground` and
       * `list.activeSelectionBackground` - the VS Code trees in the same window - so a chat row and
       * an Explorer row now highlight by the same amount instead of two unrelated amounts.
       *
       * Hover is applied **only when the row is not active**: both classes set `background-color`,
       * the `hover:` variant wins on specificity order, and an active row would otherwise get
       * *fainter* under the pointer than it is at rest.
       */
      /* A flex row of four siblings - the open button, the rename pencil, the age, the status dot -
         rather than one full-width button with the pencil laid absolutely over its right corner.

         The pencil has to sit *left of* the age, and the age's width is whatever its text is: "just
         now" and "Jun 15" differ by a dozen pixels, and a translation of either by more. An absolute
         pencil would need that width as its own `right-*` offset, so it could only reserve a fixed
         column that the short strings pay for out of the title, or drift across the long ones. Flow
         order states the arrangement instead - and with the last absolutely positioned child gone, so
         is the `relative` that was here to contain it.

         The dot rides at the far end, past the age. It is the one mark on the row whose *position*
         has to be predictable rather than merely readable - the eye runs down a column of dots
         looking for the red one - and a column only exists if every dot is measured from the same
         edge. Inside the button it was measured from the title's, which is elastic.

         `gap-1.5` (6px) rather than the `gap-2` the button used internally: three gaps now sit where
         two did, and 6px keeps the row's furniture the same total width as before while leaving the
         pencil's 24px hit square - 2px wider than its box on each side - inside a gap that answers
         to nothing.

         What this costs: the pencil, the age and the dot are no longer part of the open-session
         target, which the old `w-full` button's padding made them. The rest of the row still is, and
         `e2e/hit-targets.spec.ts` pins where that boundary now falls. */
      className={cn(
        "group flex items-center gap-1.5 rounded-md pr-2",
        active ? "bg-foreground/[0.16]" : "hover:bg-foreground/[0.08]",
      )}
    >
      <button
        type="button"
        /* The label carries what the row shows, not just the title. A flat `open session ${title}`
           **replaces** the button's children, so back when the timestamp and the status dot were
           among them - the two facts that distinguish one row from the next - both were invisible to
           a screen reader. They are siblings of the button now and the label is still the only place
           either is announced, since a sibling that repeated one would announce it twice. */
        /* A done session says so **in the label**, not only in the pixels. Gray-plus-strikethrough
           is a styling-only cue, so a screen reader reading the row above would have no way to tell
           a filed conversation from a live one. Its own key rather than a fragment spliced into the
           other sentence: where "done" goes in a sentence is the language's business. */
        aria-label={session.done === true
          ? t("session.chatList.openDoneSessionAria", { title, status: session.status, when })
          : t("session.chatList.openSessionAria", { title, status: session.status, when })}
        className={`flex min-w-0 flex-1 items-center rounded-md py-1.5 ${ROW_INDENT} text-left`}
        onClick={() => onOpenSession(session.sessionId)}
      >
        {/* This button's only child, and the row's only elastic cell: the pencil, the age and the
            dot are `shrink-0` siblings outside it, so a long title is truncated rather than pushing
            any of them off the end of a narrow sidebar.

            **Only the title is dimmed and struck through.** The status dot and the timestamp keep
            their own colours deliberately (design §3.3): a session that ended in error is still an
            error after somebody files it, and its age is still its age. Striking the whole row would
            overwrite two facts to restate one - which is now also why they are outside the element
            that carries the strikethrough rather than exceptions to it. */}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            session.done === true && "text-muted-foreground line-through",
          )}
        >
          {title}
        </span>
      </button>
      <button
        type="button"
        aria-label={t("session.chatList.renameSessionAria", { title })}
        title={t("session.chatList.renameTitle")}
        /* In the row's flow now, so the plain variant: `HIT_TARGET_24` brings the `relative` its
           24x24 pseudo-element needs as a containing block, which the old absolute placement was
           already supplying itself. The square overhangs this 20x20 button by 2px on each side -
           2px into the 6px `gap-1.5` on either hand, where nothing else answers a click, and inside
           the row vertically, which the button's `py-1.5` keeps taller than 24px.

           `opacity-0` rather than `hidden`, as before, and it matters more here than it did over a
           reserved gutter: a control that only *took* space on hover would shove the timestamp
           sideways under the pointer. */
        className={`shrink-0 rounded p-1 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100 ${HIT_TARGET_24}`}
        onClick={() => setDraft(session.name)}
      >
        <Pencil className="h-3 w-3" aria-hidden />
      </button>
      {/* Right of the pencil, so every age in the list lines up against the same edge - which is
          what a person scans a column of rows *by*, and what the pencil's empty corner used to hold
          instead.

          `aria-hidden` because the button's own label already reads the age out. Inside the button
          that duplication was impossible - an `aria-label` replaces its children - but out here the
          text would be announced a second time, after the row it belongs to. */}
      <span aria-hidden className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{when}</span>
      {/* And the dot last of all. Decorative: the row's own label states the status in words, so a
          second announcement of it would be the same fact twice, and colour alone is fine for a
          *duplicate* cue. The `title` is the exception - a pointer can ask what the colour means, and
          out here it can do so without the surrounding button swallowing the hover. */}
      <span
        aria-hidden
        title={t("session.chatList.statusTitle", { status: session.status })}
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS[session.status] ?? "bg-muted-foreground")}
      />
    </li>
  );
}
