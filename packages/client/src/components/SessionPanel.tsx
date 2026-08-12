import { useCallback, useEffect, useState } from "react";
import { Crown, Eye, Key } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptComposer, TranscriptRuntimeProvider, TranscriptThread } from "./transcript/Transcript.js";
import { PROMPT_SCOPE_ATTR, PermissionPrompt } from "./PermissionPrompt.js";
import { LeaseCountdown } from "./LeaseCountdown.js";
import { SessionHeader } from "./SessionHeader.js";
import { DiffSummary } from "./DiffSummary.js";
import { SendFailureNotice } from "./SendFailureNotice.js";
import { ChangeTerminalSizeAction, EnterTerminalAction, SessionViewSwitch } from "./SessionViewSwitch.js";
import { TerminalView } from "./terminal/TerminalView.js";
import { useController, useSessionState } from "../react/context.js";
import { selectLocalMachineId, selectViewerUserId } from "../store/context.js";
import type { SessionViewKind } from "../workbench/sessionEditorInput.js";

const NO_EVENTS: SessionEventMsg[] = [];

/**
 * Why the composer will not take input, in the order the reasons override each other.
 *
 * An ended session is the stronger fact: an observer looking at one cannot send for either reason,
 * and "the session is over" is the one that tells them not to go looking for a role change.
 * `undefined` when there is nothing to explain - a sendable composer needs no note.
 */
function composerReason(status: string | undefined, isObserver: boolean): string | undefined {
  if (status !== "running") return "This session is no longer running, so it accepts no more input.";
  if (isObserver) return "You are an observer in this session. An owner can make you a collaborator if you need to send.";
  return undefined;
}


/**
 * `onOpenView` is injected rather than imported: `panes.tsx` imports this
 * component, so reaching back into it for `openSessionEditor` would be a cycle.
 * Same reason `setSessionLabelSource` pushes the store into `panes.tsx`.
 */
