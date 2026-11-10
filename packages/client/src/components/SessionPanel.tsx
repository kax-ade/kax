import { BlenderSaveCards } from "./BlenderSaveCards.js";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { rowStatus } from "../store/sessionStatus.js";
import { providerPluginOff } from "../store/providerPlugins.js";
import { Trans } from "react-i18next";
import { createPortal } from "react-dom";
import { Key, Loader2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { QueueEntry, SessionEventMsg, SessionState, SlashCommand } from "@cadre/protocol";
import { providerCan, providerLabel, takeoverRefusal } from "@cadre/protocol";
import { terminalAvailability } from "./SpawnModeChoice.js";
import { joinHistory } from "./transcript/joinHistory.js";
import { useCachedTranscript } from "./transcript/cachedTranscript.js";
import { useTranscriptFirstPaint } from "./transcript/firstPaint.js";
import { transcriptIsPending } from "./transcript/pending.js";
import {
  TranscriptComposer,
  TranscriptRuntimeProvider,
  TranscriptThread,
  seedComposerIn,
} from "./transcript/Transcript.js";
import { InlineMentionMenu } from "./transcript/InlineMentionMenu.js";
import { SlashCommandMenu } from "./transcript/SlashCommandMenu.js";
import { parseSlashInput, type SlashIntent } from "./transcript/slashCommands.js";
import { useAvailableModels } from "./useAvailableModels.js";
import { useMentionCandidates } from "./transcript/mentionCandidates.js";
import { resolveDraftMentions, type PickedUser } from "./transcript/mentionDraft.js";
import { ActivityLine } from "./transcript/ActivityLine.js";
import { ComposerModelPicker } from "./transcript/ComposerModelPicker.js";
import { QueueStrip } from "./transcript/QueueStrip.js";
import { LongConversationHint } from "./transcript/LongConversationHint.js";
import { ContextControls } from "./transcript/ContextControls.js";
import { ContextMeter } from "./transcript/ContextMeter.js";
import { useOpenNewChat } from "./newChat.js";
import {
  SummaryCard,
  SummaryPopoverRoot,
  SummaryToggle,
  useSummaryContent,
} from "./summary/SummaryCard.js";
import { useSummaryCard } from "./summary/useSummaryCard.js";
import { SubagentHeader } from "./SubagentHeader.js";
import { WaitingAgents } from "./transcript/WaitingAgents.js";
import { BackgroundTasks } from "./transcript/BackgroundTasks.js";
import { ScreenControl } from "./transcript/ScreenControl.js";
import { McpStrip } from "./transcript/McpStrip.js";
import { openMcpPane } from "../workbench/openMcp.js";
import { clearWorkbenchProblem, reportWorkbenchProblem } from "../workbench/problems.js";
import { lifecycleKnown, sessionActivity } from "./transcript/activity.js";
import { createStagingAttachmentAdapter, placeable } from "./transcript/attachmentAdapter.js";
import { PROMPT_SCOPE_ATTR, PermissionPrompt } from "./PermissionPrompt.js";
import { permissionBarState } from "./permissionBar.js";
import { AgentQuestionCard } from "./AgentQuestionCard.js";
import { agentQuestionState } from "./agentQuestions.js";
import { LeaseCountdown } from "./LeaseCountdown.js";
import { SessionHeader } from "./SessionHeader.js";
import { BranchContext, RewindContext, type BranchIntent } from "./branch/BranchContext.js";
import { RewindDialog } from "./branch/RewindDialog.js";
import { BranchDialog } from "./branch/BranchDialog.js";
import { SuspensionNotice } from "./branch/SuspensionNotice.js";
import { branchPointFor } from "./branch/branchPoint.js";
import type { BranchPoint } from "@cadre/protocol";
import { DiffSummary } from "./DiffSummary.js";
import { SendFailureNotice } from "./SendFailureNotice.js";
import { useGearZeroMessageCoins } from "./GearZeroMessageCoins.js";
import type { PluginIdentity } from "../plugins/pluginClient.js";
import { effortForMessage } from "./effort.js";
import { replyLanguageForMessage } from "../store/replyLanguage.js";
import { hostLanguageTags } from "../i18n/locale.js";
import { SessionViewSwitch } from "./SessionViewSwitch.js";
import { TakeoverDialog } from "./TakeoverDialog.js";
import { TerminalView } from "./terminal/TerminalView.js";
import { FOCUS_RING } from "./ui/focus.js";
import { cn } from "../lib/utils.js";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { t as translate, useT, type MessageKey } from "../i18n/index.js";
import { localEvidenceScope } from "../evidence/localCustody.js";
import { evidenceScopeKey } from "../evidence/schema.js";
import { pluginSessionWritable } from "../plugins/hostInstall.js";
import { selectBoundLocalMachineId, selectLocalMachineId, selectViewerUserId } from "../store/context.js";
import { useRelayOffline } from "./relayOffline.js";
import { sessionTitle } from "./session-list.js";
import type { SessionViewKind } from "../workbench/sessionEditorInput.js";
import { buttonVariants } from "./ui/button.js";
import { SessionEnhancePrompt } from "./EnhancePrompt.js";
import { useTranscriptGutter } from "./transcript/useTranscriptGutter.js";
import { useRoundHistory } from "./transcript/roundHistory.js";

const NO_EVENTS: SessionEventMsg[] = [];
/** Shared, for the same reason {@link NO_EVENTS} is: a fresh `[]` per render defeats every memo below it. */
const NO_QUEUE: readonly QueueEntry[] = [];
/** Likewise: the `/` menu's items are a memo dependency, so a fresh `[]` would re-match per render. */
const EMPTY_COMMANDS: readonly SlashCommand[] = [];

/**
 * The vendor as a person would write it. `Vendor` is a wire enum (`claude`, `codex`), and "claude is
 * running here in a terminal" reads like a typo. Falls back to the raw value so a vendor added later
 * is named rather than blank.
 */

/**
 * Why the composer will not take input, in the order the reasons override each other.
 *
 * **This used to read `status`, and that was the defect.** `status` is the liveness of a *binding*
 * — `ended` the moment the process behind it goes away — so every conversation whose agent had
 * exited was refused with "This session is no longer running, so it accepts no more input." The
 * daemon's answer to the very same message is the opposite one: `ops.rs::input` routes a `dead`
 * conversation to `Next::Awaken`, resumes it **in place at the same id, appending to the same
 * transcript**, and then delivers the text. So the pane was declining the one command the daemon
 * would have honoured, and doing it at scale: a mirrored transcript flips to `ended` five minutes
 * after anyone last typed into it (`cadre-daemon-support`'s `DEFAULT_IDLE`), which is why the report
 * was about *many* sessions rather than one.
 *
 * So the question this asks is `state`, the axis that says what is *executing* the conversation, and
 * both of its writable answers are writable: `alive` because a process of ours is running it, `dead`
 * because typing is what starts one. Neither is a guess — see `SessionState`.
 *
 * Order:
 *
 * 1. **A conversation CADRE cannot adopt at all**, which outranks the role for the same reason
 *    `terminal.supported === false` does below: told to an observer, "ask for write access" would be
 *    false, because no collaborator can continue it either. D12 — take-over is native-only, because
 *    adoption works by tailing a transcript file an ACP agent need not write, and the daemon refuses
 *    it outright (`ops.rs`, the `Origin::Discovered` gate). Said with the way out, which is a *new*
 *    session in the same folder rather than a resume of this one.
 * 2. **Observer**, which is a role and says so.
 * 3. **Occupied** — a process CADRE does not manage is executing it. The sentence is never drawn:
 *    the pane lays the take-over overlay over the composer instead, and that says it. It is here
 *    so the state has a true answer rather than falling through to "not loaded", and so `writable`
 *    is false for the reason it is false.
 * 3.5. **The relay network is unreachable** and this conversation is on a machine only the relay
 *    can reach. Above `occupied` because it is the more complete explanation — an occupied note
 *    invites a take-over, and no take-over command can leave this client — and below the role
 *    because a role is true whatever the network is doing.
 * 4. **No state at all** — no summary for this id yet. Not "ended": the pane simply has not been
 *    told anything, and saying a session is over because nothing has arrived about it is the same
 *    mistake at the other end.
 *
 * `undefined` when there is nothing to explain — a sendable composer needs no note.
 */
function composerReason(args: {
  state: SessionState | undefined;
  adoptionRefused: boolean;
  isObserver: boolean;
  vendorName: string;
  /**
   * The relay is unreachable **and** this session is not on the machine still reachable directly.
   *
   * The caller computes the conjunction, because only it knows which machine this session is on:
   * a session on the box the reader is sitting at keeps working during an outage (the fan-out
   * dials it over loopback), and refusing it would take away the one thing that still works.
   */
  relayOffline: boolean;
}): string | undefined {
  if (args.adoptionRefused) {
    return translate("session.sessionPanel.composerNoAdoption", { vendor: args.vendorName });
  }
  if (args.isObserver) return translate("session.sessionPanel.composerObserver");
  if (args.relayOffline) return translate("session.sessionPanel.composerRelayOffline");
  if (args.state === "occupied") return translate("session.sessionPanel.composerOccupied");
  if (args.state === "alive" || args.state === "dead") return undefined;
  return translate("session.sessionPanel.composerNotLoaded");
}

/**
 * What an observer is told **in place of** every control that takes this session over (issue #251).
 *
 * The daemon already refuses all three: `session.takeover` and `turn.acquire` both run
 * `refuse_observer` before they decide anything (`crates/cadre-daemon/src/ops.rs` - the take-over
 * gate is the first thing inside `takeover`'s `with_state`, above the `alive`/`dead`/`occupied`
 * routing, so the lease, the awaken and the stop-the-process routes are all behind it). So this is
 * not a second authorization check and must not be read as one: it is the pane telling the reader
 * what their role is, rather than offering a button whose only outcome is "observer role is
 * read-only" arriving in the transcript seconds later.
 *
 * **It states the role and the way out of it**, in that order, because "you cannot do this" alone
 * sends a reader looking for a fault in CADRE. Phrased about the *machine* rather than the session:
 * the role that produced this is the machine-level share (`default_roles`), and a revoked share
 * resolves to `observer` too (`state.rs`'s `effective_role` short-circuit), so a reader whose access
 * was withdrawn gets the same sentence rather than a per-session one that would be wrong for them.
 *
 * A key rather than the sentence: a `const` string would be resolved when this module loads and
 * would keep whatever language was active then. Both readers below call it during their render.
 */
const OBSERVER_NO_TAKEOVER = "session.sessionPanel.observerNoTakeover" satisfies MessageKey;


/**
 * How long a command that costs something stays acknowledged before its control re-arms.
 *
 * The guard below exists to stop a **double click**, which is over in 500 ms; it is not a lock. So it
 * has to expire, because the alternative is worse than the defect: a takeover the daemon *refuses*
 * changes nothing observable in this pane (the refusal lands in the transcript), and a guard that
 * only cleared on success would leave the one control that could retry permanently dead.
 *
 * Ten seconds, because the thing being waited on is a process being asked to stop and then waited
 * for - the daemon's own takeover path - and re-arming while that is still in flight would invite
 * exactly the second send this exists to prevent.
 */
const COMMAND_ACK_MS = 10_000;

/**
 * The layer over a locked composer while another process is running the conversation.
 *
 * Covers the original blurred card; the notice sits over the input and metadata stays above it.
 */
const OCCUPIED_OVERLAY =
  "absolute inset-x-0 inset-y-2 z-20 flex items-start justify-center rounded-xl px-4 text-center text-xs text-muted-foreground";

/**
 * The one take-over that interrupts a **person** rather than ending a process, and the three
 * accessibility properties it had none of.
 *
 * Measured on `multi-human-presence`: focus "Take the keyboard from Bea", press Enter, and a
 * `role="alertdialog"` appears - with focus still on the button behind it. `alertdialog` carries no
 * implicit live behaviour and there was no `aria-live`, so **a screen reader said nothing at all**
 * and the honest conclusion for its user was that the button did not work. Three Tabs walked out of
 * the confirmation with it still open, and answering either way left focus on `<body>`.
 *
 * This is `PermissionPrompt`'s pattern, deliberately - that component solved the same problem for
 * the same kind of interruption, and a second solution would be a second thing to get wrong:
 *
 * 1. **It is named and described by the text it already shows**, so what is announced is what is on
 *    screen rather than a label that can drift from it.
 * 2. **Focus moves to the safe option.** `Leave it` - the answer that interrupts nobody. Unlike
 *    `PermissionPrompt` there is no scope test before taking focus: this thing only exists because
 *    the reader pressed a button one tick ago, so there is no question whose keyboard it is.
 * 3. **Focus comes back**, to that same button, and only if focus is still in here - a reader who
 *    has moved on is not yanked back. When the button itself is gone (a successful take-over
 *    replaces it with `Release`) the row is the fallback, because the row is what now says who holds
 *    the keyboard. Landing on `<body>` is the one outcome ruled out.
 *
 * `aria-modal` is deliberately absent, exactly as in `PermissionPrompt`: this is an inline strip in a
 * status row, not an overlay, and claiming modality would tell assistive tech the rest of the pane is
 * inert when it is not. Tab therefore leaves it, as it leaves that one - `Escape` is the way to
 * decline without moving, and it is offered because a confirmation you can only answer by finding a
 * button is a worse confirmation.
 */
function TakeKeyboardConfirm({
  holderName,
  fallbackFocus,
  sent,
  onConfirm,
  onCancel,
}: {
  holderName: string;
  /** Where focus goes when the control that opened this no longer exists. */
  fallbackFocus: React.RefObject<HTMLElement | null>;
  /**
   * A forced take-over has already been sent and not yet answered.
   *
   * The guard has to live **in here** rather than on the button that opens this, and the reason is
   * the other fix in this file: the confirmation restores focus to the control it came from, and a
   * `disabled` control cannot take focus - so disabling the opener would have swapped a double-send
   * for a lost keyboard. Re-opening to read the sentence again therefore stays possible; sending it
   * twice does not.
   */
  sent: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const container = useRef<HTMLSpanElement>(null);
  const leaveButton = useRef<HTMLButtonElement>(null);
  /** Where focus was when this opened, so a decision hands it straight back. */
  const cameFrom = useRef<HTMLElement | null>(null);
  const idBase = useId();
  const titleId = `${idBase}-title`;
  const bodyId = `${idBase}-body`;

  useEffect(() => {
    const previous = document.activeElement;
    cameFrom.current = previous instanceof HTMLElement ? previous : null;
    leaveButton.current?.focus();
    return () => {
      // Restore only if this strip still holds focus. `document.activeElement` is `<body>` by the
      // time an unmount's cleanup runs - the nodes are already detached - which means the user had
      // not moved elsewhere. Same reasoning, same three cases, as `PermissionPrompt`'s.
      const active = document.activeElement;
      // eslint-disable-next-line react-hooks/exhaustive-deps -- read at cleanup time on purpose: the question is whether this still holds focus *now*
      const heldFocus = active === null || active === document.body || container.current?.contains(active) === true;
      const target = cameFrom.current;
      cameFrom.current = null;
      if (!heldFocus) return;
      if (target?.isConnected === true) target.focus();
      // eslint-disable-next-line react-hooks/exhaustive-deps -- the parent's fallback as it is at cleanup, not at mount
      else fallbackFocus.current?.focus();
    };
  }, [fallbackFocus]);

  return (
    <span
      ref={container}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      className="flex min-w-0 flex-wrap items-center gap-2 [overflow-wrap:anywhere]"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // Stopped here so a pane-level or workbench-level Escape handler does not also act on a key
        // the user meant for this one question.
        event.stopPropagation();
        onCancel();
      }}
    >
      <span className="sr-only" id={titleId}>
        {t("session.sessionPanel.takeKeyboardTitle", { name: holderName })}
      </span>
      {/*
        The holder's name is interpolated *into* the sentence rather than being a sibling node of
        it: which side of "is writing" a name sits on is a fact about the language, and a JSX
        fragment fixes it at English word order.
      */}
      <span id={bodyId}>
        {t("session.sessionPanel.takeKeyboardBody", { name: holderName })}
      </span>
      <button
        type="button"
        className={buttonVariants({ variant: "default", size: "xs" })}
        disabled={sent}
        onClick={onConfirm}
      >
        {sent ? t("session.sessionPanel.sending") : t("session.sessionPanel.takeKeyboardConfirm")}
      </button>
      <button
        ref={leaveButton}
        type="button"
        className={buttonVariants({ variant: "secondary", size: "xs" })}
        onClick={onCancel}
      >
        {t("session.sessionPanel.takeKeyboardCancel")}
      </button>
    </span>
  );
}

