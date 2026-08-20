import { useEffect, useState } from "react";
import { Pencil } from "lucide-react";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { VendorIcon } from "./VendorIcon.js";
import { useChatListModel } from "./use-chat-list.js";
import { MachineSpawnButton } from "./ProjectActions.js";
import { AddThisMachineButton } from "./AddThisMachine.js";
import { SpawnFlow } from "./SpawnFlow.js";
import { useEnrolThisMachine } from "../daemon/useEnrolThisMachine.js";
import { lastActivityAt, relativeTime, sessionTitle } from "./session-list.js";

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
    `useChatListModel` because the switcher reads that model too and would otherwise get a second copy
    of this hook's state - so a restart deferred by one would be invisible to the other's banner.
  */
  const enrolment = useEnrolThisMachine({ label: t("session.chatList.thisMachine") });
  const { active, entries, hosts } = useChatListModel(enrolment.pending);
  /*
    The spawn dialog for a just-enrolled machine, hoisted out of the row that started it.

    It cannot live on the pending row: enrolment succeeding is exactly what removes that row (the
    roster refresh replaces it with the real one), which would unmount the dialog in the same tick it
    was opened. Here it outlives both rows, which is what makes "click your own machine and start
    working" one click rather than two.
  */
  const [enrolledTarget, setEnrolledTarget] = useState<string | null>(null);
  const transcripts = useSessionState((s) => s.transcripts);
  // Not derivable from `transcripts`: whether an event is a witness to activity depends on the state
  // the session was in when it arrived, which only the store saw. See `lastActivityAt`.
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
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
    <section aria-label={t("session.chatList.sectionAria")} className="flex min-h-0 flex-auto flex-col">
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
          <div key={host.machineId} className="mb-1">
            <h3 className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              {/* `role="img"`: an `aria-label` on a bare `span` labels an element whose implicit role
                  is `generic`, which assistive tech may ignore entirely - and this dot is the only
                  thing that says whether the machine is reachable. `VendorIcon` already does it this
                  way. */}
              <span
                role="img"
                /* A pending row is not an offline machine, and calling it one is a lie the user would
                   act on: "offline" says a box that belongs here is unreachable, when the truth is
                   that this box has never been added. Same dot, different sentence. */
                aria-label={t(
                  host.pending
                    ? "session.chatList.thisMachineNotAdded"
                    : host.online ? "session.chatList.machineOnline" : "session.chatList.machineOffline",
                )}
                className={cn(
                  "h-1.5 w-1.5 shrink-0 rounded-full",
                  /* Hollow rather than grey while pending. The label already said "not on this server
                     yet", but the dot was painted `bg-muted-foreground` - the *offline* swatch - so the
                     row was read as an unreachable machine by anyone looking at it rather than listening
                     to it, which is exactly how it got reported. */
                  host.pending ? "border border-muted-foreground" : host.online ? "bg-ok" : "bg-muted-foreground",
                )}
              />
              <span className="min-w-0 flex-1 truncate">{host.name}</span>
              {host.pending ? (
                /* Not a `+` that spawns: there is no machine to spawn on yet. One click enrols this
                   box and then opens the dialog against the id the relay just gave it. */
                <AddThisMachineButton
                  name={host.name}
                  busy={enrolment.busy}
                  onAdd={async () => {
                    const outcome = await enrolment.enrol();
                    // A `problem` is already rendered below as the section's error, and `null` means
                    // nothing was attempted; either way there is nothing to open.
                    if (outcome === null || !("machineId" in outcome)) return;
                    /* Not while a restart is owed. The machine is on the relay, but this daemon is not
                       carrying its uplink yet, so it is offline and the dialog's Spawn could only fail.
                       The banner - and its [Restart now] - is the next step the user can actually take. */
                    if (!outcome.restartDeferred) setEnrolledTarget(outcome.machineId);
                  }}
                />
              ) : (
                /* The `+` lives here, not beside the project name: a project is a name, so it has no
                   machine to aim a spawn at, and this row is the first place on screen that does. */
                <MachineSpawnButton host={host} entry={active} />
              )}
            </h3>
            <ul>
              {host.sessions.map((session) => (
                <SessionRow
                  key={session.sessionId}
                  session={session}
                  title={sessionTitle(session, transcripts)}
                  when={relativeTime(lastActivityAt(session, transcripts, liveEventAt), now)}
                  active={session.sessionId === activeSessionId}
                  onOpenSession={onOpenSession}
                />
              ))}
            </ul>
          </div>
        ))}
        {enrolment.restartPending ? (
          <div
            role="status"
            className="mx-1 mb-1 rounded border border-border bg-muted/40 px-2 py-2 text-xs text-muted-foreground"
          >
            {/* Two sentences, because the user can act on only one of them. A running daemon can be
                restarted from here whoever started it (#347 withdrew adopt-never-kill); the other
                sentence is for when there is no running daemon to restart - an unanswered probe, or a
                port held by something else - where all that can be promised is the next start. */}
            <p>{enrolment.canRestart ? t("session.chatList.restartPending") : t("session.chatList.restartElsewhere")}</p>
            <div className="mt-1.5 flex gap-2">
              {enrolment.canRestart ? (
                <button
                  type="button"
                  className="rounded border border-border px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
                  onClick={enrolment.restartNow}
                >
                  {t("session.chatList.restartNow")}
                </button>
              ) : null}
              <button
                type="button"
                className="rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground"
                onClick={enrolment.dismissRestart}
              >
                {t("session.chatList.restartDismiss")}
              </button>
            </div>
          </div>
        ) : null}
        {enrolment.error !== null ? (
          <p role="alert" className="mx-1 mb-1 px-2 py-1 text-xs text-destructive">
            {/* The CLI's own sentence. It names the role gate an ordinary member hits, which is what
                tells them to ask an admin for a key rather than retry the click. */}
            {enrolment.error}
          </p>
        ) : null}
      </div>
      {enrolledTarget !== null && active !== undefined ? (
        <SpawnFlow
          key={`${active.key}:${enrolledTarget}`}
          machineId={enrolledTarget}
          entryName={active.name}
          /* Empty by construction: a machine enrolled seconds ago has nothing checked out, so the
             dialog asks for the directory - which is what it already does for any machine with no
             path under a relay project. */
          paths={[]}
          orgProject={active.orgProject}
          onClose={() => setEnrolledTarget(null)}
        />
      ) : null}
    </section>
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
      className={cn(
        "group relative rounded-md",
        active ? "bg-foreground/[0.16]" : "hover:bg-foreground/[0.08]",
      )}
    >
      <button
        type="button"
        /* The label carries what the row shows. A flat `open session ${title}` **replaces** the
           button's children, so the timestamp and the status dot inside it - the two facts that
           distinguish one row from the next - were invisible to a screen reader. */
        aria-label={t("session.chatList.openSessionAria", { title, status: session.status, when })}
        className="flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pl-2 pr-7 text-left"
        onClick={() => onOpenSession(session.sessionId)}
      >
        <VendorIcon vendor={session.vendor} />
        {/* The only elastic cell on the row: everything to its right is `shrink-0`, so a long title
            is truncated rather than pushing the time and the dot off the end of a narrow sidebar. */}
        <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">{when}</span>
        {/* Decorative now: the row's own label states the status in words, so a second announcement
            of it would be the same fact twice. Colour alone is fine for a *duplicate* cue. */}
        <span
          aria-hidden
          title={t("session.chatList.statusTitle", { status: session.status })}
          className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS[session.status] ?? "bg-muted-foreground")}
        />
      </button>
      <button
        type="button"
        aria-label={t("session.chatList.renameSessionAria", { title })}
        title={t("session.chatList.renameTitle")}
        className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100"
        onClick={() => setDraft(session.name)}
      >
        <Pencil className="h-3 w-3" aria-hidden />
      </button>
    </li>
  );
}