export function SessionPanel({
  sessionId,
  kind = "chat",
  onOpenView,
}: {
  sessionId: string;
  kind?: SessionViewKind;
  onOpenView?: (kind: SessionViewKind) => void;
}) {
  const controller = useController();
  const session = useSessionState((s) => s.sessions.get(sessionId));
  const project = useSessionState((s) => (session?.projectId ? s.projects.get(session.projectId) : undefined));
  // `?? NO_EVENTS`, not `?? []`: the transcript runtime memoizes conversion on this array's
  // identity, and a fresh literal per render would rebuild the runtime adapter every render.
  const events = useSessionState((s) => s.transcripts.get(sessionId)) ?? NO_EVENTS;
  const status = useSessionState((s) => s.sessions.get(sessionId)?.status);
  /**
   * Read-only is a **consequence**, not a category: this conversation is unwritable exactly while a
   * process CADRE does not manage is executing it. A `dead` one is not read-only — typing into it
   * awakens it — which is the whole behaviour change, and why this is no longer "is it a mirror".
   */
  const occupied = useSessionState((s) => s.sessions.get(sessionId)?.state === "occupied");
  const occupant = useSessionState((s) => s.sessions.get(sessionId)?.occupant);
  /**
   * What to say, and what to promise, for each of the two things a *found* signal can be.
   *
   * There is no third "cannot tell" branch any more, and that is the model rather than the copy:
   * `occupied` is only ever derived from a signal that was positively found, so this is never
   * rendering a guess. The sentence it replaced did exactly that — "Something outside CADRE is
   * running this session (codex publishes no live-session registry, so CADRE cannot tell whether one
   * is running). Taking it over stops that process first." — asserting a fact, admitting in
   * parentheses it did not have the fact, and then promising to act on it.
   */
  const occupancy: { says: string; action: string; caveat: string } =
    occupant?.kind === "process" && occupant.pid !== undefined
      ? {
          says: `Something outside CADRE is running this session (pid ${occupant.pid}`
            + `${occupant.cwd === undefined ? "" : ` in ${occupant.cwd}`}).`,
          action: "Take over (stops that process)",
          caveat: `This asks pid ${occupant.pid} to stop, waits for it to finish writing, and refuses if it will not stop.`,
        }
      : {
          // `unnamed`: found, and carrying no pid. "Found" is the word doing the work - this is not
          // the old "cannot tell", and offering to stop a process picked by vendor name could end
          // any of the reader's other sessions.
          says: "CADRE found a process holding this conversation, but cannot tell which one.",
          action: "Take over",
          caveat: occupant?.detail
            ?? "Because CADRE cannot identify it, it will not stop it for you - close that session and try again.",
        };

  const viewers = useSessionState((s) => s.presence.get(sessionId)) ?? [];
  const connection = useSessionState((s) => s.connection);
  // A command of this session's that did not take effect is rendered by `SendFailureNotice`, which
  // subscribes to the store itself and which the terminal view shares. Kept out of the transcript
  // deliberately: it is not something the agent said, and a synthetic transcript line would be
  // indistinguishable from one after a reload.
  // The id the daemon knows this client by, so presence, the turn lock and the transcript all
  // agree on who "I" am. In a relay context that is the relay account, not the per-install local
  // id - which is what `client.hello` announces there, and what a shared session stamps a turn
  // with. It collapses to the local id whenever there is no relay account.
  const userId = useSessionState(selectViewerUserId);
  const myUserId = userId;
  /**
   * Whose the *unattributed* turns are.
   *
   * A tailed transcript records no identity for the person who typed, so its human turns arrive
   * with no author (`adapter/src/mirror/transcript.ts`). On this machine that person is the reader:
   * a conversation no binding of CADRE's is executing was typed into by a human at a terminal, and
   * `machineId` says which machine's. Read from elsewhere, it is somebody else's and stays on the
   * left.
   *
   * **Tested against `tracked`, not against the state**, and that is not interchangeable. The
   * question is "did CADRE write these turns", which is about the past — and a state moves. A
   * PTY session CADRE ran and which has since exited becomes `dead`, and a state-based test would
   * flip every one of its unattributed turns to the reader's on the way, re-attributing history
   * because a process ended. `tracked` only ever goes false -> true, and it goes true at exactly
   * the moment CADRE starts stamping authorship, so turns written before it are the human's and
   * turns after it carry a name of their own.
   * Machine ids are compared case-insensitively, matching how they are folded into `cadre://`
   * authorities everywhere else. A local machine the client cannot name (`undefined`) claims
   * nothing: an unknown machine must never match, or the guess it stands in for would be the
   * thing deciding whose words these are.
   */
  const localMachineId = useSessionState(selectLocalMachineId);
  const typedHere =
    session !== undefined &&
    session.tracked !== true &&
    localMachineId !== undefined &&
    session.machineId.toLowerCase() === localMachineId.toLowerCase();
  const myRole = viewers.find((v) => v.userId === myUserId)?.role ?? "collaborator";
  const amOwner = myRole === "owner";
  const isObserver = myRole === "observer";
  const turn = useSessionState((s) => s.turns.get(sessionId));
  const holder = turn?.holder ?? null;
  const iHoldIt = holder?.userId === userId;
  const holderText = holder ? (iHoldIt ? "You hold the keyboard" : `${holder.name} holds the keyboard`) : "";
  /** True while this reader is the one the keyboard was taken from. */
  const tookFromMe = turn?.takenFrom !== undefined && turn.takenFrom.userId === userId;
  /** Confirmation state for the one take-over that interrupts a person rather than ending a process. */
  const [takingLease, setTakingLease] = useState(false);
  const canDiff = !!(session?.worktreeId && project?.vcs.capabilities.fileStatus);
  /**
   * The terminal view exists exactly while the live binding is a PTY (§7.1), which is the same shape
   * of condition `canDiff` is: a view is offered when there is something behind it, not always.
   *
   * `mode` is optional on the summary because a daemon older than the conversation/binding split
   * omits it - so an absent mode is "this daemon has no PTY mode", not "maybe".
   */
  const isPty = session?.mode === "pty";
  /**
   * Whether *this* reader may rebind this conversation at all - the three facts the daemon enforces
   * and that both terminal actions share. A mirror's process belongs to whoever started it (take it
   * over first), an ended session has nothing to restart, and an observer may not change the binding;
   * hiding the buttons keeps them from being invitations to be refused.
   */
  /**
   * `mode !== undefined` no longer stands in for "this daemon reports how sessions run" on its own:
   * with `mirror` gone from `SessionMode`, a conversation nothing of ours executes simply has no
   * mode. So the mode is read **only where it means something** — while the session is `alive` —
   * and `undefined` there keeps its single original meaning, a daemon that predates the split.
   */
  const alive = session?.state === "alive";
  const canRebind = alive && !isObserver && status === "running" && session?.mode !== undefined;
  const canEnterPty = canRebind && !isPty;
  /**
   * What to say when a running conversation offers no way into a terminal - and what to do about it.
   *
   * Every clause of `canRebind` is a real rule the daemon enforces, so none of them is loosened here.
   * What was missing is that they were enforced **silently**: the view bar renders only when it has
   * an action to put in it, so a reader looking at a mirror - which is most of a roster, since every
   * `claude`/`codex` a human starts in a terminal becomes one - saw no switch, no button and no
   * sentence, and had no way to learn that a terminal exists at all. A control that is absent for a
   * reason nobody states is indistinguishable from one that is broken, which is exactly how this was
   * reported.
   *
   * Ordered by which fact the reader must act on first, not by how `canRebind` happens to be
   * written. An observer is told about their role rather than about takeover, because takeover is
   * refused for observers too (`manager.ts`: "observer role is read-only") and pointing them at it
   * would be an invitation to be refused - the thing hiding the buttons was meant to avoid.
   *
   * Nothing is said about an ended session or one already in a terminal: the first is already
   * explained by the composer, and the second has the switch.
   */
  const terminalNote: { why: string; takeover: boolean } | undefined =
    status !== "running" || isPty || canEnterPty
      ? undefined
      : isObserver
        ? { why: "Only a collaborator can run this in a terminal.", takeover: false }
        : occupied
          ? {
              // Names the process, and says what taking over *does to it*. The old copy said only
              // "take it over ... if that terminal is idle", which put the burden of knowing on the
              // reader; CADRE knows the pid, so it says the pid and says it will be stopped.
              why: `${occupancy.says} ${occupancy.caveat}`,
              takeover: true,
            }
          : !alive
            ? {
                // `dead`: there is nothing to take over and nothing to warn about. Opening the
                // terminal *is* the awakening, so this says what will happen rather than refusing.
                why: "Nothing is running this conversation. Opening a terminal resumes it here,"
                  + " in place - same history, no copy.",
                takeover: false,
              }
            : session?.mode === undefined
              ? { why: "This daemon does not report how the session runs, so it cannot be moved to a terminal.", takeover: false }
              : undefined;
  /** Ties the take-over button to the sentence that qualifies it. Per pane, so two panes never collide. */
  const noteId = `terminal-unavailable-${sessionId}`;
  /**
   * Changing the size of a terminal that is already running - the same T1 rebind, on its own action
   * because §7.3 makes size a property of the binding: it cannot change under a live one.
   */
  const canResizePty = canRebind && isPty;
  /**
   * What the live binding is running at, when a snapshot has said so (§7.3).
   *
   * `undefined` whenever no pane in this client has a terminal attached - `SessionSummary` carries
   * `mode` but not `cols`/`rows`, so there is no second source. Treated as "not known" rather than as
   * the 80x24 default, so the picker never marks a size that may not be the one in effect.
   */
  const ptySize = useSessionState((s) => s.ptySize.get(sessionId));
  /**
   * Whether the terminal is working **right now** (§7.2 R1) - the live half of the affordance, as
   * against the standing note below that says the transcript lags.
   *
   * `undefined` is a third state and is rendered as one: a daemon that does not report activity, a
   * terminal that has produced no edge yet, and a connection that has just come back all look like
   * this, and none of them is "busy". Protocol's `PtyActivity` holds the contract.
   */
  const ptyIdle = useSessionState((s) => s.ptyIdle.get(sessionId));
  /**
   * The three states, resolved once.
   *
   * `status === "running"` is part of the gate rather than a detail. The daemon does report
   * `idle: true` when the CLI exits, so the ordinary ending is covered on the wire - but an edge that
   * arrives after this client stopped listening, or a connection that died with the agent mid-turn,
   * leaves the last edge saying "working" about a process that is gone. An ended session showing a
   * live light - of either kind - is the failure an edge-triggered signal invites, so liveness is
   * gated on the session being alive rather than on having heard the final edge.
   */
  const ptyActivity: "busy" | "idle" | undefined =
    isPty && status === "running" && ptyIdle !== undefined ? (ptyIdle ? "idle" : "busy") : undefined;
  // The current kind is always present - see `SessionViewSwitch`.
  const viewKinds: SessionViewKind[] = ["chat"];
  if (isPty || kind === "terminal") viewKinds.push("terminal");
  if (canDiff || kind === "diff") viewKinds.push("diff");

  const resolvedIds = new Set(
    events
      .filter((e) => e.event.kind === "approval_resolved")
      .map((e) => String((e.event.data as { requestId?: string }).requestId ?? "")),
  );
  /**
   * Requests that were retired without anyone deciding them - a gate's deadline refused the call,
   * the agent went away, the conversation was rebound (`permission_withdrawn`).
   *
   * Kept apart from `resolvedIds` all the way through, rather than merged into one "settled" set,
   * because the two mean opposite things to a reader: one names a person who decided, the other
   * exists precisely because nobody did. Merging them here is how a withdrawal would end up
   * rendered as somebody's decision.
   */
  const withdrawnById = new Map<string, { reason: string }>();
  for (const e of events) {
    if (e.event.kind !== "permission_withdrawn") continue;
    const d = e.event.data as { requestId?: string; reason?: string };
    // First withdrawal wins: a session's own gate withdraws with the reason only it knows, and a
    // later sweep would otherwise overwrite it with the daemon's more generic one.
    const id = String(d.requestId ?? "");
    if (!withdrawnById.has(id)) withdrawnById.set(id, { reason: String(d.reason ?? "no longer answerable") });
  }
  const requests = events.filter((e) => e.event.kind === "permission_request");
  // Prefer the latest request that is still a *question*; fall back to the most recent request so
  // its decided (or withdrawn) badge stays visible. Picking the first match would stick on an
  // already-decided prompt and hide a later one (deferred-followups, 3c). A withdrawn request
  // counts as settled here for the same reason a decided one does: it is no longer the thing this
  // bar should be offering to answer.
  const settled = (e: (typeof requests)[number]): boolean => {
    const id = String((e.event.data as { requestId?: string }).requestId ?? "");
    return resolvedIds.has(id) || withdrawnById.has(id);
  };
  const pending = [...requests].reverse().find((e) => !settled(e)) ?? requests.at(-1);
  const pendingData = (pending?.event.data ?? {}) as { requestId?: string; tool?: string };
  const requestId = String(pendingData.requestId ?? "");
  const resolvedEvent = events.find(
    (e) => e.event.kind === "approval_resolved" && (e.event.data as { requestId?: string }).requestId === requestId,
  );
  const resolution = resolvedEvent
    ? (() => {
        const d = resolvedEvent.event.data as { name?: string; userId?: string; decision: "allow" | "deny" };
        return { name: String(d.name ?? d.userId ?? "?"), decision: d.decision };
      })()
    : undefined;
  const withdrawal = withdrawnById.get(requestId);

  /**
   * Only attach a session the daemon has told us about.
   *
   * Attaching unconditionally meant a panel for a session the daemon no longer knows asked for it
   * anyway and got `unknown session <id>` back, which landed in the transcript as a red line that
   * never went away and explained nothing. That is reachable in normal use: mirrored sessions leave
   * the listing once they fall outside the freshness window or off the end of the LRU, while a panel
   * for one stays open.
   *
   * Waiting for the session to appear also means the attach cannot race the connection: at boot the
   * list arrives over the socket, so by the time there is a session to attach to, the socket is open.
   */
  const known = session !== undefined;
  // Stable across renders so the runtime adapter (and with it assistant-ui's conversion cache)
  // is not rebuilt on every store update.
  const sendInput = useCallback((text: string) => controller.sendInput(sessionId, text), [controller, sessionId]);
  useEffect(() => {
    if (!known) return;
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId, known]);

  // Connected, and the daemon still does not list it: the session is gone rather than slow to
  // arrive. Say that, and offer the only useful action, instead of leaving an empty panel.
  if (!known && connection === "connected") {
    return (
      <div
        aria-label="session unavailable"
        className="flex h-full min-w-0 flex-col items-center justify-center gap-3 bg-background px-6 text-center"
      >
        <p className="text-sm text-foreground">This session is no longer available.</p>
        <p className="max-w-md text-xs text-muted-foreground">
          The daemon no longer lists it. A session discovered on disk drops out once it falls
          outside the freshness window, and a session that ended is not kept forever. Close this tab
          to dismiss it.
        </p>
      </div>
    );
  }

  /**
   * The `chat | terminal | diff` switch, and the one action that is not a view change.
   *
   * Rendered in every kind of tab, because a reader who has opened a terminal needs the way back as
   * much as a reader in the transcript needs the way out. `onOpenView` is what gates the *navigation*
   * in it - it is injected (see the component header) - but not the bar itself: {@link terminalNote}
   * changes no view, and a pane that could not switch views would be the last place to drop the one
   * sentence explaining why there is nothing to switch to.
   */
  const viewBar = (onOpenView && (viewKinds.length > 1 || canEnterPty || canResizePty)) || terminalNote ? (
    <div className="flex items-center gap-2 border-b border-border px-3 py-0.5 text-[10px]">
      {/*
        A switch with one entry is noise, not orientation: it offers no destination and says nothing
        the tab title does not. It appears when there is somewhere to go.
      */}
      {onOpenView && viewKinds.length > 1 ? (
        <SessionViewSwitch current={kind} kinds={viewKinds} onOpenView={onOpenView} />
      ) : null}
      {/*
        Where the "Run in a terminal…" button would be, saying why it is not. The take-over is offered
        from here rather than only from the bottom of the transcript, because that button says nothing
        about terminals - a reader hunting for one has no reason to read it as the way there.

        `text-xs`, against the bar's own 10px: the bar is that small because a `Chat | Terminal`
        switch is orientation a reader glances at, and this is a sentence they have to read. It sizes
        with the other standing notes in this pane (transcript granularity, viewers, the turn lock), which
        is what it is - an explanation, not a control label.
      */}
      {terminalNote ? (
        /*
          `role="note"`, not a bare `<p>`: ARIA forbids naming the implicit `paragraph` role, so an
          `aria-label` on one may simply be dropped - the label would exist for the tests and for
          nobody else. `note` is what this is (ancillary to the transcript) and it takes a name.
          Not `role="status"` like the bands below it: those announce changes, and a standing fact
          re-read aloud is noise.
        */
        <p
          role="note"
          aria-label="terminal unavailable"
          className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground"
        >
          {/*
            Wraps rather than truncates. The take-over caveat is the *end* of this sentence, so an
            ellipsis in a narrow pane would drop the one clause that stops a reader restarting an
            agent under a live terminal - a taller row is the cheaper failure by far.
          */}
          <span id={noteId}>{terminalNote.why}</span>
          {terminalNote.takeover ? (
            <button
              type="button"
              /*
                Described by the sentence beside it, so the caveat reaches a reader who arrives on
                this button by keyboard or reads only the control. Visible text stays "Take over" so
                the accessible name still matches what is on screen.
              */
              aria-describedby={noteId}
              className="shrink-0 rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.takeover(sessionId)}
            >
              Take over
            </button>
          ) : null}
        </p>
      ) : null}
      {onOpenView && canEnterPty && session ? (
        <EnterTerminalAction
          vendor={session.vendor}
          onConfirm={(size) => {
            // Both halves, in the order §7.1 sets out: the rebind (T1, restarts the process) and the
            // view switch (free). The terminal tab opens straight away and waits for its snapshot -
            // it is the surface that will show the daemon's refusal if the rebind is declined.
            controller.enterPtyMode(sessionId, size);
            onOpenView("terminal");
          }}
        />
      ) : null}
      {canResizePty && session ? (
        <ChangeTerminalSizeAction
          vendor={session.vendor}
          current={ptySize}
          onConfirm={(size) => {
            /**
             * The same command entering PTY mode sends, and deliberately so: a size change on a live
             * `pty` binding *is* `session.rebind { to: { mode: "pty", cols, rows } }` at `T1`
             * (`rebindTier` bumps to T1 on a size change), so a second controller method would be two
             * names for one wire message. What differs is the consent that precedes it, which is why
             * that has its own dialog.
             */
            controller.enterPtyMode(sessionId, size);
            // No view switch: the reader is already looking at this session. A terminal tab open on it
            // recovers because the controller re-attaches on `binding_changed` - the new PTY is a new
            // bridge with its own sequence space, and nothing in the view would notice on its own.
          }}
        />
      ) : null}
    </div>
  ) : null;

  /**
   * A terminal tab renders only the terminal.
   *
   * No composer, for a sharper reason than the diff tab's: in PTY mode the *terminal* is the input
   * channel (§7.2 R2), so a second text box beside it would be a second way to write to one process
   * with no echo of its own. Keyed on the session, because the view holds a screen and a sequence
   * cursor that mean nothing for another one - see `TerminalView`.
   */
  if (kind === "terminal") {
    return (
      <div className="flex h-full min-w-0 flex-col bg-background">
        {session ? <SessionHeader session={session} /> : null}
        {viewBar}
        <TerminalView key={sessionId} sessionId={sessionId} onOpenChat={() => onOpenView?.("chat")} />
      </div>
    );
  }

  /**
   * A diff tab renders only the diff.
   *
   * Deliberately no composer and no approval prompt: those belong to the
   * transcript tab. A composer here would attribute its draft - and its dirty
   * flag, which `setSessionDirty` routes to the chat input - to a different
   * editor, so closing this tab could discard a draft with no warning.
   *
   * It also never falls back to the transcript. Rendering one under a tab
   * labelled "(diff)" is the kind of silent mismatch this codebase keeps paying
   * for; it says so instead, and offers the way back.
   */
  if (kind === "diff") {
    return (
      <div className="flex h-full min-w-0 flex-col bg-background">
        {session ? <SessionHeader session={session} /> : null}
        {viewBar}
        {canDiff && session?.worktreeId ? (
          <DiffSummary worktreeId={session.worktreeId} />
        ) : (
          <div
            aria-label="diff unavailable"
            className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          >
            <p className="text-sm text-foreground">No diff for this session.</p>
            <p className="max-w-md text-xs text-muted-foreground">
              A diff needs a worktree and a version control system that reports file status. Open the
              transcript instead.
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    /*
      `data-session-panel` is the scope `PermissionPrompt` will take focus within, and no wider: a
      pending request in *this* pane must not pull focus out of the composer of another one.
    */
    <div {...{ [PROMPT_SCOPE_ATTR]: sessionId }} className="flex h-full min-w-0 flex-col bg-background">
      {session ? <SessionHeader session={session} /> : null}
      {viewBar}
      {/*
        §7.2 R1, "terminal leads chat", in both halves.

        **The standing fact, and it is a block rather than a turn.** The spec calls PTY events
        "turn-granular" and this note used to repeat that ("a whole turn at a time"). Measured against a
        real Claude Code transcript, that is wrong: of 3,416 assistant records in one file, 3,415 carry
        exactly **one content block**, and consecutive lines inside a single turn advance in time as they
        are produced (thinking at +0.00s, tool_use at +1.42s, tool_result at +1.57s; median intra-turn gap
        1.4s). `claude-tail/normalize.ts` emits one event per block; `mirror/tail.ts` polls at
        `pollMs ?? 250`.

        But the correction must not become its own overstatement, which a first pass at this sentence did
        by calling the terminal "slightly ahead". A `text` block is a whole message segment, sometimes
        several paragraphs, and **nothing is written until it is finished** - so on a long answer chat sits
        empty for as long as that answer takes while the TUI streams it token by token. The 250ms poll is
        the cost *on top*, not the wait. Hence "only when a whole block finishes" and "can be well ahead":
        the unit is exact and the delay is honestly unbounded.

        **The live fact**, which the standing one cannot supply: whether the terminal is working at
        this moment. It is driven by `pty.activity` - an edge-triggered daemon signal, `idle: false`
        when bytes start after quiet and `idle: true` after a debounce of silence - held as state in the
        store rather than sampled from the byte stream. That choice is the point: a chat view has no
        `pty.attach`, and taking one out just to discard every byte would put a TUI's whole redraw
        traffic on the wire to render one dot.

        Three states, not two. A session that has never reported gets the standing sentence alone -
        never a light, in either position. A daemon that does not send `pty.activity`, a terminal that
        has produced no edge yet and a connection that has just come back are all indistinguishable
        from here, and none of them is evidence that an agent is working.

        One `role="status"` on the row, not one per part: the two facts are one sentence to a reader,
        and nesting live regions makes what gets announced depend on the screen reader.
      */}
      {isPty ? (
        <p
          role="status"
          /*
            Renamed from "turn granularity" with the sentence it names: a blind reader heard the one
            version of this claim that nobody could correct by looking at it, so leaving the old label
            would have preserved the error exactly where it was least visible.
          */
          aria-label="transcript granularity"
          className="flex flex-wrap items-center gap-x-1.5 border-b border-border px-3 py-1 text-xs text-muted-foreground"
        >
          {ptyActivity !== undefined ? (
            <span
              aria-label="terminal activity"
              data-pty-activity={ptyActivity}
              className="inline-flex items-center gap-1.5 font-medium text-foreground"
            >
              {/*
                The idle dot is `/60` again, and this time it is a real declaration: `tailwind.config.js`
                now emits `color-mix()` for an alpha modifier. It could not before - the palette tokens
                are bare `var(--x)`, Tailwind 3 cannot inject an alpha into a var, and
                `bg-muted-foreground/60` compiled to **no rule at all**, so the dot was fully transparent
                and only the screenshot showed it. The solid stand-in that replaced it is no longer needed.
              */}
              <span
                aria-hidden
                className={
                  ptyActivity === "busy"
                    ? "inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-ok"
                    : "inline-block h-1.5 w-1.5 rounded-full bg-muted-foreground/60"
                }
              />
              {ptyActivity === "busy" ? "Working now" : "Idle"}
            </span>
          ) : null}
          <span>
            Running in a terminal - this transcript updates only when a whole block finishes, so the
            terminal can be well ahead of it.
          </span>
          {onOpenView ? (
            <button type="button" className="underline hover:text-foreground" onClick={() => onOpenView("terminal")}>
              Open the terminal
            </button>
          ) : null}
        </p>
      ) : null}
      {/*
        `role="status"`: who else is in the session changes without the reader doing anything, and a
        silent change is how you come to be typing in front of an audience you were never told about.
        Polite, so it never interrupts.
      */}
      {viewers.length > 0 ? (
        <div
          role="status"
          aria-label="viewers"
          className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground"
        >
          <span>Viewing:</span>
          {viewers.map((v) => {
            const role = v.role ?? "collaborator";
            return (
              <span key={v.userId} className="inline-flex items-center gap-1">
                <span
                  title={`${v.name} - ${role}`}
                  className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1 text-[10px] font-medium text-foreground"
                >
                  {v.name.slice(0, 2).toUpperCase()}
                </span>
                {role === "owner" ? <Crown className="h-3 w-3" aria-label="owner" /> : role === "observer" ? <Eye className="h-3 w-3" aria-label="observer" /> : null}
                {v.verified === true ? (
                  <span aria-label="verified" title="relay-verified" className="text-[10px] text-ok">
                    {"\u2713"}
                  </span>
                ) : null}
                {amOwner && v.userId !== myUserId ? (
                  <select
                    aria-label={`role for ${v.name}`}
                    className="rounded border border-border bg-background px-1 text-[10px]"
                    value={role}
                    onChange={(e) =>
                      controller.grantRole(sessionId, v.userId, e.target.value as "owner" | "collaborator" | "observer")
                    }
                  >
                    <option value="owner">owner</option>
                    <option value="collaborator">collaborator</option>
                    <option value="observer">observer</option>
                  </select>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : null}
      {/*
        The turn lock decides whether typing will do anything at all, and it is taken and released by
        *other people*. A change here that is not announced leaves a reader composing into a session
        somebody else now holds - so it is a status region too.
      */}
      {!occupied && status === "running" ? (
        <div
          role="status"
          aria-label="keyboard"
          className="flex items-center gap-2 border-b border-border px-3 py-1 text-xs text-muted-foreground"
        >
          {holder ? (
            <span>
              <Key className="inline h-3 w-3" aria-hidden /> {holderText}
              {turn?.expiresAt ? <LeaseCountdown expiresAt={turn.expiresAt} /> : null}
            </span>
          ) : (
            <span><Key className="inline h-3 w-3" aria-hidden /> Keyboard free</span>
          )}
          {/*
            Said **to the person it happened to**, at the moment it happened. A forced hand-over
            takes the keyboard from somebody who had not finished with it, and the only other
            evidence of it is a name changing in the line above - which is exactly the silent
            dispossession this notice exists to prevent.
          */}
          {tookFromMe ? (
            <span role="alert" className="font-medium text-destructive">
              {holder?.name ?? "Someone"} took the keyboard from you.
            </span>
          ) : null}
          {iHoldIt ? (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.releaseTurn(sessionId)}
            >
              Release
            </button>
          ) : holder ? (
            /*
              Contested. `turn.acquire` will not steal - deliberately, because an advisory lease that
              silently reassigns is not a lease - so the escape is the take-over that says whose it
              is and asks first. `force` travels only from this confirmation, which is what lets the
              daemon refuse a one-click interruption of somebody mid-sentence.
            */
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => setTakingLease(true)}
            >
              Take the keyboard from {holder.name}
            </button>
          ) : (
            <button
              type="button"
              className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
              onClick={() => controller.acquireTurn(sessionId)}
            >
              Take the keyboard
            </button>
          )}
          {takingLease && holder ? (
            <span role="alertdialog" aria-label="take the keyboard" className="flex items-center gap-2">
              <span>
                {holder.name} is writing. Taking it now interrupts them mid-message - nothing stops
                and nothing restarts, but their next keystroke will be refused.
              </span>
              <button
                type="button"
                className="rounded bg-primary px-2 py-0.5 font-medium text-primary-foreground hover:opacity-90"
                onClick={() => { setTakingLease(false); controller.takeover(sessionId, true); }}
              >
                Take it
              </button>
              <button
                type="button"
                className="rounded bg-muted px-2 py-0.5 font-medium text-foreground hover:opacity-90"
                onClick={() => setTakingLease(false)}
              >
                Leave it
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      {/*
        The runtime provider wraps transcript *and* composer because assistant-ui's composer state
        lives in the same runtime as the messages. It renders no DOM of its own, so the flex column
        above is unaffected. `PermissionPrompt` sits inside it only for layout order - approvals
        never touch the runtime (spec §8.2).
      */}
      <TranscriptRuntimeProvider
        events={events}
        sessionId={sessionId}
        onSend={sendInput}
        disabled={status !== "running" || isObserver}
        viewerUserId={userId}
        ownsUnattributed={typedHere}
      >
        <TranscriptThread />
        {pending?.event.kind === "permission_request" ? (
          resolution ? (
            <PermissionPrompt
              requestId={requestId}
              tool={String(pendingData.tool ?? "tool")}
              onDecide={() => {}}
              resolution={resolution}
            />
          ) : withdrawal ? (
            /*
              Ahead of the `status !== "running"` branch below, which says only "Session ended -
              decision no longer applicable". That line is right about an ended session and says
              nothing about the far more common case this event was written for: a session still
              running, whose gate refused the call on a deadline. The withdrawal's own reason covers
              both, and names the actual cause instead of inferring one from the session's state.
            */
            <PermissionPrompt
              requestId={requestId}
              tool={String(pendingData.tool ?? "tool")}
              onDecide={() => {}}
              withdrawal={withdrawal}
            />
          ) : status !== "running" ? (
            <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              Session ended - decision no longer applicable.
            </div>
          ) : occupied ? (
            <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              Something outside CADRE is running this session - it answers its own prompts.
            </div>
          ) : isObserver ? (
            <div className="m-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              Observer role - approvals are made by collaborators or the owner.
            </div>
          ) : (
            <PermissionPrompt
              requestId={requestId}
              tool={String(pendingData.tool ?? "tool")}
              onDecide={(rid, decision) => controller.decide(sessionId, rid, decision)}
            />
          )
        ) : null}
        {/*
          Above the composer, not in the transcript: what the user typed is *still theirs*, and the
          only copy of it left is this notice - assistant-ui clears the composer on submit.
        */}
        <SendFailureNotice sessionId={sessionId} />
        {occupied && status === "running" ? (
          <div className="m-2 rounded-md border border-border px-3 py-2">
            <button
              type="button"
              className="h-control rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
              onClick={() => controller.takeover(sessionId)}
            >
              {occupancy.action}
            </button>
            {/*
              The one thing the old copy asked the reader to know - whether the other terminal is
              idle - CADRE knows when it knows, and says so when it does not. The label and the
              caveat come from the same place so the button can never promise more than the sentence
              above it claims.
            */}
            <p className="px-1 pt-1 text-xs text-muted-foreground">{occupancy.caveat}</p>
          </div>
        ) : (
          /*
            The composer's disabled state used to be conveyed by `disabled:opacity-50` and nothing
            else - no text, and this prop was never passed outside the tests - so a user faced a
            field that would not accept typing and no way to find out why. Both reasons are
            enforceable elsewhere (`disabled` above), so this only has to *say* which one applies.
          */
          <TranscriptComposer reason={composerReason(status, isObserver)} />
        )}
      </TranscriptRuntimeProvider>
    </div>
  );
}