/** The workbench problem a failed older-history page raises (#750), one per session. */
export function olderHistoryFailed(session: string): string {
  return `Older messages of "${session}" could not be loaded`;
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
  headerSlot,
  onClose,
}: {
  sessionId: string;
  kind?: SessionViewKind;
  onOpenView?: (kind: SessionViewKind) => void;
  /**
   * Where to put the session's header, when somewhere other than the top of the panel.
   *
   * Buddy mode hoists it into the strip the editor tabs used to fill, which is a *position*
   * decided by the workbench and nothing else: the panel still builds the header, still owns what
   * is in it, and the three views below still agree on it, because there is exactly one place it
   * is constructed either way. A `hoistHeader` boolean would have meant a second construction
   * site up in `panes.tsx` and two headers to keep in step.
   *
   * A DOM node rather than a React ref, because the node belongs to VS Code's title control and
   * this component never renders it. Undefined -- including for a slot that has been detached --
   * means the header renders where it always did. See `titleBarSlot` in `workbench/panes.tsx`.
   */
  headerSlot?: HTMLElement | undefined;
  /**
   * Close this chat's tab (#975), shown as the header's Close button. Only `panes.tsx` passes it,
   * and only while the header stands in for a hidden tab (buddy mode): a visible tab has its own
   * close, a subagent's pane has its own tab, and a panel outside a workbench has nothing to close.
   */
  onClose?: (() => void) | undefined;
}) {
  const t = useT();
  const controller = useController();
  const session = useSessionState((s) => s.sessions.get(sessionId));
  const project = useSessionState((s) => (session?.projectId ? s.projects.get(session.projectId) : undefined));
  // `?? NO_EVENTS`, not `?? []`: the transcript runtime memoizes conversion on this array's
  // identity, and a fresh literal per render would rebuild the runtime adapter every render.
  const live = useSessionState((s) => s.transcripts.get(sessionId)) ?? NO_EVENTS;
  /**
   * Transcript paged in by `session.history`, held in its own slice. See `SessionHistorySlice`:
   * its events are keyed by **byte offset** and the live ones by ring position, so the two are
   * concatenated rather than merged -- history first, because that is what history means.
   */
  const older = useSessionState((s) => s.history.get(sessionId)?.events) ?? NO_EVENTS;
  /*
    Memoized on the two identities rather than rebuilt per render, for the same reason `NO_EVENTS`
    exists: the transcript runtime memoizes its conversion on this array's identity, and a fresh
    literal every render would rebuild the whole conversation every render.

    `joinHistory` and not a bare spread: the first history page is the newest window of the
    transcript, which is the same stretch the replay ring already covers, so the overlap has to come
    off or the reader sees the last few hundred lines twice. See that function for why the cut is by
    timestamp -- the two `seq` spaces share no key, but both carry the vendor's own clock.
  */
  const events = useMemo(() => joinHistory(older, live), [older, live]);
  /*
    **What the transcript draws**, which until the first history page lands may include the copy
    kept last time - see `useCachedTranscript`. The same cut that removes the ring's overlap with
    history removes the cached copy's overlap with whatever the daemon has already sent, so the
    newest stretch on screen is always the live one and only what precedes it can be stale.

    Drawn, and nothing else: `events` stays the daemon's account alone, because everything else in
    this pane *acts* on it - the permission bar, a pending question, the stop button, the summary.
    A stale copy that still showed a question answered yesterday must not offer to answer it again.
  */
  const contextId = useSessionState((s) => s.active.contextId);
  const cached = useCachedTranscript(contextId, sessionId, controller, events.length === 0);
  /*
    Retired by the first history page to come back at all, not by the first non-empty one: an
    empty page is the daemon saying there is nothing before the ring, and a copy drawn past that
    answer would be showing something the daemon has just said is not there. A slice exists only
    once a page has landed, and an evicted one stays as a tombstone - which still means the daemon
    answered, so it keeps the copy retired rather than bringing last week's back over the ring.
  */
  const historyAnswered = useSessionState((s) => s.history.has(sessionId));
  const drawn = useMemo(
    () => (historyAnswered || cached === undefined ? events : joinHistory(cached.events, live)),
    [historyAnswered, cached, events, live],
  );
  const indexedRounds = useRoundHistory(sessionId, controller, live, cached);
  // A replay is not laid out like indexed history. Keep it out of the first visible frame while
  // the index is pending; cached indexed previews already use the final presentation.
  const roundHistory = indexedRounds;
  /*
    The branch point is resolved **when the button is pressed** and kept, never re-derived while the
    dialog is open: a history page landing in between could otherwise move a `seq` from one space to
    the other and send a point the reader did not choose. The arrays are read through a ref so the
    callback stays stable for the transcript's memoized messages.
  */
  const eventsRef = useRef<{ older: readonly SessionEventMsg[]; live: readonly SessionEventMsg[] }>({ older, live });
  eventsRef.current = { older: roundHistory?.historyEvents ?? older, live: roundHistory?.liveEvents ?? live };
  const indexedHistoryRef = useRef(false);
  indexedHistoryRef.current = roundHistory !== undefined;
  // A message drawn from the cached copy carries a `seq` from a ring the daemon has since renumbered,
  // so resolving it against the live arrays could name an unrelated event. Branching waits the few
  // hundred milliseconds until the daemon's own account is what is on screen.
  const drawingCacheRef = useRef(false);
  drawingCacheRef.current = roundHistory?.cached === true || (roundHistory === undefined && drawn !== events);
  const [branchIntent, setBranchIntent] = useState<
    { intent: BranchIntent; point: BranchPoint | undefined; opening: number } | undefined
  >(undefined);
  const branchOpenings = useRef(0);
  const openBranch = useCallback((intent: BranchIntent) => {
    if (drawingCacheRef.current) return;
    const { older: pages, live: ring } = eventsRef.current;
    const point = intent.messageId === undefined
      ? undefined
      : branchPointFor(intent.messageId, pages, ring, intent.side ?? "assistant", indexedHistoryRef.current);
    branchOpenings.current += 1;
    setBranchIntent({ intent, point, opening: branchOpenings.current });
  }, []);
  /**
   * This conversation has a transcript and none of it is here yet.
   *
   * Stated as a fact about *this* pane rather than as a spinner on a request, deliberately — there
   * is no single request to hang it off. The transcript arrives as a replay of the ring on attach
   * *and* as `session.history` pages *and* as live events, and a flag per fetch would be three flags
   * that can each be wrong.
   *
   * The rule itself is in {@link transcriptIsPending}, with the measurement behind it: reading
   * `lastSeq >= 0` alone — which is what this was — answers "not pending" for every mirror the
   * daemon has not materialised, which is precisely the set that takes longest to open and the set
   * this whole line exists for.
   */
  const transcriptPending = roundHistory === undefined ? transcriptIsPending(session, drawn.length) : roundHistory.initialLoading;
  const firstPaint = useTranscriptFirstPaint(`${contextId}\u0000${sessionId}`, !transcriptPending);
  /**
   * Whether what is held opens mid-conversation, and the vendor that decides how to caveat it.
   *
   * A boolean off the slice rather than the slice itself, so the selector publishes on the flag and
   * not on every page's array identity. `false` until a page has come back at all -- an unattached or
   * short session has no seam to mark, and marking one before the daemon has said so would put the
   * bar on every transcript in the app.
   *
   * **`hasMore` and not a `seam` field of its own**, because the daemon has only ever had one fact
   * to report: `crates/cadre-adapter/src/history.rs` computed both from `start > floor`, so the
   * second name advertised a `!hasMore && seam` state that could not occur. "There is transcript
   * below what is held" and "what is held opens mid-conversation" are the same statement as long as
   * the file's first byte is the conversation's first message.
   *
   * That last clause is the one that could fail, and a real `seam` field comes back the day it
   * does. Three ways it might, none observed:
   *
   * - a vendor that **rotates or truncates its own transcript** in place, so byte 0 is mid-thread.
   *   Neither Claude nor Codex does today -- checked across a 2,396-file local corpus.
   * - a mirror attached to an **already-trimmed file**, e.g. a transcript copied or restored by
   *   something outside CADRE that kept only a suffix.
   * - a **resume that writes a new file** without materializing the old one. The fork path does
   *   materialize it -- `crates/cadre-archive/src/fork.rs` writes the whole decrypted archive to the
   *   new session's path before the fork spawns -- so a future resume path that does not is the
   *   case to watch.
   */
  const historySeam = useSessionState((s) => s.history.get(sessionId)?.hasMore ?? false);
  const vendor = useSessionState((s) => s.sessions.get(sessionId)?.vendor);
  /*
    Memoized on the two primitives, not rebuilt per render: `TranscriptThread` takes it as a prop and
    a fresh object per render would defeat any memoization downstream of it.
  */
  const seam = useMemo(() => (historySeam ? { vendor } : undefined), [historySeam, vendor]);
  /**
   * One `session.history` page in flight at a time, per panel.
   *
   * The transcript calls `onReachedStart` on **every** scroll event while the reader sits at the
   * top, which is many per second. Without this each one would be a round trip, and the pages would
   * arrive out of order against a cursor that had not moved -- so the same stretch of transcript
   * would be requested repeatedly and the reader would pay for it in latency.
   *
   * A ref rather than state: it gates an event handler and nothing renders from it, so a state
   * write would only be a re-render per scroll.
   */
  const fetchingOlder = useRef(false);
  /**
   * Set when a page failed, and cleared by the card's Retry (or a remount). While set, reaching the
   * top does not ask again: the transcript fires `onReachedStart` on every scroll event, and a
   * failure that is immediate -- no connection, no machine -- would otherwise re-raise the card and
   * log a line many times a second, making Dismiss useless.
   */
  const olderFailed = useRef(false);
  const sessionName = useSessionState((s) => s.sessions.get(sessionId)?.name);
  const loadOlder = useCallback((fromRetry = false) => {
    if (fetchingOlder.current) return;
    if (olderFailed.current && !fromRetry) return;
    fetchingOlder.current = true;
    olderFailed.current = false;
    const what = olderHistoryFailed(sessionName || sessionId);
    void controller
      .loadOlderHistory(sessionId)
      /*
        Said, not swallowed (#750). The failures reachable here are a daemon that predates
        `session.history` (which answers nothing, so this is a timeout), a machine that cannot find
        the transcript, and no connection at all; either way the scrollback stops, and without a
        reason that reads as the conversation having no more history. The card names this session
        and belongs to it alone, so another panel's success cannot take it down.
      */
      .then(
        () => { clearWorkbenchProblem(what); },
        (error: unknown) => {
          olderFailed.current = true;
          reportWorkbenchProblem(what, error, { retry: () => { loadOlderRef.current(true); } });
        },
      )
      .finally(() => {
        fetchingOlder.current = false;
      });
  }, [controller, sessionId, sessionName]);
  /** The retry's handle on the current `loadOlder`, which changes with the session. */
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  // The effective status (#998 §4): an occupied mirror an older daemon still reports `ended` is
  // running, so the panel names the occupant rather than saying the session ended.
  const status = useSessionState((s) => {
    const summary = s.sessions.get(sessionId);
    return summary === undefined ? undefined : rowStatus(summary);
  });
  /**
   * Read-only is a **consequence**, not a category: this conversation is unwritable exactly while a
   * process CADRE does not manage is executing it. A `dead` one is not read-only — typing into it
   * awakens it — which is the whole behaviour change, and why this is no longer "is it a mirror".
   */
  const occupied = useSessionState((s) => s.sessions.get(sessionId)?.state === "occupied");
  const occupant = useSessionState((s) => s.sessions.get(sessionId)?.occupant);
  /** The turn-lock row is an experiment, off out of the box. See {@link SessionState.turnLockExperiment}. */
  const turnLockExperiment = useSessionState((s) => s.turnLockExperiment);
  /**
   * A **subagent's** transcript - the agent's own child, adopted by discovery and linked to the
   * session that started it (`docs/superpowers/specs/2026-09-03-native-subagents-design.md`).
   *
   * Read-only in every mode, and the pane says so rather than offering a composer the daemon would
   * refuse: no vendor lets anything outside the agent send to a running subagent or resume one by
   * its own id (`awaken` answers `subagent-read-only`). What a person can do is steer it from the
   * parent chat, and the note links there. The turn-lock row and the take-over block go with the
   * composer, since all three are ways of writing.
   */
  const parentSessionId = useSessionState((s) => s.sessions.get(sessionId)?.parentSessionId);
  const parentTitle = useSessionState((s) => {
    if (parentSessionId === undefined) return undefined;
    const parent = s.sessions.get(parentSessionId);
    return parent === undefined ? undefined : sessionTitle(parent, s.transcripts);
  });
  const readOnlyChild = parentSessionId !== undefined;
  /**
   * What to say, and what to promise, for each of the two things a *found* signal can be.
   *
   * There is no third "cannot tell" branch any more, and that is the model rather than the copy:
   * `occupied` is only ever derived from a signal that was positively found, so this is never
   * rendering a guess. The sentence it replaced did exactly that — "Something outside CADRE is
   * running this session (codex publishes no live-session registry, so CADRE cannot tell whether one
   * is running). Taking it over stops that process first." — asserting a fact, admitting in
   * parentheses it did not have the fact, and then promising to act on it.
   *
   * Six strings, in the order a reader meets them: `line` over the composer; `says` in its place
   * for an observer, who gets the consequence spelled out because there is no click to explain it;
   * `process` and `caveat` in the dialog; `confirm` on its button; `pending` back on the overlay
   * while the daemon is at work.
   */
  const occupancy: {
    line: string; says: string; process: ReactNode; caveat: string; confirm: string; pending: string;
    /** Present once a graceful stop failed in a way a forced stop can end. See `forceStop`. */
    force?: { line: string; caveat: string; confirm: string; pending: string };
  } =
    occupant?.kind === "process" && occupant.pid !== undefined
      ? (() => {
          // The executable's name beside the pid when the daemon read one (`claude.exe, process
          // 152036`), the pid alone when it did not. Composed once, spliced into every sentence.
          // Native Claude installs use the version as the executable's basename.
          const processName = occupant.processName !== undefined && /^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(occupant.processName)
            ? `${providerLabel(session?.vendor) ?? session?.vendor ?? ""} ${occupant.processName}`.trim()
            : occupant.processName;
          const who = processName === undefined
            ? t("session.sessionPanel.occupantPid", { pid: occupant.pid })
            : t("session.sessionPanel.occupantNamed", { name: processName, pid: occupant.pid });
          return {
          line: t("session.sessionPanel.occupiedLine", { who }),
          says: t("session.sessionPanel.occupiedByPid", { who }),
          // Two keys rather than one with an optional clause spliced in: " in <cwd>" is a
          // prepositional phrase, and where it goes relative to the pid is the language's business.
          // `Trans` so the name, version and pid stand out inside the one translatable sentence.
          process: (
            <Trans
              i18nKey={occupant.cwd === undefined
                ? "session.sessionPanel.takeOverDialogProcess"
                : "session.sessionPanel.takeOverDialogProcessInCwd"}
              values={{ who, cwd: occupant.cwd }}
              components={{ who: <strong className="font-semibold text-foreground" /> }}
            />
          ),
          caveat: t("session.sessionPanel.takeOverPidCaveat", { who }),
          // The bare verb: what it stops is named, emphasised, in the sentence above it.
          confirm: t("session.sessionPanel.takeOverCta"),
          // Says what is being waited *for*, not just that something is happening: this asks a
          // process outside CADRE to stop and waits for it to finish writing, which is seconds
          // during which the only other feedback is silence.
          pending: t("session.sessionPanel.stoppingProcess"),
          force: {
            line: t("session.sessionPanel.forceStopLine", { who }),
            caveat: t("session.sessionPanel.forceStopCaveat", { who }),
            confirm: t("session.sessionPanel.forceStopCta"),
            pending: t("session.sessionPanel.forceStopping"),
          },
          };
        })()
      : {
          // `unnamed`: found, and carrying no pid. "Found" is the word doing the work - this is not
          // the old "cannot tell", and offering to stop a process picked by vendor name could end
          // any of the reader's other sessions. So the confirm is the bare verb and the caveat says
          // nothing will be stopped: the label can never promise more than the sentence claims.
          //
          // `occupant.detail` is **not** rendered. It is the daemon's own English ("a codex
          // process holds this conversation's writer lock, though CADRE cannot see which one"),
          // written for a log line, and it once stood in for the caveat here - so a reader got the
          // same fact twice in two registers, one of them untranslated. The translated sentence
          // says what to do about it, which the detail never did.
          line: t("session.sessionPanel.occupiedLineUnnamed"),
          says: t("session.sessionPanel.occupiedUnnamed"),
          process: t("session.sessionPanel.occupiedUnnamed"),
          caveat: t("session.sessionPanel.takeOverUnnamedCaveat"),
          confirm: t("session.sessionPanel.takeOverCta"),
          pending: t("session.sessionPanel.takingOver"),
        };

  const viewers = useSessionState((s) => s.presence.get(sessionId)) ?? [];
  const connection = useSessionState((s) => s.connection);
  // A command of this session's that did not take effect is rendered by `SendFailureNotice`, which
  // subscribes to the store itself and which the terminal view shares. Kept out of the transcript
  // deliberately: it is not something the agent said, and a synthetic transcript line would be
  // indistinguishable from one after a reload.
  // The id the daemon knows this client by, so presence, the turn lock and the transcript all
  // agree on who "I" am. In a relay context that is the server identity, not the per-install local
  // id - which is what `client.hello` announces there, and what a shared session stamps a turn
  // with. It collapses to the local id whenever there is no server.
  const userId = useSessionState(selectViewerUserId);
  // Read here rather than inside the transcript, which imports no store on purpose. See
  // `TranscriptRuntimeProvider`'s `logLevel` prop.
  const logLevel = useSessionState((s) => s.logLevel);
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
  // On the machine this GUI runs on, whoever is driving it — see `ViewerIdentity.ownsLocalInstallTurns`.
  const onThisMachine =
    session !== undefined &&
    localMachineId !== undefined &&
    session.machineId.toLowerCase() === localMachineId.toLowerCase();
  const typedHere = onThisMachine && session.tracked !== true;
  // Still read after the `Viewing:` strip went to the header: this is *my* role, and it decides
  // what this pane will let me do rather than what it prints about anybody else.
  const isObserver =
    (viewers.find((v) => v.userId === userId)?.role ?? "collaborator") === "observer";
  /**
   * Whether the relay is down **and this conversation is out of reach because of it**.
   *
   * The second half is the point. During an outage the fan-out still dials the box the reader is
   * sitting at, over loopback, so a session on *that* machine is as live as ever — refusing it
   * would take away the one thing still working, on the surface where the reader would most notice.
   *
   * Compared case-insensitively, exactly as `typedHere` above compares the same two values: machine
   * ids are folded when they become `cadre://` authorities, so a case difference would make the
   * relay look down for one row and up for its neighbour.
   */
  const relayOffline = useRelayOffline();
  const boundLocalMachineId = useSessionState(selectBoundLocalMachineId);
  const reachableLocally =
    boundLocalMachineId !== undefined
    && session?.machineId.toLowerCase() === boundLocalMachineId.toLowerCase();
  /**
   * Whether to offer the stop at all — the same three refusals `ops.rs::interrupt` makes, asked
   * before the command is sent rather than after. An observer is read-only, an occupied session
   * belongs to a process CADRE does not manage, and a session that is not running has no turn.
   */
  const providerOff = useSessionState((s) => {
    const row = s.sessions.get(sessionId);
    return providerPluginOff(row ? s.machines.get(row.machineId) : undefined, row?.vendor);
  });
  const canStop = !providerOff && !isObserver && !occupied && status === "running";
  const turn = useSessionState((s) => s.turns.get(sessionId));
  const holder = turn?.holder ?? null;
  const iHoldIt = holder?.userId === userId;
  const holderText = holder
    ? (iHoldIt
        ? t("session.sessionPanel.holderIsYou")
        : t("session.sessionPanel.holderIsOther", { name: holder.name }))
    : "";
  /** True while this reader is the one the keyboard was taken from. */
  const tookFromMe = turn?.takenFrom !== undefined && turn.takenFrom.userId === userId;
  /** Confirmation state for the one take-over that interrupts a person rather than ending a process. */
  const [takingLease, setTakingLease] = useState(false);
  /** Confirmation state for the take-over that ends a process: the dialog is open. */
  const [confirmingTakeover, setConfirmingTakeover] = useState(false);
  /**
   * **A command that has been sent and not yet answered**, so a second click cannot send it again.
   *
   * Measured: double-clicking "Take over (stops that process)" put **two** `session.takeover` on the
   * wire, and double-clicking "Take the keyboard" two `turn.acquire`. Nothing on screen changed in
   * between, because nothing here changes until the daemon answers - and for a takeover that answer
   * is on the far side of stopping an external process, i.e. seconds of silence. Clicking again is
   * the ordinary human response to that, not a freak one.
   *
   * The second send is not merely noise. `manager.ts` guards re-entrant `awaken`, but `liveness.stop()`
   * runs *before* that guard - so the second attempt can come back as a refusal for work that
   * actually succeeded, and the reader is told their takeover failed while it is busy working.
   *
   * One state for both take-over buttons on purpose: the view bar's and the transcript's send the
   * same `session.takeover` and can be on screen together, so guarding them separately would guard
   * neither. This is the same shape as `PermissionPrompt`'s `sentFor` - a local "sent", which
   * disables *and* acknowledges, because a button that goes quiet is indistinguishable from one that
   * did nothing.
   */
  const [sentCommand, setSentCommand] = useState<"takeover" | "keyboard" | undefined>(undefined);
  /**
   * The take-over stop this session has in flight, or the forceable failure of the last one -
   * from the store, so every pane showing this session agrees and only one stop is sent at a time.
   */
  const takeoverStop = useSessionState((s) => s.takeoverStops.get(sessionId));
  const stopPending = occupied && takeoverStop?.pending !== undefined;
  const takeoverSent = sentCommand === "takeover" || stopPending;
  /**
   * Offer "Force stop" once a graceful stop came back `stopFailed` - on Windows, the first and only
   * answer a graceful stop can get - and only where the occupant has a pid the strings can name.
   */
  const forceStop = occupied && !stopPending && takeoverStop?.forceable !== undefined ? occupancy.force : undefined;
  const pendingLine = takeoverStop?.pending?.kill === true && occupancy.force !== undefined
    ? occupancy.force.pending
    : occupancy.pending;
  const keyboardSent = sentCommand === "keyboard";
  /**
   * Cleared by the outcome, whichever way it goes - the process is no longer holding the
   * conversation, or the keyboard changed hands - and otherwise by {@link COMMAND_ACK_MS}, so a
   * refusal cannot leave the control that would retry it disabled forever.
   *
   * The take-over dialog closes on the same edges, because its question is about *this* occupancy.
   * The `occupied` arm unmounts it when the process exits, but unmounting does not clear the state
   * behind it - so without this, the next process to occupy the conversation would find the dialog
   * already open over a pane the reader has not clicked.
   */
  useEffect(() => {
    setSentCommand(undefined);
    setConfirmingTakeover(false);
  }, [sessionId, occupied, holder?.userId, status]);
  useEffect(() => {
    if (sentCommand === undefined) return undefined;
    const timer = setTimeout(() => setSentCommand(undefined), COMMAND_ACK_MS);
    return () => clearTimeout(timer);
  }, [sentCommand]);
  /** Where the take-over confirmation hands focus back to when its own button has gone. */
  const keyboardRow = useRef<HTMLDivElement>(null);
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
   * Whether *this* reader may put this conversation in a terminal, which is the same question as
   * "does clicking Terminal do something".
   *
   * `mode !== undefined` does not stand in for "this daemon reports how sessions run" on its own:
   * with `mirror` gone from `SessionMode`, a conversation nothing of ours executes simply has no
   * mode. So the mode is read **only where it means something** — while the session is `alive` —
   * and `undefined` there keeps its single original meaning, a daemon that predates the split.
   *
   * **`dead` is allowed now, and that is the user-visible change.** It used to require `alive`, so a
   * conversation nothing was running offered no way into a terminal at all — while the note beside
   * it said "opening a terminal resumes it here, in place", promising something no control on the
   * pane could do. The daemon has always been able to: `doRebind` awakens a `dead` discovered
   * conversation *into the mode asked for* rather than refusing. So the client asks.
   *
   * `occupied` is the one state that still does not qualify, and it is not an oversight — see
   * {@link terminalNote}. Stopping somebody else's process is not a view change.
   *
   * A summary with no `state` at all is a daemon that predates the split, and qualifies as neither:
   * an unknown state must not be read as the permissive one.
   */
  const alive = session?.state === "alive";
  const dead = session?.state === "dead";
  /**
   * The one `dead` conversation nothing can bring back — and the reason it is asked *here* rather
   * than left to the daemon.
   *
   * **CADRE does not resume ACP conversations at all**, whichever way they started:
   * `cadre-acp/src/interop.rs`'s `LOAD_SESSION` says the driver never calls `session/load` even when
   * the agent advertises the capability, and its only route into a conversation is `session/new`. So
   * a live composer here would take a message, and the daemon would answer it in one of two ways
   * depending on an origin the reader cannot see: a *discovered* conversation is refused by name
   * (`ops.rs`, `takeover_refusal` behind the `Origin::Discovered` gate — a refusal in the
   * scrollback, which is the "learning it from an error" shape #251 was about), and a *spawned* one
   * passes that gate and comes back as a **brand-new conversation with none of the history**,
   * silently. The second is the worse of the two by far, and it is the one an origin-shaped
   * condition here would have let through.
   *
   * So the condition is the vendor alone. `takeoverRefusal` rather than a vendor literal, so a
   * second ACP vendor inherits the answer instead of quietly reaching the resume path — the same
   * derivation the daemon keys its own refusal on.
   *
   * `tracked` is deliberately **not** read. It was, as a stand-in for the daemon's origin gate, and
   * that was wrong twice over: it made the sentence depend on an axis the limitation does not depend
   * on, and reading an `.optional()` field's absence as a claim is the thing its own doc-comment
   * forbids.
   */
  const adoptionRefused = dead && session !== undefined && takeoverRefusal(session.vendor) !== undefined;
  const canRebind = !providerOff && !isObserver && status === "running" && (alive ? session?.mode !== undefined : dead);
  /**
   * Is a turn in flight - the one state the daemon refuses an in-place model change in (§4.2 makes a
   * rebind require an idle conversation).
   *
   * Memoized here rather than computed in the render, unlike the Esc handler below which computes it
   * on the keypress: this one is read on every render, so the memo on the array identity
   * `insertBySeq` guarantees is what keeps a per-token render from re-scanning the turn.
   */
  const activity = useMemo(() => sessionActivity(events), [events]);
  const turnRunning = activity.kind === "running";
  /**
   * Whether `activity.kind === "idle"` is a fact or an absence.
   *
   * A mirrored conversation publishes no `state_update` at all — a re-read transcript is not a
   * running session, and the daemon's lifecycle is deliberately never fed one — so its newest round
   * reads "idle" there whatever the occupant's process is doing. The header must not infer
   * `cancelled` from that silence, which is what it did: a human's live Claude session, nine tool
   * uses into a round, read "cooked for 8m 6s, 9 tool uses, cancelled" with its work folded away.
   * `dead` counts as known, because a process that is gone has stopped whatever it was doing.
   */
  const roundSettled = useMemo(() => dead || lifecycleKnown(events), [dead, events]);
  /**
   * Is the newest round still open — which is a wider question than `turnRunning`, and the one the
   * round header asks. A turn blocked on a permission request has not ended: the agent is waiting on
   * a person, and a header that read "cancelled" over the very prompt asking them was the same
   * defect as the mirror case above, from a different edge.
   *
   * **An unsettled round on a live session is open.** Fixing the *word* for the mirror case above
   * left the *fold* and the *clock* wrong: with `running` false the round still collapsed to its
   * last block and the header still read "cooked for 8m 6s", frozen, while the occupant's `claude`
   * worked on — so a person watching a terminal session in CADRE saw one tool call at a time and a
   * stopwatch that never moved. The transcript's silence is not evidence the round ended; the one
   * thing that is evidence is the process going away, which `dead` says (a mirror flips to `ended`
   * after `DEFAULT_IDLE` without a write). Until then the honest rendering is the live one: every
   * step shown, the clock ticking. A round that in fact finished on a still-live mirror reads as
   * running for at most that idle horizon, which is the price of never folding live work away.
   *
   * `dead` closes it whatever the last edge said: a process that is gone is waiting on nobody, and a
   * turn whose last word was `requires_action` before it died would otherwise hold the header open
   * for good.
   */
  const roundOpen = !dead && (activity.kind !== "idle" || !roundSettled);
  /**
   * What is waiting to be sent to this session's agent.
   *
   * A stable empty array for the common case, so a session with nothing queued does not hand
   * `QueueStrip` a new `[]` per render and defeat its memo.
   */
  const queued = useSessionState((s) => s.queues.get(sessionId)) ?? NO_QUEUE;
  // #1443: whether this session's agent can take a message mid-turn as a steer.
  const steerable = useSessionState((s) => s.steerable.has(sessionId));
  /**
   * Can a terminal exist for this session at all — which is not a state of the session and not a
   * question this pane used to ask.
   *
   * There is no Codex PTY adapter, so a Codex conversation cannot be awakened into a terminal or
   * rebound into one; the liveness design §7 lists it as a per-vendor difference that "must be
   * reported, not hidden". It was hidden here: this pane offered `Terminal` for a Codex session
   * exactly as it does for a Claude one, and the *only* statement of the limitation arrived
   * afterwards as a daemon refusal — in the chat transcript, which is the tab the reader has just
   * left. What they see is a terminal pane saying "Waiting for the terminal…" for a terminal that is
   * never coming, which reads as a bug in CADRE rather than as a boundary of it.
   *
   * **Asked through `terminalAvailability`, the same derivation the spawn surface uses**, rather
   * than by hard-coding the vendor here. That matters in both directions. The machine's advertised
   * `adapters` **win when it has advertised**: a daemon that registers a PTY adapter for a vendor
   * this client's constant does not know about still gets its terminal, so a static table cannot
   * make a real capability unreachable. And when a daemon has advertised and has no PTY adapter —
   * `node-pty` failed to load there — that is caught here too, where it used to be a daemon refusal
   * arriving after the click. Absent `adapters` is "not advertised", never "none", and falls back to
   * the vendor constant, which is what this client assumed before the field existed.
   *
   * The whole roster row is read, not its `adapters`: "advertised no PTY adapter" and "cannot launch
   * the CLI at all" produce the same empty advertisement, and only `capabilities`/`unavailable` say
   * which of them happened. Reading one field is how this sentence came to name `node-pty` at people
   * whose real problem was an uninstalled CLI.
   */
  const machine = useSessionState(
    useShallow((s) => (session === undefined ? undefined : s.machines.get(session.machineId))),
  );
  /**
   * Who typed the turns a transcript does not attribute, and whether that is the reader.
   *
   * A mirrored session records no author at all -- the vendor transcript files carry none -- and the
   * answer comes from the *host* rather than from the message: those turns were typed at that
   * machine's keyboard, and CADRE sharing is relay-level (a grantee is given `fs.*` and session
   * access, never a shell), so nobody but the machine's owner can have typed them.
   * `MachineInfo.ownerUserId`/`ownerName` is the roster row read just above.
   *
   * # Two things this fixes, and they are separate
   *
   * **`typedHere` was too narrow.** It matches the machine this GUI is connected to directly, which
   * is the only machine a client with no relay has -- but a second machine you own, reached over one
   * (§5 fan-out), is just as much yours, and every unattributed turn on it was drawn as a stranger's.
   * Ownership answers that without a new request, because the roster already carries it.
   *
   * **A turn that is not the reader's now has a name.** It used to have only the boolean, and the
   * label rendered its false branch as "Another person" -- a claim about a third party derived from
   * a flag that only ever meant "not established as yours".
   *
   * # Why the name is withheld exactly when `ownsUnattributed` holds
   *
   * That is the condition under which the label says `You`, and printing the reader's own display
   * name there would be a different change to a different rule. Outside it the owner's name goes
   * through even when the owner *is* the reader -- an unattributed turn in a session CADRE has since
   * taken over is one they typed before the takeover, and their name is a better heading for it than
   * a role noun. See `humanSpeaker` for why `you` is the narrower answer.
   */
  // "Send now" presses on the queue strip, so the transcript scrolls to the end as for a composer send.
  const [queueFlushes, setQueueFlushes] = useState(0);
  const openNewChat = useOpenNewChat();
  // No relay, so no other people: every human turn here is the reader's ("You").
  const localContext = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind === "local");
  const ownerUserId = machine?.ownerUserId;
  const ownedByReader = ownerUserId !== undefined && userId !== undefined && ownerUserId === userId;
  const ownsUnattributed =
    session !== undefined && session.tracked !== true && (typedHere || ownedByReader);
  // The roster's name for the owner, else one this relay has already told us (presence, a fetched
  // workspace roster): a known name must not be dropped for "Unknown user".
  const knownOwnerName = useSessionState((s) => (ownerUserId === undefined ? undefined : s.knownUsers.get(ownerUserId)?.name));
  const unattributedAuthor =
    ownerUserId === undefined || ownsUnattributed
      ? undefined
      : { userId: ownerUserId, name: machine?.ownerName || knownOwnerName };
  const terminal = session === undefined
    ? { supported: true }
    : terminalAvailability(machine, session.vendor);
  const canEnterPty = canRebind && !isPty && terminal.supported;
  /**
   * What to say when a running conversation offers no way into a terminal - and what to do about it.
   *
   * **The `occupied` arm is the one that matters, and it is the whole distinction this pane draws.**
   * Switching to the terminal is otherwise silent and automatic: a `dead` conversation is awakened
   * into one and an `alive` one is rebound into one, both of which are things done to CADRE's own
   * process or to no process at all. A conversation some *other* `claude`/`codex` is holding is not
   * like that — taking it over stops that process, which is somebody's work, and no view change may
   * do that on a click. So that case keeps a named button and the sentence that qualifies it, which
   * is precisely what the retired "Run this agent in a terminal?" dialog was doing indiscriminately
   * for all three.
   *
   * **Ordered so the arm nobody can change comes first, and the order is the claim** - with one
   * exception, `occupied`, which is above it and did not used to be.
   *
   * `terminal.supported === false` outranks the role and the daemon, because it is the only reason
   * here that holds whatever anyone does. Told to an observer, "only a collaborator can run this in a
   * terminal" is *false* - no collaborator can either - and it sends them to ask for a role that will
   * not help. Same for "this daemon does not report how the session runs": a daemon that reports it
   * perfectly still offers no terminal. **It no longer says anything here**, which is the change
   * below and not a loosening of the order: the arm still outranks the two under it, and what it
   * resolves to is `undefined` because `SessionModeBadge` answers it beside the title instead.
   *
   * **What left this bar, and why.** `terminal.supported === false` was, since D9, *every* chat
   * session's arm - so the pane opened with a four-line paragraph about a Preview gate above every
   * transcript, saying something that never changes and that the reader did not ask. That paragraph
   * is now inside the mode badge on the title row, one click away, together with the mode's name and
   * what the mode is; see {@link SessionModeBadge}, which keeps the three-way `cli-missing` /
   * `no-pty-adapter` / gated split intact rather than flattening it on the way. Nothing is left in
   * this bar for the unsupported case, because a note saying "see the badge" is a third statement of
   * a fact that already has two homes.
   *
   * **The `occupied` arm keeps its sentence and loses the appended gate clause.** It used to say the
   * occupancy and then the gate, so that a reader was not invited to take over for a terminal they
   * would not get. The gate half moved with the rest of it; the occupancy half cannot, because this
   * note is the only place the pane names *which process* it would stop, and it sits beside the
   * button that stops it. Two controls send `session.takeover` deliberately (this one and the named
   * button above the composer, guarded together because they are one command).
   *
   * Below the unsupported arm, an observer is told about their role rather than about takeover,
   * because takeover is refused for observers too ("observer role is read-only") and pointing them
   * at it would be an invitation to be refused.
   *
   * **The `occupied` arm above says the same thing now, and used to be the hole** (issue #251). It
   * ordered ahead of the observer arm, so an observer reading an occupied session was handed the one
   * control that seizes it - and the daemon refuses that, in the take-over path itself
   * (`crates/cadre-daemon/src/ops.rs`, `refuse_observer` inside `takeover`), so the click bought
   * them nothing but a refusal in the transcript. The order is unchanged, because occupancy really
   * is the more specific fact; what changed is that the arm reads the role instead of assuming a
   * collaborator. See {@link OBSERVER_NO_TAKEOVER}.
   *
   * Nothing is said about an ended session or one already in a terminal: the first is already
   * explained by the composer, and the second has the switch.
   */
  // The provider label stays untranslated - "Claude" and "Codex" are product names in every language.
  // Only the anonymous fallback, which is a description rather than a name, goes through a key.
  const vendorName = providerLabel(session?.vendor) ?? session?.vendor ?? t("session.sessionPanel.vendorFallback");
  /**
   * Whether this reader may write to this conversation, and the sentence that stands in when they
   * may not. One derivation, read by the field, the send gate and the model picker, so the three can
   * never disagree about it — see {@link composerReason}.
   */
  /**
   * The question card's state, on the same terms and memoized on the same key.
   *
   * A second pass over the transcript rather than a merged one, because the two surfaces answer
   * different questions and share only their retirement event. Merging them would put an
   * `agent_question`'s options on the type the permission bar renders, which is how one surface
   * ends up drawing the other's controls.
   */
  const question = useMemo(() => agentQuestionState(events), [events]);
  const composerBlock = (providerOff ? t("machine.providers.pluginOff", { vendor: vendorName }) : undefined) ?? composerReason({
    state: session?.state,
    adoptionRefused,
    isObserver,
    vendorName,
    relayOffline: relayOffline && !reachableLocally,
  }) ?? (session?.suspension === undefined ? undefined : t(session.suspension.reason === "rewound" ? "session.rewind.suspended" : "session.providerFork.suspended"));
  /**
   * **May this viewer write to this session at all** — a fact about their role and the session's
   * state, and deliberately *not* about whether a question happens to be open right now.
   *
   * An open question was briefly folded into `composerReason`, which reads naturally and was
   * wrong in a way a screenshot cannot show: `writable` gates the question card's own controls,
   * so a pending question disabled the card that exists to answer it and the session had no way
   * out at all. The composer's inertness is a *display* concern and is composed below; this stays
   * the permission question it has always been.
   */
  const writable = composerBlock === undefined;
  /**
   * What the composer says about itself. The question's note wins while one is open, because it is
   * the only one of these a reader can act on from where they are standing — the others describe
   * what the session *is*.
   */
  const composerNote = !providerOff && question.blocking
    ? translate("session.question.composerBlocked")
    : composerBlock;
  /*
    Three sentences for three reasons - a gated mode, a machine that cannot launch the CLI, and a
    machine that can but advertises no PTY adapter - **are still drawn, and are drawn by
    `SessionModeBadge` beside the session title** rather than here. `terminalUnavailableSentence`
    holds the split; this pane no longer composes one, because since D9 the gated arm was every chat
    session's arm and the paragraph became a standing banner over every transcript.
  */
  const terminalNote: { why: string; takeover: boolean } | undefined =
    status !== "running" || isPty || canEnterPty
      ? undefined
      : occupied
        // **Said once, at the composer, and not here.** This arm used to name the process and
        // offer the take-over on the title row *as well as* above the composer, on the argument
        // that a reader hunting for a terminal would not read a button at the bottom as the way
        // there. Measured on a real occupied session, what that produced was the same sentence and
        // the same button twice on one screen, a few hundred pixels apart - and two copies of "this
        // asks pid 80648 to stop" read as two different warnings rather than one repeated. The
        // composer block is where a reader looks for "why can I not type here", so it keeps the
        // whole explanation; the badge beside the title still answers the terminal question.
        ? undefined
        : !terminal.supported
          // The badge says which of the three reasons it is, beside the title.
          ? undefined
          : isObserver
            ? { why: t("session.sessionPanel.terminalObserverOnly"), takeover: false }
            : { why: t("session.sessionPanel.terminalUnknownMode"), takeover: false };
  /** Ties the take-over button to the sentence that qualifies it. Per pane, so two panes never collide. */
  const noteId = `terminal-unavailable-${sessionId}`;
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
  // `canEnterPty` is in this condition, and it is what turns the switch into the way *in*. The
  // terminal used to be listed only once the binding already was one, so reaching it went through a
  // separate "Run in a terminal…" button and its confirmation - two controls for one destination.
  if (isPty || canEnterPty || kind === "terminal") viewKinds.push("terminal");
  if (canDiff || kind === "diff") viewKinds.push("diff");

  /**
   * Switching the view, and the one thing that has to happen first.
   *
   * Asking for the terminal on a conversation that is not in one **is** the consent: `enterPtyMode`
   * sends `session.rebind { acceptTier: "T1" }`, and the daemon still computes the real tier and
   * refuses anything above what was consented to. What changed is where the consent is taken, not
   * whether it is enforced - nothing here weakens the daemon-side check, and a client that had not
   * asked for a terminal would still have no business sending T1.
   *
   * The rebind and the view switch are independent: the terminal view opens straight away and waits
   * for its snapshot, and it is the surface that shows the daemon's refusal if the rebind is
   * declined. A view that waited for the round trip would look frozen for the second or two a
   * restart takes.
   */
  // eslint-disable-next-line react-hooks/exhaustive-deps -- rebuilt each render, so `submit`'s useCallback below is too; a handler, so that costs nothing observable
  const openView = (next: SessionViewKind): void => {
    // `kind !== "terminal"` is what stops a second restart. The pane switches to the terminal view
    // at once while the rebind is still in flight, so for the second or two the restart takes the
    // summary still says `sdk` and `canEnterPty` is still true - and the current entry stays
    // clickable on purpose (a disabled control leaves the tab order). Without this, an impatient
    // second click on `Terminal` would tear the agent down and start it again.
    if (next === "terminal" && kind !== "terminal" && canEnterPty) controller.enterPtyMode(sessionId);
    onOpenView?.(next);
  };

  /**
   * The permission bar's state, in one pass and memoized on the transcript's identity.
   *
   * This was five scans of the whole event array inline here, re-run on every render of the pane -
   * and the pane re-renders on every event of its own session *and* on every portal mutation
   * anywhere in the window, so the cost was O(events) x 5 for a derivation that only changes when
   * the transcript does. `transcripts` hands out a new array exactly when it changes
   * (`insertBySeq` copies rather than pushing), which is what makes the identity a sound key.
   *
   * The rules themselves are unchanged and now testable: see `permissionBar.ts`.
   */
  const { pending, requestId, tool, resolution, withdrawal } = useMemo(
    () => permissionBarState(events),
    [events],
  );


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
  /**
   * Why the last thing the composer tried did not happen, held here because nothing else can hold it.
   *
   * Two writers now. The **attachment adapter** is one: the library gives it nowhere to throw to —
   * paste, drop and the paperclip each swallow whatever `addAttachment` throws, and a rejected send
   * surfaces as an unhandled rejection above the click — so the report travels by callback, from the
   * adapter through this state to the composer's `problem` prop.
   *
   * The **`/` command dispatch** is the other, and shares the slot rather than adding a second line
   * under the field. Both answer one question — "why did what I just did not work?" — and they
   * cannot be true at once: a line beginning with a CADRE command never reaches the send that would
   * have carried an attachment.
   */
  const [composerProblem, setComposerProblemState] = useState<string | undefined>(undefined);
  const composerProblemGeneration = useRef(0);
  const setComposerProblem = useCallback((problem: string | undefined) => {
    composerProblemGeneration.current += 1;
    setComposerProblemState(problem);
  }, []);
  useEffect(() => () => { composerProblemGeneration.current += 1; }, [sessionId]);
  /**
   * What this session's `/` menu may offer — the daemon's word, empty until it has given one.
   *
   * Empty is the honest default and not a placeholder: a daemon that predates `session.commands`
   * sends none, so nothing is offered and every line typed reaches the vendor as text, which is
   * what this composer did before the menu existed.
   */
  const slashCommands = useSessionState((s) => s.commands.get(sessionId)) ?? EMPTY_COMMANDS;
  /**
   * What `/model ` may complete to: the same roster the composer's model picker draws, read through
   * the same hook, so the two can never offer different ids for one session.
   */
  const advertisedModels = useAvailableModels(session?.machineId ?? "", session?.vendor);
  const modelChoices = useMemo(
    () => advertisedModels.map((option) => ({ id: option.id, label: option.label })),
    [advertisedModels],
  );
  /**
   * Bumped by a bare `/model`, to open the picker that is already on the composer's footer row.
   *
   * A counter rather than a boolean: two bare `/model`s in a row are two requests, and a flag left
   * true by the first would make the second open nothing.
   */
  const [modelPickerRequest, setModelPickerRequest] = useState(0);
  // Stable across renders so the runtime adapter (and with it assistant-ui's conversion cache)
  // is not rebuilt on every store update.
  /**
   * People named from the `@` picker for the message currently being written.
   *
   * Identities only. Where each token *sits* is resolved from the final text at send time
   * (`mentionDraft.ts`), because assistant-ui owns the textarea and a span recorded now would point
   * at different words after any edit.
   *
   * Cleared on send, so the next message starts with nobody named. A person whose token the writer
   * deleted simply is not found, which is the edit having the last word.
   */
  const [picked, setPicked] = useState<PickedUser[]>([]);
  const mentionCandidates = useMentionCandidates(sessionId);
  /*
    The relay that minted these user ids, stamped onto a mention when one is made.

    Read here rather than in `useMentionCandidates` because it is a fact about the *message* -- which
    namespace its `userId`s belong to -- and not about who is offerable. `undefined` for a direct
    daemon connection, and that absence is meaningful: `resolveMention` reads both-absent as a match
    and a daemon-local id seen through a relay as foreign.
  */
  const relayUrl = useSessionState(
    (s) => s.servers.find((server) => server.serverId === s.active.contextId)?.relayUrl,
  );

  /** Whether this pane can show a diff at all — the same test the view switch offers one by. */
  const canOpenDiff = viewKinds.includes("diff") && onOpenView !== undefined;

  /**
   * Why a command CADRE implements cannot run **in this pane**, as opposed to on this vendor.
   *
   * The daemon's advertisement answers the vendor question — it knows `can_set_model` and nothing
   * about worktrees or which pane a session is drawn in. This answers the rest, and it is
   * deliberately **one function read by both the menu and the dispatch**: an independent review
   * found them disagreeing, with `/review` offered as an ordinary command on a session with no
   * worktree and then refused the moment it was sent. A row that looks available and is not is the
   * same defect as a completion Enter will not perform, arriving from the other end.
   */
  const localRefusal = useCallback(
    (name: string): string | undefined => {
      const unavailable = (name === "review" && session?.worktreeId === undefined)
        || (name === "diff" && !canOpenDiff);
      return unavailable ? t("session.commands.refusedOnSend", { name }) : undefined;
    },
    [session?.worktreeId, canOpenDiff, t],
  );

  /**
   * Run a CADRE command, or say why it did not run.
   *
   * **The single place a command takes effect.** Choosing a row from the `/` menu only writes text,
   * because a reader can type the whole line by hand and never open the menu — so understanding the
   * string twice is how the two readings come to disagree.
   *
   * The state changes go to the daemon and the surfaces are opened here, which is the split the
   * design draws: `cadred` cannot open a pane, and `cadre` on a terminal would print where this
   * switches a view. Same command, same grammar, same availability; different rendering.
   */
  const runCommand = useCallback(
    (intent: SlashIntent): void => {
      const operation = ++composerProblemGeneration.current;
      const refuse = (name: string): void =>
        setComposerProblem(t("session.commands.refusedOnSend", { name }));
      switch (intent.kind) {
        case "compact":
          void controller.contextControl(sessionId, "compact").then(
            () => { if (operation === composerProblemGeneration.current) setComposerProblem(t("session.contextControls.requested")); },
            (error: unknown) => { if (operation === composerProblemGeneration.current) setComposerProblem(error instanceof Error ? error.message : String(error)); },
          );
          return;
        case "model":
          controller.setModel(sessionId, intent.id);
          return;
        case "openModelPicker":
          // A counter rather than a boolean: two bare `/model`s in a row are two requests, and a
          // flag already true the second time would open nothing.
          setModelPickerRequest((n) => n + 1);
          return;
        case "goal":
          controller.setGoal(sessionId, intent.objective);
          return;
        case "goalStatus":
          controller.setGoalStatus(sessionId, intent.status);
          return;
        case "loop":
          controller.setLoop(sessionId, intent.prompt, intent.schedule);
          return;
        case "loopStatus":
          controller.setLoopStatus(sessionId, intent.status);
          return;
        case "surface": {
          /*
            **The same predicate the menu greys the row with.** Reading it here rather than
            re-deciding is what keeps the two ends in step: a row shown as available and then
            refused on send is the mirror image of a completion Enter will not perform.
          */
          const why = localRefusal(intent.surface);
          if (why !== undefined) {
            setComposerProblem(why);
            return;
          }
          if (intent.surface === "mcp") {
            void openMcpPane();
            return;
          }
          if (intent.surface === "review") {
            // Guarded above, and re-checked because the type is `string | undefined` and sending
            // `worktree.openReview` with nothing to name is an error nobody asked for.
            if (session?.worktreeId === undefined) return refuse("review");
            controller.openReview(session.worktreeId);
            return;
          }
          openView("diff");
          return;
        }
        case "refused":
          return refuse(intent.name);
        case "unsupported":
          setComposerProblem(t("session.commands.unsupported", { name: intent.name }));
          return;
        case "needsArgument":
          setComposerProblem(t("session.commands.needsArgument", { name: intent.name }));
          return;
        case "needsInterval":
          setComposerProblem(t("session.commands.needsInterval", { name: intent.name }));
          return;
        case "tooLong":
          setComposerProblem(t("session.commands.tooLong", { limit: intent.limit }));
          return;
        default:
          return;
      }
    },
    // `localRefusal` carries the pane's own conditions, so `viewKinds` — a fresh array every
    // render — is not a dependency here and cannot rebuild this on every store notification.
    [controller, sessionId, session?.worktreeId, localRefusal, openView, t, setComposerProblem],
  );

  const storeApi = useStoreApi();
  const messageCoinsIdentity = useMemo<PluginIdentity | undefined>(() => session?.machineId === undefined || session.cwd === undefined ? undefined : ({ machineId: session.machineId, sessionId, workspacePath: session.cwd, contextId, pluginId: "cadre.gear-zero-assets", contributionId: "cadre.gear-zero-assets.editor", instanceId: `composer-${sessionId}` }), [session?.machineId, session?.cwd, sessionId, contextId]);
  const ordinaryMessageSend = useCallback((text: string) => controller.sendInput(sessionId, text), [controller, sessionId]);
  const isForkDraft = useSessionState(state => Object.values(state.forkDrafts).some(draft => draft.sessionId === sessionId));
  const messageOptions = useCallback(() => { const state = storeApi.getState(), effort = effortForMessage(state, sessionId)?.send, replyLanguage = replyLanguageForMessage(state.replyLanguage, state.locale, hostLanguageTags()); return { steer: state.steerable.has(sessionId), ...(effort === undefined ? {} : { effort }), ...(replyLanguage === undefined ? {} : { replyLanguage }) }; }, [storeApi, sessionId]);
  const messageCoins = useGearZeroMessageCoins({ identity: messageCoinsIdentity, available: (localContext || reachableLocally) && !isPty && !isForkDraft && !!machine?.plugins?.some(plugin => plugin.manifest.id === "cadre.gear-zero-assets" && plugin.enabled), disabled: !writable, ordinary: ordinaryMessageSend, messageOptions });
  const sendWithMessageCoins = messageCoins.send;
  const sendInput = useCallback(
    (text: string, reviewable = true) => {
      // A message that went out retires the failure that was holding it back. The adapter clears
      // this too, on the next accepted file, but someone who gave up on the attachment and sent the
      // text by itself never reaches that path and should not be left with the red line.
      setComposerProblem(undefined);
      /*
        **Before anything else, and it returns rather than falling through.** A CADRE command is
        never handed to the agent as text: `/goal` forwarded would start the vendor's own
        continuation engine beside CADRE's, which is the two-engines failure the goal/loop design
        §11 exists to prevent.

        `slashCommands` is the daemon's advertisement, so a session that advertises nothing parses
        nothing and every line travels as text — exactly what a daemon predating this event
        produces.
      */
      const intent = parseSlashInput(text, slashCommands);
      if (intent !== undefined) {
        runCommand(intent);
        return;
      }
      const mentions = resolveDraftMentions(text, picked);
      if (!reviewable || mentions.length > 0 || !sendWithMessageCoins(text)) controller.sendInput(sessionId, text, mentions);
      setPicked([]);
    },
    [controller, sessionId, picked, slashCommands, runCommand, sendWithMessageCoins],
  );

  const attachMachineId = session?.machineId;
  const attachCwd = session?.cwd;
  const attachPathStyle = machine?.pathStyle;
  /**
   * Somewhere for a pasted screenshot to land.
   *
   * `undefined` for a session this pane cannot place - no machine row, or a daemon that reported no
   * working directory - and that absence is the feature switch rather than a special case:
   * `capabilities.attachments` is exactly `!!adapters.attachments`, so the composer degrades to
   * today's text-only one instead of offering a paperclip that could only fail.
   *
   * Keyed on the three strings and not on `session`, which is a fresh row on every status update.
   * Rebuilding the adapter would throw away the staging directory it has already prepared and reset
   * the counter that keeps two files pasted within the same second from colliding.
   */
  const attachments = useMemo(
    () =>
      attachMachineId === undefined || attachCwd === undefined || !placeable(attachCwd)
        ? undefined
        : createStagingAttachmentAdapter({
            machineId: attachMachineId,
            cwd: attachCwd,
            pathStyle: attachPathStyle,
            // Wrapped rather than handed over by reference: these are methods on the controller
            // object, and a bare `controller.writeFile` would be a hostage to the day one of them
            // starts reading `this`.
            makeDir: (id, path) => controller.makeDir(id, path),
            writeFile: (id, path, bytes, opts) => controller.writeFile(id, path, bytes, opts),
            onProblem: setComposerProblem,
          }),
    [attachMachineId, attachCwd, attachPathStyle, controller, setComposerProblem],
  );
  useEffect(() => {
    if (!known) return;
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId, known]);

  /*
    The Summary card's state (#1031), measured on this panel's own root through a callback ref, so a
    panel that first renders one of the early returns below and only later the chat still gets
    measured. Only the chat view attaches the ref: a terminal or diff tab has no card, and does not
    count as a chat panel on screen.
  */
  const [panelElement, setPanelElement] = useState<HTMLDivElement | null>(null);
  /**
   * A drafted message left for this conversation's composer - a subagent tab's "Ask the parent"
   * (#999). Put in the field the way typing would, then cleared; **never sent**: the writer edits it
   * and presses Send, or does not. Waits while this reader cannot write here, so a draft is not
   * painted into a field whose send path would never take it.
   */
  const composerSeed = useSessionState((s) => s.composerSeeds.get(sessionId));
  useEffect(() => {
    if (composerSeed === undefined || panelElement === null || !writable || readOnlyChild) return;
    const attempt = (): boolean => {
      if (!seedComposerIn(panelElement, composerSeed)) return false;
      storeApi.getState().takeComposerSeed(sessionId, composerSeed);
      return true;
    };
    if (attempt()) return;
    /*
      Not there yet, or still disabled: assistant-ui enables its field a commit after this pane
      became writable, and the composer may mount after the transcript does. Watch for either rather
      than leaving the draft parked until some unrelated render happens to retry it.
    */
    const watcher = new MutationObserver(() => {
      if (attempt()) watcher.disconnect();
    });
    watcher.observe(panelElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled"] });
    return () => watcher.disconnect();
  }, [composerSeed, panelElement, writable, readOnlyChild, sessionId, storeApi]);
  /** The transcript's scrollbar, which the dock gives up on the right so the two columns end together (#1085). */
  const transcriptGutter = useTranscriptGutter(panelElement);
  const evidenceBinding = useMemo(() => {
    const machineId = session?.machineId, cwd = session?.cwd;
    if (!localContext || !machineId || !cwd || !writable) return undefined;
    try {
      const scope = localEvidenceScope(userId, machineId, cwd);
      return { scope, current: () => {
        const state = storeApi.getState(), live = state.sessions.get(sessionId);
        if (state.active.contextId !== "local" || selectLocalMachineId(state) !== machineId || live?.machineId !== machineId || live.cwd !== cwd || !pluginSessionWritable(state, sessionId)) return false;
        try { return evidenceScopeKey(localEvidenceScope(selectViewerUserId(state), machineId, cwd)) === evidenceScopeKey(scope); } catch { return false; }
      } };
    } catch { return undefined; }
  }, [localContext, session?.machineId, session?.cwd, sessionId, userId, writable, storeApi]);

  const summaryContent = useSummaryContent(sessionId, events);
  const summary = useSummaryCard(kind === "chat" ? panelElement : null);
  const summaryToggle = useRef<HTMLButtonElement>(null);
  // The background history reader's progress, for the toggle's "reading history" mark.
  const readingHistory = useSessionState((s) => s.historyReading.has(sessionId));
  const summaryId = useId();

  // Connected, and the daemon still does not list it: the session is gone rather than slow to
  // arrive. Say that, and offer the only useful action, instead of leaving an empty panel.
  if (!known && connection === "connected") {
    return (
      <div
        aria-label={t("session.sessionPanel.unavailableAria")}
        className="flex h-full min-w-0 flex-col items-center justify-center gap-3 bg-background px-6 text-center"
      >
        <p className="text-sm text-foreground">{t("session.sessionPanel.unavailableTitle")}</p>
        <p className="max-w-md text-xs text-muted-foreground">
          {t("session.sessionPanel.unavailableBody")}
        </p>
      </div>
    );
  }

  /**
   * The header, and where it ends up.
   *
   * Built once here whatever happens to it, so the three views below can each render the same
   * expression and none of them has to know whether it is going to travel. A portal keeps it a
   * child of this component in React's tree even when it is a child of the title bar in the DOM's,
   * which is what lets the header keep reading this panel's store and locale from context.
   *
   * `headerSlot` is only honoured while there is a header to place: a session that has not loaded
   * yet renders nothing in either position rather than an empty strip.
   */
  /*
    "Branch in new chat" (#1027). The pane owns it because the pane holds both event arrays a message's
    `seq` has to be resolved against (`branchPointFor`), and because the header's "Branch from here"
    and every message's button have to open the same dialog.
  */
  const branchDialog = session && branchIntent ? branchIntent.intent.rewind ? (
    <RewindDialog key={branchIntent.opening} source={session} at={branchIntent.point} onClose={() => setBranchIntent(undefined)} />
  ) : (
    <BranchDialog
      key={branchIntent.opening}
      source={session}
      at={branchIntent.point}
      unresolvable={branchIntent.intent.messageId !== undefined && branchIntent.point === undefined}
      prefill={branchIntent.intent.prefill}
      open
      onOpenChange={(next) => {
        if (!next) setBranchIntent(undefined);
      }}
    />
  ) : null;
  const branchAction = session && providerCan(session.vendor, "branching") ? openBranch : undefined;
  const rewindAction = session?.tracked === true && writable && !readOnlyChild && session.suspension === undefined && branchAction ? openBranch : undefined;
  const header = session ? (
    <RewindContext.Provider value={rewindAction}><BranchContext.Provider value={branchAction}>
      <SessionHeader
        session={session}
        onClose={onClose}
        hoisted={headerSlot !== undefined}
        summaryToggle={kind === "chat" ? <SummaryToggle ref={summaryToggle} state={summary} controls={summaryId} reading={readingHistory} /> : undefined}
      />
      {branchDialog}
    </BranchContext.Provider></RewindContext.Provider>
  ) : null;
  const placedHeader = header !== null && headerSlot ? createPortal(header, headerSlot) : header;

  /**
   * The `chat | terminal | diff` switch, and the one action that is not a view change.
   *
   * Rendered in every kind of tab, because a reader who has opened a terminal needs the way back as
   * much as a reader in the transcript needs the way out. `onOpenView` is what gates the *navigation*
   * in it - it is injected (see the component header) - but not the bar itself: {@link terminalNote}
   * changes no view, and a pane that could not switch views would be the last place to drop the one
   * sentence explaining why there is nothing to switch to.
   */
  const viewBar = (onOpenView && viewKinds.length > 1) || terminalNote ? (
    <div className="flex items-center gap-2 px-3 py-0.5 text-2xs">
      {/*
        A switch with one entry is noise, not orientation: it offers no destination and says nothing
        the tab title does not. It appears when there is somewhere to go.
      */}
      {onOpenView && viewKinds.length > 1 ? (
        <SessionViewSwitch current={kind} kinds={viewKinds} onOpenView={openView} />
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
          aria-label={t("session.sessionPanel.terminalUnavailableAria")}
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
              className={cn(buttonVariants({ variant: "outline", size: "xs" }), "shrink-0")}
              disabled={takeoverSent}
              onClick={() => { setSentCommand("takeover"); controller.takeover(sessionId); }}
            >
              {takeoverSent ? t("session.sessionPanel.takingOver") : t("session.sessionPanel.takeOverCta")}
            </button>
          ) : null}
        </p>
      ) : null}
      {/*
        **Two controls used to live here and both are gone**, which is worth recording because each
        was deleted for a different reason.

        `EnterTerminalAction` was a "Run in a terminal…" button plus a confirmation dialog. Its own
        argument for existing was that a restart has consequences a user cannot discover afterwards,
        and it listed three: approvals move into the TUI, the transcript lags, and the size is fixed.
        The first was retired by measurement (a `PreToolUse` hook raises the same
        `permission_request`, so `PermissionPrompt`, 3c routing and 3e escalation all work in PTY
        mode) and the third by `pty.resize`. What is left - the process restarts losslessly, and the
        transcript arrives a block at a time - is information, not a decision, so it is stated where
        the terminal opens instead of gating the way in.

        `ChangeTerminalSizeAction` restarted the agent to change the geometry. There is nothing left
        for it to do: the terminal fits itself to the pane.
      */}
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
        {placedHeader}
        {viewBar}
        {/*
          **What the retired consent dialog was for, said as information rather than as a gate.**

          The dialog's own doc-comment argued that entering PTY mode "cannot be a silent toggle"
          because it has three consequences a user cannot discover afterwards. Two of them are no
          longer true: approvals come back through a `PreToolUse` hook on the same `tool_use_id`, so
          nothing about Allow / Deny changes here; and the size is no longer fixed, because the
          terminal fits itself to the pane. The two that remain are these, and neither is a decision
          the reader has to take before looking - which is why they are a `note` under the switch
          and not a modal in front of it.

          Rendered only while the binding really is a PTY. During the restart itself `TerminalView`
          says "Waiting for the terminal…", and stacking a sentence about a restart on top of that
          would be two explanations of the same second.
        */}
        {isPty ? (
          <p
            role="note"
            aria-label={t("session.sessionPanel.terminalModeAria")}
            className="px-3 py-1 text-xs text-muted-foreground"
          >
            {t("session.sessionPanel.terminalModeNote", {
              vendor: providerLabel(session?.vendor) ?? session?.vendor ?? t("session.sessionPanel.agentFallback"),
            })}
          </p>
        ) : null}
        <TerminalView key={sessionId} sessionId={sessionId} onOpenChat={() => openView("chat")} />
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
        {placedHeader}
        {viewBar}
        {canDiff && session?.worktreeId ? (
          <DiffSummary worktreeId={session.worktreeId} />
        ) : (
          <div
            aria-label={t("session.sessionPanel.diffUnavailableAria")}
            className="flex min-w-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
          >
            <p className="text-sm text-foreground">{t("session.sessionPanel.diffUnavailableTitle")}</p>
            <p className="max-w-md text-xs text-muted-foreground">
              {t("session.sessionPanel.diffUnavailableBody")}
            </p>
          </div>
        )}
      </div>
    );
  }

  return (
    <RewindContext.Provider value={rewindAction}><BranchContext.Provider value={branchAction}>
    {/*
      `data-session-panel` is the scope `PermissionPrompt` will take focus within, and no wider: a
      pending request in *this* pane must not pull focus out of the composer of another one.
    */}
    <SummaryPopoverRoot state={summary}>
    <div
      ref={setPanelElement}
      {...{ [PROMPT_SCOPE_ATTR]: sessionId }}
      className="flex h-full min-w-0 flex-col bg-background"
      /*
        Esc stops the turn — the accelerator for the `Stop` button in the activity strip, and the
        binding Claude Code and Codex both use, so it is the key a reader will already reach for.

        Three guards, and each one is load-bearing. `defaultPrevented` yields to anything nearer the
        key: a Radix `Select`, a dialog, `TakeKeyboardConfirm` (which `stopPropagation`s its own
        Escape above), Monaco. `canStop` keeps an observer from firing a command the daemon will
        only refuse. And the activity read means Esc does nothing at all in an idle pane, so the key
        stays free for whatever else may want it when there is no turn to stop.

        Computed here rather than memoized at the top of the component on purpose: this runs on an
        Escape keypress, not on every render, so the scan is cheaper than the memo would be.
      */
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (!canStop || sessionActivity(events).kind !== "running") return;
        controller.interrupt(sessionId);
        event.preventDefault();
      }}
    >
      {placedHeader}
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
          aria-label={t("session.sessionPanel.granularityAria")}
          className="flex flex-wrap items-center gap-x-1.5 px-3 py-1 text-xs text-muted-foreground"
        >
          {ptyActivity !== undefined ? (
            <span
              aria-label={t("session.sessionPanel.activityAria")}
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
              {ptyActivity === "busy"
                ? t("session.sessionPanel.activityBusy")
                : t("session.sessionPanel.activityIdle")}
            </span>
          ) : null}
          <span>
            {t("session.sessionPanel.granularityNote")}
          </span>
          {onOpenView ? (
            <button type="button" className={`rounded-sm underline hover:text-foreground ${FOCUS_RING}`} onClick={() => openView("terminal")}>
              {t("session.sessionPanel.openTerminal")}
            </button>
          ) : null}
        </p>
      ) : null}
      {/*
        The `Viewing:` strip that used to be here is gone: the faces moved onto the session
        header (`PresenceAvatars`, mounted by `SessionHeader`) and the per-person role control
        moved into the card behind each of them. Its `role="status"` announcement duty went with
        the avatars rather than being dropped -- see `PresenceAvatars` for that argument.
      */}
      {/*
        The turn lock decides whether typing will do anything at all, and it is taken and released by
        *other people*. A change here that is not announced leaves a reader composing into a session
        somebody else now holds - so it is a status region too.

        **An experiment, off by default** - Settings › Experiments › Turn lock, persisted as
        `turnLockExperiment` (#752). The alpha ships shared-queue. The lock itself still runs
        underneath: turns are stamped, `turn.acquire` still works, and the transcript still says who
        wrote what. What the switch adds is asking the reader to manage a lease with a countdown
        before they type.
      */}
      {turnLockExperiment && !providerOff && !occupied && !readOnlyChild && status === "running" ? (
        <div
          ref={keyboardRow}
          role="status"
          aria-label={t("session.sessionPanel.keyboardAria")}
          /*
            Programmatically focusable, never in the tab order: the take-over confirmation restores
            focus here when the button it came from has been replaced by the very take-over it
            confirmed. It is the row that now says who holds the keyboard, which is the answer the
            reader was waiting for.
          */
          tabIndex={-1}
          className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]"
        >
          {holder ? (
            <span>
              <Key className="inline h-3 w-3" aria-hidden /> {holderText}
              {turn?.expiresAt ? <LeaseCountdown expiresAt={turn.expiresAt} /> : null}
            </span>
          ) : (
            <span><Key className="inline h-3 w-3" aria-hidden /> {t("session.sessionPanel.keyboardFree")}</span>
          )}
          {/*
            Said **to the person it happened to**, at the moment it happened. A forced hand-over
            takes the keyboard from somebody who had not finished with it, and the only other
            evidence of it is a name changing in the line above - which is exactly the silent
            dispossession this notice exists to prevent.
          */}
          {tookFromMe ? (
            <span role="alert" className="font-medium text-destructive">
              {t("session.sessionPanel.keyboardTakenFromYou", { name: holder?.name ?? t("session.sessionPanel.someone") })}
            </span>
          ) : null}
          {iHoldIt ? (
            <button
              type="button"
              className={cn(buttonVariants({ variant: "outline", size: "xs" }), "h-auto min-h-7 max-w-full whitespace-normal py-1 text-left")}
              onClick={() => controller.releaseTurn(sessionId)}
            >
              {t("session.sessionPanel.release")}
            </button>
          ) : isObserver ? (
            /*
              **The other two commands an observer cannot send, and the second half of issue #251.**
              "Take the keyboard" is `turn.acquire` and "Take the keyboard from X" ends in
              `session.takeover { force: true }` - the *same* command the block under the transcript
              sends, so gating one and not the other would have hidden an invitation-to-be-refused
              behind a cosmetic fix. Both are refused by `refuse_observer` (`ops.rs`: the take-over
              gate, and `acquire_turn`'s own), and the composer beside this row already tells this
              reader they cannot send - so a live "Take the keyboard" here contradicted the pane's own
              disabled input.

              **Who holds it is still said**, above: that is information an observer has every reason
              to want and no way to act on wrongly. Only the controls go.

              After `iHoldIt`, deliberately. A collaborator holding the lease who is demoted mid-turn
              keeps a working Release - `turn.release` is gated on *holding* it and not on a role
              (`manager.rs`'s `TurnRelease` arm), so hiding it would strand a live lease on someone
              the daemon will happily let hand it back.
            */
            <span>{t("session.sessionPanel.observerNoKeyboard")}</span>
          ) : holder ? (
            /*
              Contested. `turn.acquire` will not steal - deliberately, because an advisory lease that
              silently reassigns is not a lease - so the escape is the take-over that says whose it
              is and asks first. `force` travels only from this confirmation, which is what lets the
              daemon refuse a one-click interruption of somebody mid-sentence.
            */
            <button
              type="button"
              className={cn(buttonVariants({ variant: "outline", size: "xs" }), "h-auto min-h-7 max-w-full whitespace-normal py-1 text-left")}
              onClick={() => setTakingLease(true)}
            >
              {t("session.sessionPanel.takeKeyboardFrom", { name: holder.name })}
            </button>
          ) : (
            <button
              type="button"
              className={cn(buttonVariants({ variant: "outline", size: "xs" }), "h-auto min-h-7 max-w-full whitespace-normal py-1 text-left")}
              disabled={keyboardSent}
              onClick={() => { setSentCommand("keyboard"); controller.acquireTurn(sessionId); }}
            >
              {keyboardSent ? t("session.sessionPanel.asking") : t("session.sessionPanel.takeKeyboard")}
            </button>
          )}
          {/*
            `!isObserver` closes the one way the confirmation outlives the control that opens it: a
            collaborator opens it and is demoted while it is on screen, and `Take it` would still send
            the forced take-over. Safe to unmount from under a reader - the strip's cleanup restores
            focus to this row, which is mounted whatever the role - and the row now says why.
          */}
          {takingLease && holder && !isObserver ? (
            <TakeKeyboardConfirm
              holderName={holder.name}
              fallbackFocus={keyboardRow}
              sent={takeoverSent}
              onConfirm={() => {
                setTakingLease(false);
                setSentCommand("takeover");
                controller.takeover(sessionId, true);
              }}
              onCancel={() => setTakingLease(false)}
            />
          ) : null}
        </div>
      ) : null}
      {/*
        The runtime provider wraps transcript *and* composer because assistant-ui's composer state
        lives in the same runtime as the messages. It renders no DOM of its own, so the flex column
        above is unaffected. `PermissionPrompt` sits inside it only for layout order - approvals
        never touch the runtime (spec §8.2).
      */}
      {readOnlyChild ? (
        <SubagentHeader
          sessionId={sessionId}
          parentSessionId={parentSessionId}
          parentTitle={parentTitle ?? parentSessionId}
          onOpenParent={() => controller.openSession(parentSessionId)}
          onRefresh={() => {
            // A second attach while this pane holds one: the count stays balanced (the pane's own
            // detach on unmount pairs with its own attach), and the daemon replays from our seq.
            controller.detach(sessionId);
            controller.attach(sessionId);
          }}
        />
      ) : null}
      <TranscriptRuntimeProvider
        responseIdentity={{ vendor: session?.vendor }}
        events={roundHistory?.events ?? drawn}
        roundHistory={roundHistory}
        sessionId={sessionId}
        evidenceBinding={evidenceBinding}
        onSend={sendInput}
        /*
          **Derived, never latched, and that is what keeps a failed answer from wedging the pane.**
          `question.blocking` comes from the transcript alone — not from a local "I clicked Send" —
          so every way out of a pending question re-enables the composer by the same mechanism: an
          answer, a skip, a withdrawal, an ended session. If the daemon *refuses* the answer (stale
          id, unauthorized, adapter error) no retiring event arrives, the question really is still
          open, and the correct state is exactly what this produces: still disabled, with the card
          answerable again once its own send latch expires (`SEND_LATCH_MS`) and Skip still there.
          A flag that latched here instead, or one in the card that never expired, would leave a
          composer disabled with nothing left to answer — which is what the card did until an
          outside review pointed it out.
        */
        disabled={!writable || question.blocking || messageCoins.busy}
        attachments={attachments}
        viewerUserId={userId}
        ownsUnattributed={ownsUnattributed}
        unattributedAuthor={unattributedAuthor}
        ownsLocalInstallTurns={onThisMachine}
        onlyHumanIsReader={localContext}
        externalSends={queueFlushes}
        onReachedStart={() => { loadOlder(); }}
        logLevel={logLevel}
      >
        {/*
          The activity line goes *into* the transcript, as its last row, rather than onto the strip
          above the composer where it used to live. What the agent is doing is a reply to the message
          that asked for it, and it now reads as one: the thought appears directly under the user's
          own bubble, in the same column, and scrolls with it. On the strip it was pinned to the
          bottom of the window, which meant the eye had to leave the conversation to find out whether
          anything was happening at all.
        */}
        {/*
          The transcript and the Summary card over its top-right corner (#1031). The wrapper is the
          card's containing block, so "top right, below the header" is this box's corner whatever
          standing notes sit above it. It holds no gutter for the card: the card floats over the
          margin beside the centred column, so there is nothing here to narrow.
        */}
        <div
          ref={firstPaint.ref}
          className="relative flex min-h-0 flex-1 flex-col bg-inherit"
          data-transcript-first-paint={firstPaint.visible ? "visible" : firstPaint.loading ? "loading" : "settling"}
        >
        <div className="contents bg-inherit" style={{ visibility: firstPaint.visible ? undefined : "hidden" }} aria-hidden={firstPaint.visible ? undefined : true}>
        <TranscriptThread
          evidence={session ? <BlenderSaveCards machineId={session.machineId} sessionId={sessionId} workspacePath={session.cwd} contextId={contextId} writable={writable} /> : undefined}
          seam={seam}
          pending={transcriptPending}
          /*
            The same activity read the `Stop` button and the Esc accelerator use, which is the point
            of passing it rather than deriving it inside the transcript: one answer to "is the agent
            working", so the round header, the nav dot and the interrupt control cannot disagree.
            `roundOpen` rather than `turnRunning` because a round waiting on a permission is still
            open; `settled` says whether a closed reading is a fact at all. Both above.
          */
          running={roundOpen}
          settled={roundSettled}
          activity={
            <>
              <WaitingAgents sessionId={sessionId} events={events} canStop={canStop} />
              <BackgroundTasks events={events} />
              <ScreenControl events={events} />
              <ActivityLine sessionId={sessionId} events={events} canStop={canStop} pty={isPty} />
            </>
          }
        />
        <SummaryCard
          id={summaryId}
          sessionId={sessionId}
          content={summaryContent}
          state={summary}
          toggle={summaryToggle}
          onOpenMcp={() => void openMcpPane()}
          readOnly={providerOff}
          /*
            The loop's three controls (#1063), reached from the card's `Loop` section. Bound to this
            session here for the same reason the strip's were: the card is a view of `content` and
            calls nothing itself.
          */
          onLoopStatus={(status) => controller.setLoopStatus(sessionId, status)}
        />
        </div>
        {firstPaint.loading ? (
          <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
            {t("session.transcript.loading")}
          </div>
        ) : null}
        </div>
        {/*
          **The dock: everything under the transcript, in the transcript's own column (#1085).**

          `chat-column` is the class the transcript's scroll box takes (`styles.css`), so the question
          card, the permission bar, the strips, the take-over layer and the composer's card have the
          same left and right edges as the text above them - one declaration, not a second measure.
          It used to be nothing: every one of these was full-bleed in the pane less 8px, so in a wide
          pane the input box ran 250px past the text on the left and 570px on the right.

          No reserve here either: the column this dock aligns to is centred on the pane, and the
          Summary card floats over the margin beside it. `--chat-dock-scrollbar` is the transcript's
          classic scrollbar, which comes out of its column and not out of this one
          (`useTranscriptGutter`).
        */}
        <div
          className="chat-column chat-dock"
          style={{ ["--chat-dock-scrollbar" as string]: `${transcriptGutter}px` }}
        >
        {/*
          The question card, above the permission bar for the same reason the bar sits here at all:
          it is the thing being waited on, and it must not scroll away. Both can be present — an
          agent can ask a question and then request a tool it needs regardless — and neither hides
          the other, because they are answered through different commands and either one left
          invisible is a session that looks stuck for no stated reason.
        */}
        {question.pending ? (
          <AgentQuestionCard
            state={question}
            {...(question.blocking && writable && !occupied && status === "running" && !isObserver
              ? {
                  onAnswer: (answer) =>
                    controller.answerQuestion(sessionId, question.requestId, answer),
                }
              : {
                  // Ordered as `PermissionPrompt`'s arms are, and for the same reason: the reader
                  // needs the *most specific* true statement. "The session ended" explains more
                  // than "you are observing", which explains more than the generic read-only.
                  readOnlyReason:
                    providerOff
                      ? t("machine.providers.pluginOff", { vendor: vendorName })
                      : status !== "running"
                      ? t("session.sessionPanel.decisionSessionEnded")
                      : occupied
                        ? t("session.sessionPanel.decisionOccupied")
                        : isObserver
                          ? t("session.sessionPanel.decisionObserver")
                          : undefined,
                })}
          />
        ) : null}
        {pending?.event.kind === "permission_request" && !resolution ? (
          withdrawal ? (
            /*
              Ahead of the `status !== "running"` branch below, which says only "Session ended -
              decision no longer applicable". That line is right about an ended session and says
              nothing about the far more common case this event was written for: a session still
              running, whose gate refused the call on a deadline. The withdrawal's own reason covers
              both, and names the actual cause instead of inferring one from the session's state.
            */
            <PermissionPrompt
              requestId={requestId}
              tool={tool}
              onDecide={() => {}}
              withdrawal={withdrawal}
            />
          ) : providerOff ? (
            null
          ) : status !== "running" ? (
            <div className="my-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              {t("session.sessionPanel.decisionSessionEnded")}
            </div>
          ) : occupied ? (
            <div className="my-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              {t("session.sessionPanel.decisionOccupied")}
            </div>
          ) : isObserver ? (
            <div className="my-2 rounded-md px-3 py-2 text-sm text-muted-foreground">
              {t("session.sessionPanel.decisionObserver")}
            </div>
          ) : (
            <PermissionPrompt
              requestId={requestId}
              tool={tool}
              onDecide={(rid, decision) => controller.decide(sessionId, rid, decision)}
            />
          )
        ) : null}
        {/*
          Above the composer, not in the transcript: what the user typed is *still theirs*, and the
          only copy of it left is this notice - assistant-ui clears the composer on submit.
        */}
        {/*
          **The standing strips are gone from here** (#1063). The loop used to sit above the
          composer, and the plan and the agents before that - the owner's words were "remove the
          frame of subagents and goals and put everything in the right-top small panel", and that
          panel is now the only place any of the three is drawn. The loop's three controls live in
          the card's `Loop` section, reached through `onLoopStatus` below, so there is nothing left
          on this row.

          `SendFailureNotice` stays: it is not session state at all, it is a statement about *this*
          send, and the card is a summary of the conversation rather than a place to report a
          failure the reader just caused.
        */}
        <SendFailureNotice sessionId={sessionId} onResend={writable ? (draft, mentions) => controller.sendInput(sessionId, draft, mentions) : undefined} />
        {/*
          **`status` is gone from this gate, and its presence was a hole.** `occupied` means a
          process CADRE does not manage is executing this conversation — a fact about a *process*,
          which the transcript's freshness does not report. Somebody else's `claude` that has not
          written for five minutes flips the mirror to `ended` (`DEFAULT_IDLE`) while it is still
          running, and the extra condition then dropped the pid, the take-over and the caveat, and
          fell through to the composer to say "no longer running" about a live process.

          Nothing weakens: the daemon still refuses `input` for an `occupied` conversation
          (`ops.rs::input`, the `SessionState::Occupied` arm) whatever this pane renders.
        */}
        {readOnlyChild ? (
          /*
            A subagent's pane ends in a sentence, not a field. `role="note"`, like the other standing
            facts above: this is what the conversation *is*, not a change to announce. The parent's
            name is a link to the chat that can actually talk to it.
          */
          <p
            role="note"
            data-testid="subagent-read-only"
            aria-label={t("session.subagents.readOnlyAria")}
            className="my-2 rounded-md bg-accent px-3 py-2 text-xs text-muted-foreground"
          >
            {t("session.subagents.readOnly", { vendor: vendorName })}{" "}
            <button
              type="button"
              className={`rounded-sm underline hover:text-foreground ${FOCUS_RING}`}
              onClick={() => controller.openSession(parentSessionId)}
            >
              {t("session.subagents.openParent", { title: parentTitle ?? parentSessionId })}
            </button>
          </p>
        ) : occupied && !providerOff && !(relayOffline && !reachableLocally) ? (
          /*
            **Not while the relay is unreachable**, which is the one case the overlay must yield.

            The layer's whole content is a take-over — a button that sends `session.takeover` to the
            machine running the process. That command cannot leave this client during an outage, so
            the overlay would be an offer nothing could accept, laid over a transcript whose real
            explanation (the relay is down, this is what it looked like) is the one the composer's
            own note now carries. `composerReason` ranks the two the same way and for the same
            reason.

            **The composer stays, locked, and the explanation lies over it.** The block this replaced
            removed the composer and stood in its place - sentence, primary button, caveat - so a
            reader looking for "why can I not type" found nothing to not type into, and met the pid
            twice in three lines. Now the field is where it always is, disabled (`writable` is false
            for `occupied`, see `composerReason`), dimmed under one line that is itself the control.
            The caveat that used to sit permanently under the button is said once, in the dialog,
            at the moment of deciding.

            No `reason` under the field: the overlay is the reason, and a second sentence under a
            field the reader can already see is locked would be the duplication this is removing.
            In-place settings stay read-only. Provider selection can export a frozen fork draft
            without changing the original conversation or taking over its process.
          */
          <div data-occupied-composer className="relative isolate">
            <div
              aria-hidden="true"
              data-occupied-composer-backdrop
              className="pointer-events-none absolute inset-x-0 inset-y-2 z-10 rounded-xl bg-background/60 backdrop-blur-[1.5px]"
            />
            <TranscriptComposer
              leading={<McpStrip events={events} onOpen={() => void openMcpPane()} />}
              fieldOverlay={
                <span
                  aria-hidden="true"
                  data-occupied-composer-notice
                  className="pointer-events-none relative z-30 col-start-1 row-start-1 flex min-h-16 items-center justify-center px-4 py-3 text-center text-xs text-muted-foreground [overflow-wrap:anywhere]"
                >
                  {isObserver ? <>{occupancy.says} {t(OBSERVER_NO_TAKEOVER)}</> : takeoverSent ? (
                    // The spinner is the whole point of this arm: stopping a process outside CADRE
                    // takes seconds, and the line alone read as a control that did nothing.
                    <span data-takeover-stopping className="inline-flex items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
                      {pendingLine}
                    </span>
                  ) : forceStop !== undefined ? forceStop.line : occupancy.line}
                </span>
              }
              footer={
                // The provider menu stays live so the reader can fork into a chat of their own; the
                // settings another program owns are visibly disabled rather than dressed as labels.
                <div data-read-only-session-settings className="relative z-30 flex min-w-0 flex-1 flex-wrap items-center justify-end gap-1 [&_button:disabled]:cursor-not-allowed [&_button:disabled]:opacity-50">
                  <ContextMeter events={events} />
                  <ComposerModelPicker
                    sessionId={sessionId}
                    writable={false}
                    forkable={!isObserver}
                    mirrorEvents={events}
                    busy={turnRunning}
                    vendorName={vendorName}
                  />
                </div>
              }
              overlay={isObserver ? (
                /*
                  **Issue #251: the control this replaced was the defect.** An occupied session put
                  "Take over (stops that process)" here for every reader, role unread, so an observer -
                  the role whose whole definition is that it cannot drive the session - was offered the
                  one button that seizes it. The daemon refuses it (`ops.rs`, `refuse_observer` at the
                  top of `takeover`), so nothing was ever seized; what the reader got was a button that
                  did nothing visible and, seconds later, "observer role is read-only" in the
                  transcript. Learning your role from an error is the defect.

                  So the observer's layer is a note, not a button: the occupancy, then the role, with
                  the way out of it. `role="note"` and not `status`: this is a standing fact about the
                  reader's role, not a change being announced. Named, so a test can assert the
                  *absence* of the control by the presence of the reason - "no button here" is also
                  what a broken render looks like.
                */
                <p
                  role="note"
                  aria-label={t("session.sessionPanel.takeoverUnavailableAria")}
                  className={OCCUPIED_OVERLAY}
                >
                  <span className="sr-only">{occupancy.says} {t(OBSERVER_NO_TAKEOVER)}</span>
                </p>
              ) : (
                /*
                  The whole layer is the button. Its name matches the visible notice, so the sentence
                  a screen reader finds it by is the one the reader sees; there is no separate "Take
                  over" to hunt for, because a button beside a sentence about a process was the old
                  shape and it made two things of one fact.

                  While the take-over is in flight the line says so and the cursor waits, but the
                  button is **not** disabled. The dialog hands focus back to this element when it
                  closes, and a disabled control cannot take focus - `TakeKeyboardConfirm` learned
                  this the hard way, and the answer is the same: the opener stays live and the guard
                  against a second `session.takeover` is in the dialog, whose confirm is dead while
                  `sentCommand` says so. `aria-busy` is the truthful state for assistive tech; it is
                  not "unavailable", it is "working".
                */
                <button
                  type="button"
                  data-occupied-takeover
                  className={cn(OCCUPIED_OVERLAY, "hover:text-foreground", takeoverSent ? "cursor-wait" : "cursor-pointer", FOCUS_RING)}
                  data-force-stop={forceStop !== undefined ? "" : undefined}
                  aria-label={takeoverSent ? pendingLine : forceStop !== undefined ? forceStop.line : occupancy.line}
                  aria-busy={takeoverSent}
                  onClick={() => setConfirmingTakeover(true)}
                >
                </button>
              )}
            />
            {/*
              Opened only from the button above, so an observer can never reach it. Confirm closes
              the dialog *and* sends in one handler, so the pending line is on the overlay by the
              time focus comes back to it.
            */}
            {/*
              The same dialog asks the second question too. After a graceful stop came back
              `stopFailed`, confirming sends `kill`, so the warning about what a forced stop costs is
              the caveat - said before the kill, at the moment of deciding, not after.
            */}
            <TakeoverDialog
              open={confirmingTakeover}
              title={forceStop !== undefined ? t("session.sessionPanel.forceStopDialogTitle") : undefined}
              destructive={forceStop !== undefined}
              process={occupancy.process}
              caveat={forceStop?.caveat ?? occupancy.caveat}
              confirmLabel={forceStop?.confirm ?? occupancy.confirm}
              pendingLabel={pendingLine}
              sent={takeoverSent}
              onConfirm={() => {
                setConfirmingTakeover(false);
                setSentCommand("takeover");
                controller.takeover(sessionId, false, forceStop !== undefined);
              }}
              onClose={() => setConfirmingTakeover(false)}
            />
          </div>
        ) : (
          <>
          {/*
            Above the composer, which is where a reader looks for
            "what happens to what I type". It renders nothing at all when the queue is empty, so
            the ordinary session pays no layout for it.

            `turnRunning` decides only the send control's wording — see `QueueStrip`. `writable` is
            the same boolean the composer and the model picker use, so an observer sees the queue
            (it is part of the conversation) and can act on none of it.
          */}
          {/* #1383: once the conversation fills much of the context window, suggest a new one —
              in the same folder on the same machine, which is what "start over" means here. */}
          <LongConversationHint
            sessionId={sessionId}
            events={events}
            {...(session === undefined ? {} : { onNewChat: () => openNewChat(session.machineId, session.cwd) })}
          />
          <QueueStrip
            entries={queued}
            userId={userId}
            writable={writable}
            busy={turnRunning}
            onRemove={(queuedId) => controller.removeQueued(sessionId, queuedId)}
            onClear={() => controller.clearQueued(sessionId)}
            onFlush={() => { controller.flushQueued(sessionId); setQueueFlushes((n) => n + 1); }}
            canSteer={steerable}
            onSteer={(queuedId) => controller.steerQueued(sessionId, queuedId)}
            onDefer={(queuedId) => controller.deferQueued(sessionId, queuedId)}
          />
          {/*
            The composer's disabled state used to be conveyed by `disabled:opacity-50` and nothing
            else - no text, and this prop was never passed outside the tests - so a user faced a
            field that would not accept typing and no way to find out why. Both reasons are
            enforceable elsewhere (`disabled` above), so this only has to *say* which one applies.
          */}
          <TranscriptComposer
            reason={session?.suspension === undefined ? composerNote : undefined}
            {...(session?.machineId === undefined ? {} : { planReview: {
              machineId: session.machineId,
              identity: JSON.stringify([sessionId, session.cwd, session.vendor, session.model, session.permissionMode]),
              context: `${vendorName} session in ${session.cwd}`,
              disabled: !writable || turnRunning,
            } })}
            fieldOverlay={session?.suspension === undefined ? undefined : <SuspensionNotice sessionId={sessionId}
              disabled={isObserver || (relayOffline && !reachableLocally)} />}
            problem={composerProblem}
            leading={<McpStrip events={events} onOpen={() => void openMcpPane()} />}
            /*
              The model picker, on the composer's own footer row.

              `writable` is `composerReason`'s condition read as a boolean rather than a second
              opinion about the same thing: the picker must be dead in exactly the states the field
              is, because a model chosen for a session that cannot be typed into is a change with no
              message to apply it to. `busy` is the same activity read Esc and the `Stop` button use.
            */
            /* The `@`-menu, above the field it reads. Gated on the same `writable` the model
               picker is: offering to name somebody in a session you cannot write to would build a
               message that will be refused. */
            overlay={
              <>
                <InlineMentionMenu
                  people={mentionCandidates}
                  disabled={!writable}
                  onPick={(user) => {
                    setPicked((current) =>
                      current.some((entry) => entry.userId === user.userId)
                        ? current
                        : [...current, { ...user, ...(relayUrl === undefined ? {} : { relayUrl }) }],
                    );
                  }}
                />
                {/*
                  The `/` menu, beside the `@` one and gated on the same `writable`. The two cannot
                  both be open: a mention needs an `@` after whitespace and a command needs a `/` at
                  offset 0 of the draft, so no caret position satisfies both triggers.
                */}
                <SlashCommandMenu
                  commands={slashCommands}
                  vendorName={vendorName}
                  localRefusal={localRefusal}
                  models={modelChoices}
                  disabled={!writable}
                />
              </>
            }
            footer={
              <>
                {/* How full the context window is, at the start of the model line. */}
                <ContextMeter events={events} />
                {messageCoins.control}
                {/*
                  Enhance prompt (#1001), beside the model picker where #114's reference puts it.
                  It runs on **this session's machine**, and renders nothing unless that machine
                  has it switched on and the reader may run agents there. Gated on `writable` like
                  the picker: a rewrite of a draft that cannot be sent is spend for nothing.
                */}
                {session?.machineId !== undefined ? (
                  <SessionEnhancePrompt
                    machineId={session.machineId}
                    disabled={!writable}
                    context={`${vendorName} session in ${session.cwd}`}
                  />
                ) : null}
                <ComposerModelPicker
                  sessionId={sessionId}
                  writable={writable}
                  busy={turnRunning}
                  vendorName={vendorName}
                  openRequest={modelPickerRequest}
                  mirrorEvents={occupied ? events : undefined}
                />
              </>
            }
          />
          </>
        )}
        </div>
      </TranscriptRuntimeProvider>
    </div>
    </SummaryPopoverRoot>
    </BranchContext.Provider></RewindContext.Provider>
  );
}
