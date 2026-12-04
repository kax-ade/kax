import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  AssistantRuntimeProvider,
  AttachmentPrimitive,
  ComposerPrimitive,
  useAuiState,
  useAui,
  MessagePrimitive,
  ThreadPrimitive,
  isThreadViewportScrollHeld,
  unstable_useThreadMessageIds,
  useExternalMessageConverter,
  useExternalStoreRuntime,
  useThreadViewportStore,
} from "@cadre/assistant-ui-base";
import type { AppendMessage, AttachmentAdapter, ThreadViewportState } from "@cadre/assistant-ui-base";
import type { StoreApi } from "zustand";
import { FileText, Image as ImageIcon, Loader2, Paperclip, Plug, SendHorizontal, X } from "lucide-react";
import { providerCan, type SessionEventMsg, type Vendor } from "@cadre/protocol";
import type { TFunction } from "i18next";
import { useT, type MessageKey } from "../../i18n/index.js";
import { UserCard } from "../UserCard.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "../ui/focus.js";
import {
  COMPOSER_CARD,
  COMPOSER_FIELD,
  COMPOSER_ICON_BUTTON,
  COMPOSER_SEND,
  COMPOSER_TOOLBAR,
} from "../composer-chrome.js";
import { createMessageMemo, type ConverterMessage } from "./convert.js";
import { DEFAULT_LOG_LEVEL, type LogLevel } from "./levels.js";
import { ResponseRevealContext, useResponseReveal } from "./responseReveal.js";
import { AssistantPart, USER_PART_COMPONENTS, resolveUserTurn, useUserTurn, type CadrePluginOrigin } from "./parts.js";
import { RoundBlock, useRoundState } from "./Round.js";
import { RoundNav } from "./RoundNav.js";
import { RoundHistoryContext, indexedRoundSummary, roundMessageKey, type RoundHistoryState } from "./roundHistory.js";
import { VIEWPORT_ATTR } from "./useAnchoredToggle.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import {
  indexRounds,
  planAgentRun,
  roundSummaryAt,
  splitRounds,
  type Round,
  type RoundMessageLike,
  type RoundStub,
  type RoundSummary,
} from "./rounds.js";
import { captureContentAnchor, contentAnchorDrift, type ContentAnchor } from "./scroll-anchor.js";
import { evidenceComposers, type EvidenceComposerRegistration } from "../../evidence/composer.js";
import type { EvidenceScope } from "../../evidence/schema.js";
import { ToolRun } from "./ToolRun.js";
import { summarizeRun } from "./tool-kind.js";
import { MessageActions, messageText } from "./MessageActions.js";
import { ViewerProvider, useViewer, type ViewerIdentity } from "./viewer.js";
import { FileLinkProvider } from "./fileLinks.js";
import { TranscriptSessionProvider } from "./transcriptSession.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { responseIdentities, type ResponseIdentity } from "./responseIdentity.js";
import { Tooltip } from "../ui/tooltip.js";
import { isVideoReference } from "./videoReference.js";
import { VideoReferencePreview } from "./VideoReferencePreview.js";
import { usePlanReview } from "../PlanReview.js";

const ResponseIdentityContext = createContext<{ identities: Map<number, ResponseIdentity>; fallback: ResponseIdentity }>({ identities: new Map(), fallback: {} });
const EMPTY_IDENTITY: ResponseIdentity = {};
const EMPTY_ROUNDS: readonly RoundStub[] = [];
const EvidenceComposerGate = createContext<{ blocked: boolean; problem?: string }>({ blocked: false });
export interface TranscriptEvidenceBinding { scope: EvidenceScope; current(): boolean }

/**
 * The transcript, mounted on assistant-ui (spec §8).
 *
 * Three things about the seam are load-bearing and easy to undo by accident:
 *
 * 1. **Conversion is whole-array.** `useExternalMessageConverter`'s per-message callback cannot see
 *    its neighbours, which makes orphan results, duplicate ids and cross-run tool pairing
 *    undetectable. `eventsToMessages` takes the whole array; the callback below is the identity.
 * 2. **The callback must be referentially stable** or the library throws away its `WeakMap`
 *    conversion cache on every render - hence a module-level constant. Stability of the *messages*
 *    matters just as much and is not free: the same caches are keyed on the identity of the
 *    converted objects, so the conversion goes through `createMessageMemo`, which reuses the
 *    objects for the entries an event did not change. Without it every entry misses and
 *    `fromThreadMessageLike` re-runs for the whole transcript per streamed token.
 * 3. **The runtime is handed a window, not the conversation.** `useExternalStoreRuntime` builds a
 *    per-message resource graph for every message it holds, which is a linear term paid on every
 *    streamed token no matter how little of it is on screen. So the slice happens *above* the
 *    runtime - see {@link WINDOW_STEP} - and the conversion above that stays whole-array, because
 *    tool pairing and id uniqueness cannot be decided from a slice.
 * 4. **`isRunning` is deliberately not passed.** Our sessions are *sendable* precisely while they
 *    run, and assistant-ui's composer refuses Enter while `thread.isRunning` is true
 *    (`ComposerInput`: `if (threadState.isRunning && !hasQueue) return`). Wiring session status to
 *    `isRunning` would therefore disable the composer for exactly the sessions that accept input.
 *    Send-ability is expressed with `isDisabled` instead.
 *
 * Approvals do not route through the runtime at all: no `onRespondToToolApproval`, no approval
 * part. `PermissionPrompt` stays a pinned bar in `SessionPanel` (§8.2).
 */

/**
 * Module-level, not `useCallback`: the library keys its conversion cache off callback identity and
 * drops the whole `WeakMap` when the reference changes, so a constant is strictly safer than a
 * memoized closure that a future dependency could invalidate.
 */
const IDENTITY = (message: ConverterMessage): ConverterMessage => message;

function firstText(message: AppendMessage, trim = true): string {
  const text = message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("");
  return trim ? text.trim() : text;
}

/**
 * The staged paths, folded into the text of the message.
 *
 * `session.input` carries a string and only a string, so this is where an attachment stops being a
 * structured thing and becomes something an agent can act on: the typed text, a blank line, then one
 * absolute path per line. The blank line is not decoration - it is what stops a path being read as
 * the tail of the sentence above it - and paths alone is the right message when the user pasted a
 * screenshot and typed nothing, because "look at this" is implied by having sent it.
 *
 * The text comes out of `content`, which the staging adapter filled in during `send`. Anything with
 * no `content` contributes nothing rather than an empty line, so an attachment from some future
 * adapter that does not stage paths degrades to being absent instead of to a blank the agent has to
 * puzzle over.
 */
function withAttachments(text: string, message: AppendMessage): string {
  const paths = (message.attachments ?? []).flatMap((attachment) =>
    (attachment.content ?? [])
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .filter((path) => path.length > 0),
  );
  if (paths.length === 0) return text;
  return text.length > 0 ? `${text}\n\n${paths.join("\n")}` : paths.join("\n");
}

/**
 * `onNew` is a *required* adapter field, so a transcript with no controller behind it (the archive
 * reader) still has to supply one. It rejects rather than silently swallowing: with no composer
 * rendered it is unreachable, and if a later change does render one, the failure is visible.
 */
const READ_ONLY_ON_NEW = async (): Promise<never> => {
  throw new Error("This transcript is read-only.");
};

/**
 * How much of the conversation is live at once, and how much more a scroll to the top adds.
 *
 * The unit is a **converter message** - one per session event - and choosing that unit is the whole
 * of this design. The window used to be over the thread's message *ids*, which is wrong by a factor
 * of an entire agent turn: `joinExternalMessages` folds a contiguous run of assistant output into a
 * single message, and `assistant_text`, `tool_call` and `tool_result` all carry the assistant role,
 * so hundreds of tool calls between two human turns - an ordinary autonomous session - are *one id*
 * and every part of them mounts. Measured against the id window: 4,000 pure-assistant events put
 * 11,025 nodes under the viewport across three messages while the window reported it was holding
 * nothing back at all, and 20,000 events reached 60,025.
 *
 * Windowing here rather than at the bottom of the tree fixes the other half of the same wound. The
 * dominant cost of a long transcript is not its DOM: it is the per-message resource graph
 * assistant-ui builds for every message **in the thread**, which a CPU profile at 6,000 events put
 * at 73% of the frame with only 128 messages mounted. So `useExternalStoreRuntime` is handed the
 * window, not the conversation, and everything downstream of it - chunking, joining, conversion,
 * fibers, DOM - is bounded by construction rather than by a second window further down.
 *
 * A step is several screens deep, so the reader reaches the top of it by scrolling rather than by
 * flicking, and a transcript shorter than one step renders exactly as it did before.
 */
const WINDOW_STEP = 120;

/** How close to the top of what is mounted the reader gets before the next step is mounted. */
const WINDOW_LOOKAHEAD_PX = 600;

/**
 * How far the tail is allowed to run past the window before the window is moved after it.
 *
 * Moving it is a state update in a layout effect, so doing it per message would double the renders
 * on the hot path for no benefit. With the slack, the window holds between one and one-and-a-third
 * steps and the move happens once per 40 messages.
 */
const WINDOW_SLACK = 40;

/** Below this many pixels from the end, the viewport counts as pinned to the bottom. */
const AT_BOTTOM_PX = 32;

/**
 * How long after the reader's last input on a transcript a scroll away from its end is still
 * theirs. See {@link readerIsScrolling}. A held pointer counts for as long as it is held.
 */
const READER_INPUT_MS = 800;

/** Keys that scroll a focused scroll box. Typing in a text field is not a reason to stop following. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Tab"]);

/**
 * **Only the reader stops a transcript following its end.**
 *
 * A `scroll` event cannot say who moved the viewport, and two very different things move it away
 * from the end: the reader, and **the browser clamping** `scrollTop` when the content gets shorter
 * for a moment. The clamp's event is delivered a frame later, by which time the content may have
 * grown back - so it reads exactly like a scroll-up. Measured against a real daemon tailing a
 * mirrored Claude session (`e2e/mirror-follows-tail.spec.ts`): the transcript collapses and regrows
 * within ~25ms whenever the round-history view re-reads its index or a round folds and unfolds, the
 * clamp's event arrived 348-700px from the end, and both this file's listener and assistant-ui's
 * took it for the reader leaving and stopped following - so every later tool call and paragraph of
 * a live session landed off-screen.
 *
 * Telling a clamp from a scroll by the geometry was tried first and is unsound: a shrink and regrow
 * between two `scroll` events leaves the endpoints identical. What a reader does that a clamp never
 * does is **touch the transcript**: a wheel, a touch, a pointer press or drag (held until release -
 * a scrollbar drag can outlast any window), a scroll key or a focus move inside it, or a press on
 * its round rail, which scrolls the viewport from beside it. So while following, a move away from
 * the end with none of that behind it is put back, and only the reader's own move ends it.
 *
 * **Per viewport**, so scrolling one open transcript cannot excuse a clamp in another. Listeners are
 * document-level and registered once, filtered to the transcript each event is aimed at.
 *
 * **What it cannot hear**, accepted knowingly: a browser's own find-in-page (the browser client's
 * Cmd+F; the desktop webview has none) and a screen reader's virtual cursor can scroll the page
 * without any DOM event. While a transcript is following its end, such a scroll is put back. A reader
 * who first scrolls the transcript themselves, or is not at the end, is unaffected.
 * `docs/known-limitations.md` says so.
 */
const readerInputAt = new WeakMap<Element, number>();
const heldViewports = new Set<Element>();
let readerInputListening = false;

/** The transcript viewport an input is aimed at: the one it is inside, or the one a rail dot drives. */
function viewportAimedAt(target: EventTarget | null): Element | undefined {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!element) return undefined;
  const own = element.closest(`[${VIEWPORT_ATTR}]`);
  if (own) return own;
  if (!element.closest("[data-round-dot]")) return undefined;
  // The rail and the viewport share a frame (`RoundNav`'s `viewportOf`): the nearest ancestor holding one.
  for (let up = element.parentElement; up; up = up.parentElement) {
    const viewport = up.querySelector(`[${VIEWPORT_ATTR}]`);
    if (viewport) return viewport;
  }
  return undefined;
}

function listenForReaderInput(): void {
  if (readerInputListening || typeof window === "undefined") return;
  readerInputListening = true;
  const mark = (event: Event) => {
    const viewport = viewportAimedAt(event.target);
    if (viewport) readerInputAt.set(viewport, performance.now());
    return viewport;
  };
  const options = { capture: true, passive: true } as const;
  // `click` as well as `pointerdown`: assistive technology activates a control with a click alone.
  for (const type of ["wheel", "touchstart", "touchmove", "focusin", "click"] as const) {
    window.addEventListener(type, mark, options);
  }
  window.addEventListener("pointerdown", (event) => {
    const viewport = mark(event);
    if (viewport) heldViewports.add(viewport);
  }, options);
  const release = () => {
    const now = performance.now();
    for (const viewport of heldViewports) readerInputAt.set(viewport, now);
    heldViewports.clear();
  };
  window.addEventListener("pointerup", release, options);
  window.addEventListener("pointercancel", release, options);
  // A release this window never hears - the press dragged out of it and let go elsewhere - would
  // otherwise leave the transcript "held" for good, excusing every later clamp. Losing the window
  // is as good as letting go.
  window.addEventListener("blur", release);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") release(); });
  window.addEventListener("keydown", (event) => {
    if (!SCROLL_KEYS.has(event.key)) return;
    const target = event.target as Element | null;
    if (event.key !== "Tab" && target?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return;
    mark(event);
  }, options);
}

/** Whether the reader is, or just was, acting on `viewport`. See {@link READER_INPUT_MS}. */
export function readerIsScrolling(viewport: Element, now = performance.now()): boolean {
  // A held transcript that has left the document is not held by anyone, and is not kept alive here.
  for (const held of heldViewports) if (!held.isConnected) heldViewports.delete(held);
  return heldViewports.has(viewport) || now - (readerInputAt.get(viewport) ?? Number.NEGATIVE_INFINITY) <= READER_INPUT_MS;
}

/**
 * Where the live window starts, given where the reader has asked it to start and how many messages
 * there are now.
 *
 * Two properties, and both are load-bearing:
 *
 * - **Output extends the window, it does not slide it.** The answer does not depend on `count`
 *   once the request is satisfiable, so a message appended below a reader who has scrolled up
 *   leaves every message they are looking at exactly where it was. Sliding after the tail is a
 *   separate, deliberate act - see {@link TranscriptRuntimeProvider} - taken only when nobody is
 *   looking at the messages that would be dropped.
 * - **It never slices past the end.** A pane retargeted at a shorter transcript keeps the request
 *   it accumulated on the previous one; without the clamp that renders an empty conversation.
 */
export function windowStart(requestedStart: number, count: number): number {
  return Math.max(0, Math.min(requestedStart, count - Math.min(WINDOW_STEP, count)));
}

/**
 * The window as it stands *this render*, which is where following the tail has to be decided.
 *
 * It used to be decided in a layout effect, and that is a whole commit too late. A transcript that
 * arrives all at once - a pane mounted before its backfill lands, a reconnect, a session switch -
 * goes from nothing to thousands of messages in one render, and the effect only moves the window
 * after the runtime has already been handed every one of them. One frame of exactly the cost the
 * window exists to avoid, on precisely the paths where the conversation is longest.
 *
 * `atBottom` is a scroll observation read during render, which is impure in the letter but not in
 * the spirit: it cannot change while a render is running, and re-reading it yields the same answer,
 * so a double-invoked render agrees with itself. The alternative - state - would re-render the whole
 * transcript on every scroll event, which is the thing the ref exists to avoid.
 *
 * {@link WINDOW_SLACK} is what keeps this from moving per message. Without it the head of the
 * window would change on every event, and the head's id is the id of the whole joined chunk, so
 * every message on screen would remount per token.
 */
export function liveWindowStart(requestedStart: number, count: number, atBottom: boolean): number {
  const tail = Math.max(0, count - WINDOW_STEP);
  if (atBottom && tail >= requestedStart + WINDOW_SLACK) return tail;
  return windowStart(requestedStart, count);
}

/**
 * The window may not begin on a tool result, so it begins on the nearest entry above one that is
 * not.
 *
 * A `{role:"tool"}` entry is not a message: `joinExternalMessages` folds it into the `tool-call`
 * part it names and **silently ignores it** when that call is not in the same chunk. So a window
 * whose first entries are results for calls above it renders nothing for them - which is right, the
 * calls are off-window - but a window made *entirely* of them renders nothing at all: no content, no
 * scrollbar, therefore no scroll event, therefore no way to ask for the calls, and the reader is
 * left staring at an empty transcript with no way back. 120 parallel tool calls followed by their
 * 120 results is the input that produces it.
 *
 * Backing off is bounded by the length of the run of results, and it guarantees the head of the
 * window is a real message with an id of its own - which is also what makes an extension always
 * visible to {@link WindowedMessages}, since the joined chunk takes its id from that head.
 *
 * Entry 0 can never be a tool entry (`convert.ts` only emits one when it has already emitted the
 * call it folds into), so the walk always terminates on a message.
 */
/**
 * Where the window's request goes after `conversation` may have grown at the **front**.
 *
 * `head` is the message that headed the window at the last commit. When it is now further down,
 * messages arrived above it: `prepended` is true, and the request moves down with it so the same
 * messages stay mounted — unless `accepted`, i.e. the reader asked for the prepend by reaching the
 * top (the scroll anchor keeps their place) or is at the bottom (following the tail does). Found by
 * identity, which the converter's memo keeps stable across a prepend.
 */
export function followPrepend(
  conversation: readonly ConverterMessage[],
  requestedStart: number,
  head: { message: ConverterMessage; index: number } | undefined,
  accepted: boolean,
): { request: number; prepended: boolean } {
  // Measured from where the head *was committed*, not from the request: a rail reveal lowers the
  // request without anything arriving, and that must not read as a prepend.
  if (head === undefined || conversation[head.index] === head.message) return { request: requestedStart, prepended: false };
  const moved = conversation.indexOf(head.message, head.index);
  if (moved <= head.index) return { request: requestedStart, prepended: false };
  return { request: accepted ? requestedStart : requestedStart + (moved - head.index), prepended: true };
}

export function windowHead(messages: readonly ConverterMessage[], start: number): number {
  let head = start;
  while (head > 0 && messages[head]?.role === "tool") head -= 1;
  return head;
}

/**
 * The live window, shared between the component that decides it and the one that can see the
 * scroll box.
 *
 * They have to be two components. What is live is decided *above* the runtime - that is the point,
 * the library must not be handed the whole conversation - and the only thing that knows whether the
 * reader is at the top or the bottom of the scrollback is inside the viewport, several layers down.
 */
interface TranscriptWindow {
  /** How many messages sit above the window; 0 when the whole conversation is live. */
  start: number;
  /**
   * Which conversation the window belongs to. Carried so that a pending scroll anchor captured in
   * one transcript is thrown away rather than applied to the next one in a reused pane.
   */
  sessionId: string;
  /**
   * Whether the reader is at the end, as of the last time the viewport actually scrolled.
   *
   * A ref rather than state, so that scrolling re-renders nothing: the answer is only ever
   * consulted when the window wants to move.
   *
   * Read from the scroll listener rather than measured at the moment the window wants to move, and
   * that is not a detail: by the time a commit's effects run, the new message is already in the
   * layout but the viewport's own stick-to-bottom has not run yet, so a live measurement reports
   * the height of the new content as distance from the bottom and concludes the reader has scrolled
   * away - every single time. Measured that way the window never moved at all.
   */
  atBottom: MutableRefObject<boolean>;
  /** Mount one more step upwards, from wherever the window currently starts. */
  extend: () => void;
  /**
   * Every round in the **conversation**, not in the window — the nav rail's index.
   *
   * Published from here because here is the only place that holds the whole conversation: everything
   * below the runtime sees a slice. See {@link indexRounds} for why it is a cheaper pass than
   * `splitRounds` rather than the same one run twice.
   */
  rounds: readonly RoundStub[];
  /**
   * Mount far enough back that the message at `index` is on screen, for a rail click on a round the
   * window is holding back.
   *
   * Distinct from {@link extend}, which steps a fixed amount and knows nothing about a destination.
   * Jumping thirty rounds up would otherwise mean pressing a dot and watching nothing happen, since
   * the element the rail scrolls to is not in the document.
   */
  reveal: (index: number) => void;
  /**
   * What a rail dot's hover panel says about its round: question, final answer, when.
   *
   * Resolved on hover, never per event: the panel for one dot is all anybody reads at once, and the
   * answer needs the per-part pass {@link rounds} keeps off the index. From the conversation when the
   * round is in it, else from the daemon's round index, whose previews carry the same three things.
   */
  describe: (round: RoundStub) => RoundSummary | undefined;
  /**
   * A rail reveal whose scroll has not been observed yet.
   *
   * The one condition under which {@link atBottom} being false is *not* an observation about where
   * the reader is: `reveal` clears that ref before the round it names is even mounted, so for the
   * window between the press and the scroll `scrollToRound` performs, the two disagree while the
   * library is still right about the end. Two independent ends, because neither covers the other —
   * the viewport's own `scroll` listener when the scroll arrives, the same event that would have
   * cleared it had the reader scrolled there by hand, and `WindowedMessages`' guard on the first
   * commit after the press, which is what bounds a reveal that is superseded or that mounts
   * nothing. See that guard for what the flag gates, and #1176 for the stale-ref case a guard on
   * `atBottom` alone gets wrong.
   */
  revealInFlight: MutableRefObject<boolean>;
  /**
   * The reader has reached the top of everything this client holds. See
   * {@link TranscriptRuntimeProvider}'s `onReachedStart`.
   *
   * A **ref** rather than the callback, for the same reason {@link atBottom} is one: the scroll
   * listener that calls it is installed by an effect keyed on this context's members, and a parent
   * passing an inline arrow would otherwise re-subscribe it on every render.
   */
  reachedStart: MutableRefObject<(() => void) | undefined>;
}

/**
 * What a transcript thread rendered with no runtime provider above it gets: the whole conversation,
 * and no way to ask for more. The honest default - nothing would be able to satisfy the request.
 */
const WHOLE_CONVERSATION: TranscriptWindow = {
  start: 0,
  sessionId: "",
  atBottom: { current: true },
  extend: () => {},
  rounds: [],
  reveal: () => {},
  describe: () => undefined,
  revealInFlight: { current: false },
  reachedStart: { current: undefined },
};

const WindowContext = createContext<TranscriptWindow>(WHOLE_CONVERSATION);

/**
 * **How many messages this pane has sent**, so the scroll box can take the reader to the end.
 *
 * Sending is the one moment a chat must show the end whatever the reader was doing - their own
 * message is what they want to see land, and the reply follows it. assistant-ui does that on its
 * `thread.runStart` event, which an external-store runtime like this one never fires, so a reader
 * scrolled up into history sent a message and stayed there. `onNew` lives above the viewport's
 * store, so the send is counted here and `WindowedMessages`, which holds that store, acts on it.
 */
const SentContext = createContext(0);

export function TranscriptRuntimeProvider({
  events,
  sessionId,
  onSend,
  attachments,
  disabled = false,
  viewerUserId,
  ownsUnattributed = false,
  unattributedAuthor,
  ownsLocalInstallTurns = false,
  onlyHumanIsReader = false,
  externalSends = 0,
  onReachedStart,
  logLevel = DEFAULT_LOG_LEVEL,
  roundHistory,
  responseIdentity = EMPTY_IDENTITY,
  liveReplies,
  evidenceBinding,
  children,
}: {
  events: readonly SessionEventMsg[];
  evidenceBinding?: TranscriptEvidenceBinding | undefined;
  roundHistory?: RoundHistoryState | undefined;
  responseIdentity?: ResponseIdentity | undefined;
  liveReplies?: { key: string; events: readonly SessionEventMsg[]; lastSeq: number } | undefined;
  sessionId: string;
  /** Omitted for a read-only transcript (archives, and any view with no controller). */
  onSend?: ((text: string, reviewable?: boolean) => void) | undefined;
  /**
   * Turns a pasted or dropped file into something the session can be told about.
   *
   * Absent for a transcript with nowhere to put bytes - the archive reader, and any session whose
   * working directory we do not know - and its absence is what the composer reads to decide whether
   * to offer a paperclip at all: `capabilities.attachments` is exactly `!!adapters.attachments`.
   */
  attachments?: AttachmentAdapter | undefined;
  disabled?: boolean;
  /**
   * The reader, so their own turns can be told from the other humans' in a shared session. See
   * `viewer.tsx` for how an absent id is treated; `selectViewerUserId` is where callers get it.
   */
  viewerUserId?: string | undefined;
  /**
   * The quietest machinery row this transcript draws. See `SessionState.logLevel`.
   *
   * **A prop and not a store read**, which is the same constraint `onReachedStart` records one
   * field down: this component imports no store, deliberately, and that is what lets the archive
   * reader mount it with no controller behind it. Defaulted so the fixtures and the seven suites
   * that drive this directly keep working unchanged.
   */
  logLevel?: LogLevel | undefined;
  /**
   * Whether turns that name no author are the reader's. True for a session CADRE is not executing on
   * a machine the reader owns, where the unnamed human at the keyboard is the reader; see
   * `viewer.tsx`.
   */
  ownsUnattributed?: boolean;
  /**
   * Who typed the turns that name no author, when the session can say. The machine's owner; see
   * `ViewerIdentity.unattributedAuthor`, and `SessionPanel` for how it is derived.
   */
  unattributedAuthor?: { userId?: string | undefined; name?: string | undefined } | undefined;
  /** Turns a local CADRE install wrote are the reader's. See `ViewerIdentity.ownsLocalInstallTurns`. */
  ownsLocalInstallTurns?: boolean;
  /** Every human turn is the reader's (a local context). See `ViewerIdentity.onlyHumanIsReader`. */
  onlyHumanIsReader?: boolean;
  /**
   * Sends this pane made **outside the composer**, as a running count - the queue strip's "send now".
   * Each one takes the reader to the end like a composer send does. See `SentContext`. A plugin's
   * turn is deliberately not one: it is not the reader acting, and must not pull them off what they
   * are reading.
   */
  externalSends?: number;
  /**
   * The reader has reached the top of everything this client holds.
   *
   * Called from the scroll listener that used to simply *stop* there. `start === 0` means the
   * window is showing the oldest message in `events`, and for a live session that is not the oldest
   * message in the conversation: the daemon's replay ring holds 1000 events and evicts from the
   * front, and the mirror's own first read of the transcript takes the last 1 MiB. So the top of
   * the scrollback was a dead end, and this is where it stops being one -- see `session.history`.
   *
   * Called **repeatedly** while the reader sits at the top, so the implementation has to be
   * idempotent and cheap once there is nothing left to fetch. `Controller.loadOlderHistory` is:
   * it resolves without a round trip once a page has reported the start of the conversation. The
   * transcript deliberately does not serialize the calls itself - {@link Anchor.awaited} says why a
   * lock held on this side, across a request whose failure it cannot observe, would disable
   * scroll-up paging outright - so gating one page in flight is the caller's job
   * (`SessionPanel`'s `fetchingOlder`).
   *
   * Absent for a transcript with nothing behind it -- the archive reader, and every test fixture --
   * which is what keeps this component free of a controller dependency.
   */
  onReachedStart?: (() => void) | undefined;
  children: ReactNode;
}) {
  // Per transcript, and never a module constant: the memo holds the previous conversion, so two
  // transcripts sharing one would each throw away the other's identities on every event.
  const convert = useMemo(() => createMessageMemo(), []);
  const responseReveal = useResponseReveal(liveReplies?.key ?? sessionId, liveReplies?.events, liveReplies?.lastSeq ?? -1);
  const identityContext = useMemo(() => ({ identities: responseIdentities(events, responseIdentity), fallback: responseIdentity }), [events, responseIdentity]);
  // Whole-array, always: tool pairing, orphan detection and id uniqueness all need to see every
  // event (see `convert.ts`), and a window over the *events* would turn a result whose call sits
  // above the window into a fabricated "unknown tool" line. It is the messages that are windowed,
  // one step later, and the memo is what keeps their identities stable across the slice.
  const conversation = useMemo(
    () => convert(events, sessionId, logLevel),
    [convert, events, sessionId, logLevel],
  );

  /**
   * Where the reader has asked the window to start. Only ever *behind* what is rendered: the window
   * itself is derived below, and this is written back to it after the fact, so that a reader who
   * expanded it keeps the expansion across the events that follow.
   */
  const [requestedStart, setRequestedStart] = useState(() => Math.max(0, conversation.length - WINDOW_STEP));
  const atBottom = useRef(true);
  /** The message that headed the window at the last render, for the prepend rule above `start`. */
  const headRef = useRef<{ message: ConverterMessage; index: number } | undefined>(undefined);
  /**
   * Whether a rail reveal has been asked for and its scroll has not been observed yet.
   *
   * The one condition under which {@link atBottom} being false is *not* an observation about where
   * the reader is: `reveal` clears that ref before the round it names is even mounted, so for the
   * window between the press and the scroll `scrollToRound` performs, the two disagree while the
   * library is still right about the end. Cleared by the viewport's own `scroll` listener — the same
   * event that would have cleared it had the reader scrolled there by hand. See
   * {@link WindowedMessages}' store guard for what it gates, and #1176 for the stale-ref case that
   * a guard on `atBottom` alone gets wrong.
   */
  const revealInFlight = useRef(false);
  /**
   * The scroll listener's copy of {@link onReachedStart}, through a ref.
   *
   * The effect that installs the listener is keyed on `[start, sessionId, atBottom, extend]`, and
   * adding a callback to that list would re-subscribe on every render of any parent that passes an
   * inline arrow -- which `SessionPanel` does. A ref keeps the identity stable and the callback
   * current, which is the pair a scroll handler needs.
   */
  /**
   * Set when the reader reached the top and asked for older transcript, until that prepend is seen.
   * A prepend the reader asked for is mounted where they are (the scroll anchor in
   * `WindowedMessages` keeps their place); one nobody asked for is not. See {@link headRef}.
   */
  const pulled = useRef(false);
  const reachedStart = useRef(onReachedStart);
  reachedStart.current = roundHistory?.extend ?? (onReachedStart === undefined ? undefined : () => {
    pulled.current = true;
    onReachedStart();
  });
  /** The conversation this window's state belongs to; see the reset below. */
  const windowedSession = useRef(sessionId);
  /** The last *committed* window start, so `extend` can step from it without re-creating itself. */
  const committedStart = useRef(0);

  /**
   * A different conversation in a reused pane brings its predecessor's window with it, and a window
   * the previous reader had expanded would make the new transcript live in full. Decided here rather
   * than in the effect that records it, for the reason given on {@link liveWindowStart}: an effect
   * is a commit too late, and that commit is the expensive one.
   */
  const retargeted = windowedSession.current !== sessionId;
  /*
    **A prepend nobody asked for must not change what is mounted.** History is now also read in the
    background (`Controller`'s history prefetch), so older messages can land at the front of
    `conversation` while the reader is scrolled half way up. The window counts from the front, so
    without this the same `requestedStart` would point at different messages and everything on
    screen would move. So the request follows the message that headed the window: it is found again
    by identity (the converter's memo keeps message identities stable) and the request moves down by
    however many messages arrived above it.

    Not at the bottom, where following the tail already keeps the reader's place, and where a short
    transcript with no scroll at all must still show what arrived. Not for a prepend the reader asked
    for by reaching the top: that one is mounted, and `WindowedMessages` anchors the scroll for it.
  */
  let request = requestedStart;
  if (roundHistory === undefined && !retargeted) {
    const followed = followPrepend(conversation, requestedStart, headRef.current, pulled.current || atBottom.current);
    if (followed.prepended) pulled.current = false;
    request = followed.request;
  }
  if (request !== requestedStart) setRequestedStart(request);
  const start = roundHistory === undefined ? windowHead(
    conversation,
    retargeted
      ? Math.max(0, conversation.length - WINDOW_STEP)
      : liveWindowStart(request, conversation.length, atBottom.current),
  ) : 0;
  /**
   * The slice the library sees. Memoized on the slice's own inputs rather than rebuilt per render:
   * `useExternalMessageConverter` keys its work on the identity of this array, so a fresh one per
   * render would re-chunk and re-join the window on every commit.
   */
  const windowed = useMemo(
    () => (start === 0 ? conversation : conversation.slice(start)),
    [conversation, start],
  );
  const messages = useExternalMessageConverter<ConverterMessage>({
    callback: IDENTITY,
    messages: windowed,
    isRunning: false,
  });

  /**
   * Record what was rendered. The window is derived, so this only writes the derivation back - it
   * never decides anything - which is what keeps `requestedStart` from springing back to a stale
   * expansion after the conversation has been replaced by a shorter one.
   */
  useLayoutEffect(() => {
    if (windowedSession.current !== sessionId) {
      windowedSession.current = sessionId;
      atBottom.current = true;
      /*
        Belt and braces, and the store guard's own first line is what actually makes this path
        safe: it spends the flag on the first commit after the press, so a retarget can never see it
        still set. Cleared here anyway because a session change discards every premise the reveal
        was made under, including the one this flag stands for, and a reader should not have to
        reason about the other effect's timing to know that.
      */
      revealInFlight.current = false;
    }
    committedStart.current = start;
    const headMessage = conversation[start];
    headRef.current = headMessage === undefined ? undefined : { message: headMessage, index: start };
    if (start !== requestedStart) setRequestedStart(start);
  }, [start, requestedStart, sessionId, conversation]);

  /**
   * Stable across every event, so the viewport's scroll listener is bound once rather than rebound
   * per token. It steps from the *committed* start rather than from the requested one, because the
   * two differ whenever the window was derived rather than asked for - after a tail slide, after a
   * retarget, after a clamp - and stepping from a stale request could resolve to the window already
   * on screen, leaving the reader scrolling into a top that never moves.
   */
  const extend = useCallback(() => {
    setRequestedStart(Math.max(0, committedStart.current - WINDOW_STEP));
  }, []);

  /**
   * The rail's index of the whole conversation.
   *
   * Memoized on the conversation like everything else derived from it — but that memo alone is not
   * enough, and an independent review pass was right to say so: a live transcript hands this a new
   * array on every event, so the memo misses per token and the scan runs over the *whole*
   * conversation each time. The cache is what makes the miss cheap; see {@link indexRounds} for why
   * the expensive part is `firstLine` rather than the walk.
   *
   * A `useRef` rather than a module-level cache, so it dies with the pane instead of outliving every
   * conversation the app has ever opened.
   */
  const stubCache = useRef<WeakMap<RoundMessageLike, RoundStub>>(new WeakMap());
  const rounds = useMemo(
    () => (roundHistory !== undefined ? EMPTY_ROUNDS : indexRounds(conversation as readonly RoundMessageLike[], stubCache.current)),
    [conversation, roundHistory],
  );

  /**
   * Mount back to a message the window is holding behind, for a rail jump.
   *
   * **`atBottom` has to be cleared, and forgetting it makes this silently do nothing.** The window is
   * derived through {@link liveWindowStart}, which slides straight back to the tail while the reader
   * is pinned to the end — so a request to mount 4,000 messages earlier, made from the bottom of a
   * live transcript, would be granted and revoked in the same render. Writing the ref is not a lie
   * about where the reader is: pressing a dot in the rail *is* leaving the end, and the scroll that
   * follows is what makes it true a frame later.
   *
   * `Math.min`, so a jump never *shrinks* the window under a reader who has already opened more of it.
   *
   * # What this costs, said out loud
   *
   * The window is a **suffix** (`conversation.slice(start)`), so mounting a round means mounting
   * everything after it too: pressing the first dot of a five-thousand-message conversation mounts
   * all five thousand. A review pass raised that as a defect and it is worth answering rather than
   * only noting, because the answer is the design's and not this function's.
   *
   * {@link WindowedMessages} already accepts exactly this trade for `extend`, in as many words: "a
   * reader who scrolls to the beginning of a 5,000-message transcript ends up with what the whole
   * transcript used to cost on arrival. That is deliberate — 'the reader asked for all of it' is a
   * different case from 'the agent emitted a token'." A rail jump is the same request arriving by
   * one click instead of forty scrolls, and there is no cheaper way to *show* that round: any route
   * to it mounts the same suffix.
   *
   * Bounding it would mean a windowing scheme with two edges rather than one — a real change, with a
   * scroll-anchoring problem at each end — and is not something to smuggle in behind a nav rail.
   */
  const reveal = useCallback((index: number) => {
    atBottom.current = false;
    revealInFlight.current = true;
    setRequestedStart((current) => Math.min(current, Math.max(0, index)));
  }, []);

  /*
    Refs, so the function is stable and a streamed token does not re-render every dot: it is read
    only when a panel opens, and then it wants whatever is current.
  */
  const conversationRef = useRef(conversation);
  conversationRef.current = conversation;
  const roundHistoryRef = useRef(roundHistory);
  roundHistoryRef.current = roundHistory;
  const describe = useCallback((round: RoundStub): RoundSummary | undefined => {
    const messages = conversationRef.current as readonly RoundMessageLike[];
    const at = round.key === "" ? round.index : messages.findIndex((message) => message.id === round.key);
    const local = at < 0 ? undefined : roundSummaryAt(messages, at);
    if (local !== undefined) return local;
    const indexed = roundHistoryRef.current?.byId.get(round.key);
    if (indexed === undefined) return undefined;
    // An indexed round's key is the daemon's id, not a message id; once its events are loaded the
    // conversation holds it under its prompt's message key, and says at least what the preview does.
    const opening = indexed.prompt ?? indexed.head;
    const loaded = messages.findIndex((message) => message.id === roundMessageKey(sessionId, opening.seq));
    return (loaded < 0 ? undefined : roundSummaryAt(messages, loaded)) ?? indexedRoundSummary(indexed);
  }, [sessionId]);

  const liveWindow = useMemo<TranscriptWindow>(
    () => ({ start, sessionId, atBottom, extend: roundHistory?.extend ?? extend,
      rounds: roundHistory?.rounds ?? rounds,
      reveal: roundHistory === undefined ? reveal : (index: number) => {
        atBottom.current = false;
        revealInFlight.current = true;
        roundHistory.reveal(index);
      }, describe, reachedStart, revealInFlight }),
    [start, sessionId, extend, rounds, reveal, roundHistory, describe],
  );

  const evidenceRegistration = useRef<EvidenceComposerRegistration | undefined>(undefined);
  const retainedEvidenceGuards = useRef<EvidenceComposerRegistration[]>([]);
  const [evidenceGate, setEvidenceGate] = useState<{ blocked: boolean; problem?: string }>({ blocked: false });
  const [composerSends, setSent] = useState(0);
  // A send this pane made outside the composer (the queue strip's "send now"), counted by the caller.
  const sent = composerSends + externalSends;
  const onNew = useCallback(
    async (message: AppendMessage) => {
      if (!onSend) return READ_ONLY_ON_NEW();
      const dispatchGuards: (() => void)[] = [];
      retainedEvidenceGuards.current = retainedEvidenceGuards.current.filter(guard => guard.retained());
      if (evidenceBinding || evidenceRegistration.current || retainedEvidenceGuards.current.length) {
        try {
          for (const guard of retainedEvidenceGuards.current) {
            const dispatch = await guard.beforeSend(firstText(message, false), message.attachments);
            if (dispatch) dispatchGuards.push(dispatch);
          }
          const registration = evidenceRegistration.current;
          if (!registration) throw new Error("This evidence composer is unavailable");
          const dispatch = await registration.beforeSend(firstText(message, false), message.attachments);
          if (dispatch) dispatchGuards.push(() => {
            if (evidenceRegistration.current !== registration) throw new Error("This evidence composer changed before Send");
            dispatch();
          });
          for (const check of dispatchGuards) check();
        }
        catch (error) {
          setEvidenceGate({ blocked: true, problem: error instanceof Error ? error.message : "Evidence draft persistence failed" });
          throw error;
        }
      }
      const text = withAttachments(firstText(message), message);
      if (text.length > 0) {
        if (message.attachments?.length) onSend(text, false);
        else onSend(text);
        setSent((n) => n + 1);
      }
    },
    [onSend, evidenceBinding],
  );

  const adapter = useMemo(
    () => ({
      messages,
      onNew,
      isDisabled: disabled || onSend === undefined,
      // Spread rather than always present, because `capabilities.attachments` is
      // `!!adapters.attachments`: passing the key with `undefined` behind it is the same as not
      // passing it, but writing it that way invites someone to "simplify" it into a truthy object.
      ...(attachments !== undefined ? { adapters: { attachments } } : {}),
    }),
    [messages, onNew, disabled, onSend, attachments],
  );
  const runtime = useExternalStoreRuntime(adapter);
  useEffect(() => {
    if (!evidenceBinding) return;
    const registration = evidenceComposers.register({ scope: evidenceBinding.scope, sessionId,
      current: evidenceBinding.current,
      snapshot: () => runtime.thread.composer.getState(),
      setText: text => runtime.thread.composer.setText(text),
      subscribe: listener => runtime.thread.composer.subscribe(listener),
      blocked: (blocked, problem) => setEvidenceGate({ blocked, ...(problem ? { problem } : {}) }),
    });
    evidenceRegistration.current = registration;
    return () => {
      registration.dispose();
      // Keep old custody fences separate from the active binding. Reviewed discard can
      // release these detached guards without leaving the current composer unreachable.
      if (registration.retained()) retainedEvidenceGuards.current.push(registration);
      if (evidenceRegistration.current === registration) evidenceRegistration.current = undefined;
    };
  }, [runtime, sessionId, evidenceBinding]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ResponseRevealContext.Provider value={responseReveal}>
      <ResponseIdentityContext.Provider value={identityContext}>
      <RoundHistoryContext.Provider value={roundHistory}>
      <WindowContext.Provider value={liveWindow}>
      <SentContext.Provider value={sent}>
        <ViewerProvider
          userId={viewerUserId}
          ownsUnattributed={ownsUnattributed}
          unattributedAuthor={unattributedAuthor}
          ownsLocalInstallTurns={ownsLocalInstallTurns}
          onlyHumanIsReader={onlyHumanIsReader}
        >
          {/* Resolves this conversation's machine once for every file path rendered below it. A
              session the store does not know - an archive, read with no daemon behind it - yields
              no host, and the paths in it render as prose. See `fileLinks.tsx`. */}
          <TranscriptSessionProvider sessionId={sessionId}>
            <FileLinkProvider sessionId={sessionId}><EvidenceComposerGate.Provider value={evidenceGate}>{children}</EvidenceComposerGate.Provider></FileLinkProvider>
          </TranscriptSessionProvider>
        </ViewerProvider>
      </SentContext.Provider>
      </WindowContext.Provider>
      </RoundHistoryContext.Provider>
      </ResponseIdentityContext.Provider>
      </ResponseRevealContext.Provider>
    </AssistantRuntimeProvider>
  );
}

/**
 * Everything that is not a human turn: the agent's speech, its tool calls, and the `data-*` asides.
 *
 * All of it hangs off the left edge. The parts draw their own boxes (see `parts.tsx`) because one
 * chunked assistant message routinely mixes all three kinds, so there is no single bubble to draw
 * here. Consecutive agent output needs no grouping rule: `joinExternalMessages` has already merged
 * a contiguous run into this one message.
 */
function AssistantMessage() {
  const tr = useT();
  const id = useAuiState(selectMessageId);
  const content = useAuiState(selectMessageContent);
  const { expanded, tailMessageId, closingMessageId, lastMessageId, details } = useRoundState();
  const { sessionId } = useContext(WindowContext);

  /*
    The round's answer is decided across the whole round, so a message is told whether it owns the
    tail rather than working it out. `tailMessageId === undefined` means the round ended on work and
    nothing owns one - see `tailOwnerIndex`.
  */
  const slots = useMemo(
    () => planAgentRun(content, tailMessageId !== undefined && id === tailMessageId),
    [content, id, tailMessageId],
  );

  /*
    **A round that ended on work still shows what it was doing when it stopped.**

    Folding used to leave such a round as its header and nothing else: it has no answer, and every
    tool call is `intermediate`. So the round a reader most needs to look at — the one that was
    cancelled, interrupted, or whose process died — was the one that showed least. Its last act is
    the closest thing it has to an answer, so that one slot survives the fold and is drawn open; the
    rest of the work still folds away, which is what keeps this from being "stop folding".

    Only in the *closing* message, and only its final slot — `rounds.ts` decides which message that
    is, because a message cannot see its siblings.
  */
  const closes = closingMessageId !== undefined && id === closingMessageId;
  const lastSlot = slots.length - 1;
  let closingSlot = lastSlot;
  for (let i = lastSlot; i >= 0; i -= 1) {
    const candidate = slots[i];
    if (candidate?.kind === "tool-run" || candidate?.visibility !== "always") {
      closingSlot = i;
      break;
    }
  }
  const latestMessageId = closingMessageId ?? lastMessageId;
  /*
    The action row (#1027) goes under the round's **answer** — the message that owns the tail, or the
    closing one of a round that ended on work — which is where Codex draws it too. Under every
    agent message it would repeat once per tool run, and under a folded one it would hang beneath
    nothing. Branching from the answer keeps the whole round, which is the only cut the daemon makes.
  */
  const answers = (tailMessageId !== undefined && id === tailMessageId) || closes;

  return (
    <MessagePrimitive.Root className="group/message mt-2 flex w-full flex-col items-start gap-1.5">
      <SpeakerName name={tr(AGENT_SPEAKER_KEY)} />
      {slots.map((slot, position) => {
        const closing = closes && position === closingSlot;
        // `intermediate` is the only visibility a fold hides: `always` is an outcome, `tail` is the
        // answer, and `closing` is the last act of a round that never produced one. See
        // `ALWAYS_VISIBLE` in `rounds.ts` for why the first of those exists.
        if (slot.kind === "tool-run") {
          const first = content[slot.indices[0] ?? 0];
          const seenKeys = new Map<string, number>();
          return (
            <DisclosureBody key={`run-${slot.indices[0] ?? 0}`} open={expanded || closing} className="flow-root w-full min-w-0">
              <ToolRun
                toolCallId={toolCallIdOf(first) ?? `${id}:${slot.indices[0] ?? 0}`}
                sessionId={sessionId}
                summary={summarizeRun(slot.indices.map((index) => content[index]))}
                // The round's latest group: its message is the round's last work message, and no work follows it.
                latest={position === closingSlot && id === latestMessageId}
              >
                {slot.indices.map((index) => {
                  const rawKey = toolCallIdOf(content[index]);
                  const count = rawKey === undefined ? 0 : (seenKeys.get(rawKey) ?? 0);
                  if (rawKey !== undefined) seenKeys.set(rawKey, count + 1);
                  const partKey = rawKey === undefined ? `idx-${index}` : count === 0 ? rawKey : `${rawKey}#${count}`;
                  return <AssistantPart key={partKey} part={content[index]} partIndex={index} />;
                })}
              </ToolRun>
            </DisclosureBody>
          );
        }
        if (slot.visibility === "intermediate" && !closing) return (
          <DisclosureBody key={slot.index} open={expanded} className="flow-root w-full min-w-0">
            <AssistantPart part={content[slot.index]} partIndex={slot.index} />
          </DisclosureBody>
        );
        return <AssistantPart key={slot.index} part={content[slot.index]} partIndex={slot.index} />;
      })}
      {answers ? (
        <MessageActions messageId={id} side="assistant" text={messageText(content)} details={details} />
      ) : null}
    </MessagePrimitive.Root>
  );
}

/** Structural readers for the raw parts, matching the ones in `rounds.ts`. */
type RawCall = { toolCallId?: unknown };

function toolCallIdOf(part: unknown): string | undefined {
  const id = (part as RawCall | undefined)?.toolCallId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}


const selectMessageId = (state: { message: { id?: string } }): string => state.message.id ?? "";

/**
 * The message's parts.
 *
 * The one selector here that returns an object rather than a primitive, and it is safe for the
 * reason the primitive rule exists: `useAuiState` settles with `Object.is`, and this array's identity
 * changes exactly when the message's content does — which is when this message must re-render anyway.
 * The runtime holds one array per message and replaces it on change; it does not rebuild it per read.
 */
const selectMessageContent = (state: { message: { content?: readonly unknown[] } }): readonly unknown[] =>
  state.message.content ?? EMPTY_PARTS;

/** So a message with no parts yields a stable identity rather than a fresh `[]` every read. */
const EMPTY_PARTS: readonly unknown[] = [];

/**
 * Every message the runtime holds — which is the **window**, not the conversation.
 *
 * `TranscriptRuntimeProvider` hands the runtime a slice (see point 3 at the top of this file), so
 * this is exactly the set `unstable_useThreadMessageIds` enumerates and exactly what the rounds are
 * computed over. A round that straddles the top of the window is therefore reported as starting
 * where the window does; that is the same partial view the seam bar already tells the reader about.
 *
 * Returns the array itself, which the primitive rule above `selectAuthorId` would normally forbid.
 * Safe for the same reason `selectMessageContent` is: the runtime replaces this array when the thread
 * changes and hands back the same one when it has not, so `Object.is` settles.
 */
const selectThreadMessages = (state: { thread: { messages: readonly unknown[] } }): readonly unknown[] =>
  state.thread.messages;

/**
 * What the agent's turns are called when the transcript has to name a speaker.
 *
 * A key rather than the word, because the word would be resolved at import time and frozen there.
 * Both readers of it - the message heading above and `selectTail` below - look it up when they run.
 */
const AGENT_SPEAKER_KEY = "session.transcript.agentSpeaker" satisfies MessageKey;

/**
 * Who is speaking, on **every** turn - visibly when the design calls for a label, and to assistive
 * technology always.
 *
 * The visual design deliberately says who is speaking with side, colour and grouping: the reader's
 * own turns are filled and on the right, a run of turns by one person carries one heading, and the
 * agent gets no heading at all. Read linearly - which is how a screen reader reads it, and the only
 * way it can be read - none of that survives, so consecutive turns gave no clue whose they were.
 *
 * So the name is always in the accessibility tree and only sometimes on screen. `sr-only` rather
 * than a `title` or an `aria-label` on the bubble, because it has to be *read in sequence, before
 * the words*, which is exactly what a text node does and what a label on a container does not.
 */
function SpeakerName({
  name,
  userId,
  visible = false,
}: {
  name: string;
  /** Empty for a turn with no attributable author -- a mirrored transcript's, typically. */
  userId?: string;
  visible?: boolean;
}) {
  const label = <span data-turn-speaker className={visible ? "px-1 text-xs font-medium text-primary-ink" : "sr-only"}>{name}</span>;
  /*
    **Only the visible heading opens a card**, and the asymmetry is deliberate rather than an
    oversight. This name is `sr-only` on most turns -- the reader's own, and every continuation of a
    run -- so wrapping it unconditionally would put an invisible button into the tab order on every
    single turn in the transcript, which is a worse accessibility outcome than the one the sr-only
    name exists to fix. A screen-reader user reaches the same card from the `@mention` in the text,
    from the presence avatars, and from the machine's people list.

    An unattributed turn gets no card either: there is no id to open one for.
  */
  if (!visible || userId === undefined || userId === "") return label;
  return <SpeakerCard name={name} userId={userId}>{label}</SpeakerCard>;
}

/** Split out so `SpeakerName` can stay a plain function for the non-card path. */
function SpeakerCard({ name, userId, children }: { name: string; userId: string; children: ReactNode }) {
  const tr = useT();
  return (
    <UserCard userId={userId} label={tr("session.profile.openCardAria", { name })}>
      {children}
    </UserCard>
  );
}

/**
 * A human turn: **on the right, under the name of whoever typed it** — always, whosever it is.
 *
 * # Why the side no longer means anything
 *
 * It used to: the reader's own turns went right, everybody else's went left, and the agent was on
 * the left too. That reads well in a two-party chat and badly here, because a CADRE session is not
 * one. A shared session has several humans in it, and a *mirrored* one has turns that carry no
 * identity at all (`ownsUnattributed`) — so "left" meant three different things at once: another
 * person, an unattributed human, and the agent. A reader scanning the column could not tell a
 * colleague's prompt from the agent's reply by position, which is the one job position had.
 *
 * So position now says exactly one thing, and says it reliably: **right is a human, left is the
 * agent.** Who the human is comes from the name above the bubble and the fill behind it, which are
 * the two channels that can carry more than two values.
 *
 * # Which is why the name is now always drawn
 *
 * It was suppressed for the reader's own turns (the side said so) and for continuations. Neither
 * argument survives: the side no longer distinguishes people, so dropping the name on a run of
 * turns would leave a column of anonymous bubbles whose author changes silently in the middle. It
 * is a `UserCard` trigger wherever the turn carries an id, so the name answers "who is this" both
 * ways — read it, or click it.
 *
 * `grouped` still tightens the spacing, which is all it was ever really for.
 */
function UserMessage() {
  const tr = useT();
  const id = useAuiState(selectMessageId);
  const content = useAuiState(selectMessageContent);
  const sentAt = useAuiState((state) => {
    const round = state.message.metadata?.custom?.["round"] as { startedAt?: unknown } | undefined;
    const at = round?.startedAt;
    return typeof at === "string" ? at : undefined;
  });
  const { name, userId, mine, grouped, plugin, automation } = useUserTurn();
  return (
    <MessagePrimitive.Root
      className={cn("group/message relative flex w-full flex-col items-end gap-1", grouped ? "mt-1" : "mt-4")}
    >
      <SpeakerName name={humanSpeaker(tr, name, mine)} userId={userId} visible />
      <ComposedBy plugin={plugin} automation={automation} />
      <MessagePrimitive.Parts components={USER_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
      <MessageActions messageId={id} side="user" text={messageText(content)} align="end" sentAt={sentAt} />
    </MessagePrimitive.Root>
  );
}

/**
 * **Who composed this turn, when it was not the person whose name is above it.**
 *
 * The reason the attribution is a protocol field rather than a sender-side badge: a turn a plugin
 * typed arrives looking exactly like a turn the human typed — same role, same bubble — and the only
 * thing that separates them is this line. It draws in every viewer and after a restart, because what
 * it reads came with the event.
 *
 * # It reports; it does not attest
 *
 * `SessionInput.pluginOrigin` is a **claim by the sending client**, and the daemon cannot check it:
 * a plugin calls over the signed-in person's own socket, so the daemon has nothing to compare
 * against. Any signed-in client can put any plugin id there, and doing so implicates an installed
 * plugin in a turn the person did not see. Two consequences, both deliberate:
 *
 * - the label says **"reported by"**, not "verified" or "from" — a reader should not read this as
 *   provenance, because a claim rendered as a fact is a lie the UI told on someone else's behalf;
 * - the **id** is shown beside the name, unlike an author's, because a manifest's display name is
 *   the plugin's own claim about itself and the id is the half a reader can check against their own
 *   installed list.
 *
 * What it is genuinely for is the ordinary case: a turn the user *did* consent to, said honestly,
 * to every viewer. It is not a defence against a client that lies, and no rendering can make it one.
 */
function ComposedBy({ plugin, automation }: { plugin?: CadrePluginOrigin; automation?: string }) {
  const tr = useT();
  if (plugin === undefined && automation === undefined) return null;
  // One line, no markup: a manifest name is attacker-influenced and this is the host document.
  const label = plugin !== undefined
    ? tr("session.transcript.composedByPlugin", { plugin: plugin.name ?? plugin.pluginId })
    // A `"plugin"` event whose identity could not be read — an older peer, or a field the daemon
    // dropped. The class still says a machine composed it, which is the honest reading; naming no
    // plugin is better than inventing one.
    : automation === "reply_command"
      ? tr("misc.replyCommand.result")
    : automation === "plugin"
      ? tr("session.transcript.composedByPluginUnnamed")
      : automation === "goal_continuation"
        ? tr("session.transcript.composedByGoal")
        : automation === "loop_fire"
          ? tr("session.transcript.composedByLoop")
          // An `AutomationOrigin` this build has never heard of. Said as "automatically" rather than
          // named, which is what an open enum is for — a newer daemon's class still reads as *not a
          // person* here, which is the one thing this line must never get wrong.
          : tr("session.transcript.composedAutomatically");
  return (
    <p className="flex items-center gap-1.5 text-2xs text-muted-foreground" data-cadre-composed-by={plugin?.pluginId ?? automation}>
      <Plug className="h-3 w-3" aria-hidden />
      <span>{label}</span>
      {plugin === undefined ? null : <code className="font-mono">{plugin.pluginId}</code>}
    </p>
  );
}

/**
 * What to call the human whose turn this is.
 *
 * A mirrored transcript records no identity for whoever typed, so `name` is legitimately empty --
 * but `useUserTurn` fills it from the machine's owner where the session can say who that is, which
 * is the ordinary case now. The fallback is for the three situations where nobody can: the archive
 * reader, a relay too old to send the field, and an owner row the relay could not read.
 *
 * `t` is a parameter rather than the module-scope binding: the caller is a component, and taking the
 * hook's `t` is what re-renders this label when the language changes.
 */
function humanSpeaker(t: TFunction, name: string, mine: boolean): string {
  /*
    **The reader's own turns say "You"**, whatever name they were sent under. Everyone else is named.
    A name used to win here, on the grounds that a shared roster names everybody — but the name on a
    local turn is whatever this install happened to be called when it sent it, which for most people
    was its random id (`gui-4k2j9x`), and reading your own words under a stranger's handle is worse
    than a column that says "You" for you and names the rest.
  */
  if (mine) return t("session.transcript.you");
  if (name.length > 0) return name;
  /*
    **A person whose name nobody could establish** - a relay too old to send the machine owner, an
    owner row the relay could not read, or the archive reader. Said as an unknown *user*, never as
    the role noun "Human": a turn heads with who wrote it - You locally, a user name over a relay -
    and where that is not known the honest heading is that it is not, not a category. It still
    claims nothing more ("Another person" once asserted somebody *else*, which `mine` false never
    established).
  */
  return t("session.transcript.unnamedSpeaker");
}

const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage } as const;

/*
  `VIEWPORT_ATTR` moved to `useAnchoredToggle.ts` and is re-exported here.

  It marks the scroll box so the window's effects below can find it without knowing the tree between,
  and the rows *inside* the box now need the same lookup — an import of this module from `Round.tsx`
  or `parts.tsx` would close a cycle, so the constant lives in the leaf both sides can reach.
*/
export { VIEWPORT_ATTR };

/**
 * The id of the **first mounted message**, published on the window marker for readers outside.
 *
 * This is {@link WindowedMessages}'s own arrival signal, written where a component that cannot reach
 * the runtime can read it. `ArchivedSessionView` is that component: it prepends a page of archive
 * from *outside* the transcript, has to re-anchor the reader when it lands, and had nothing to key
 * on but the scroll box getting taller. A height is forgeable - a webfont settling changes it and
 * mutates nothing - so the anchor was spent on the reflow and the real prepend landed uncompensated
 * (the same class of defect as #498). An id is not forgeable by a reflow.
 *
 * **The head of what is mounted, which is a prepend *or* a window slide.** Growth below never moves
 * it, and neither does anything about layout; what does, besides a prepend, is {@link
 * liveWindowStart} dropping messages off the top once the conversation outgrows {@link WINDOW_STEP}
 * with the reader at the bottom. That is the residual the effect in {@link WindowedMessages} answers
 * with `start > saved.atStart`, and the one `ArchivedSessionView` answers with `data-holding-back`.
 * A reader of this attribute needs one of those; the id alone does not distinguish the two.
 *
 * Published from the marker's own render rather than from an effect, so the attribute and the
 * message nodes it describes land in the same commit; a reader watching for the attribute therefore
 * never sees it move ahead of the DOM it is a claim about.
 */
const HEAD_ATTR = "data-transcript-head";

/**
 * Where the reader was when they asked for more transcript, and what that answer was measured
 * against.
 *
 * `atStart` and `sessionId` are not bookkeeping: without them a step that never arrives, or a pane
 * retargeted mid-request, leaves a measurement that gets applied to a viewport it says nothing
 * about.
 */
interface Anchor {
  scrollHeight: number;
  scrollTop: number;
  /**
   * The box the restore actually puts back, and where it sat inside the viewport.
   *
   * The two heights above are the fallback for a viewport that had nothing to anchor to; this is
   * the measurement that answers "how far did the reader's content move", which is not the same
   * question as "how much taller did the document get" whenever anything reflows between the
   * capture and the restore. See `scroll-anchor.ts`.
   */
  content: ContentAnchor | undefined;
  /** The head id at capture time; the growth has arrived when it differs. */
  head: string | undefined;
  /** The window start at capture time; the request is void if the window has moved down instead. */
  atStart: number;
  /** The conversation at capture time; the request is void if the pane now shows another. */
  sessionId: string;
  /**
   * Whether the growth this anchor waits for is a **network round trip** rather than the next
   * render, and therefore may never arrive at all.
   *
   * The two things that can push the reader's content down are not alike, and treating them alike
   * is what left the `session.history` prepend uncompensated. `extend()` is a `setState`: the
   * anchor it captures is consumed on the very next commit, so "an anchor exists" is a safe
   * one-in-flight lock. `reachedStart()` is a fetch: the page can be **refused**
   * (`Controller.loadOlderHistory` rejects with no `machineId` behind the session), can **time
   * out**, can come back **empty**, or can be superseded by the pane retargeting - and a lock held
   * across all four would disable scroll-up paging permanently and silently, which is worse than
   * the jump it was meant to fix.
   *
   * So this flag splits the two rules that were previously one:
   *
   * - **Serializing.** A `false` anchor blocks the next request, because a second synchronous step
   *   would measure the viewport the first is about to change. A `true` one blocks nothing:
   *   `onReachedStart` is documented to be idempotent and is already gated to one page in flight by
   *   its caller (`SessionPanel`'s `fetchingOlder`), which is where a network lock belongs -- it is
   *   the side that knows whether the request settled.
   * - **Re-measured, not remembered.** A `true` anchor is refreshed from the live viewport on every
   *   scroll event, so however long the page takes it describes where the reader is *now* rather than
   *   where they were when they reached the top. It is refreshed *before* the exits below, which is
   *   the half that matters: within {@link WINDOW_LOOKAHEAD_PX} the branch further down re-captures
   *   anyway, so the only place this rule is observable is a reader who has scrolled **past** the
   *   lookahead while their page was in flight - and without it they are restored to a place they
   *   left, by exactly the distance they travelled. `e2e/history-prepend.spec.ts` poses that.
   * - **Dropped once the reader is back at the end**, whose reach is narrower than it looks and is
   *   worth stating so nobody re-derives it. It changes no restore: the refresh above has by then
   *   measured them *at* the end, so the arithmetic preserves that and puts them back there either
   *   way - and assistant-ui's own stick-to-bottom, which re-pins on any mutation while it believes
   *   it is at the bottom, would cover it a second time. What the drop is actually for is the
   *   `ResizeObserver` below, which stands down while **any** anchor is pending: without the drop, a
   *   page in flight would disable the viewport's follow-the-end-on-resize for the whole round trip
   *   (up to `fsTimeoutMs` for one that never answers), and that observer exists for a measured
   *   clipping defect. No test covers the clause on its own, precisely because both of the paths that
   *   would show it are masked by the library re-pinning.
   *
   * What is left of the failure modes is bounded rather than absent: a `true` anchor whose page never
   * lands survives until the reader returns to the bottom or the pane retargets, and would be spent
   * on a *later* prepend. That costs at most one mis-restore of the height the transcript gained
   * meanwhile, and the re-measure above is what keeps it to that -- nothing is disabled, and the next
   * scroll still asks.
   *
   * **The one thing that would make a long-lived anchor unsafe is `ids[0]` changing for a reason that
   * is not a prepend**, since the restore below would spend the anchor on it. Reviewed, and it cannot
   * happen on the live path: `store.ts`'s `insertBySeq` only ever inserts, the client's `transcripts`
   * array has no cap and evicts nothing (the ring that does is the *daemon's*, which is why
   * `session.history` exists at all), and a negative-`seq` out-of-band refusal is explicitly appended
   * rather than sorted to the front. The one path that empties it is `removeMachineSessions`, which
   * replaces the whole pane with `SessionPanel`'s "no longer available" panel, clamps the restore to
   * `0`, and affects the synchronous anchor identically -- so it is the existing arrival signal's
   * residual and not this flag's.
   */
  awaited: boolean;
}

/**
 * Every message the runtime holds - which is the window, and nothing else.
 *
 * This component mounts all of them on purpose. It is the *runtime* that is windowed, one layer up
 * in {@link TranscriptRuntimeProvider}, because the expensive thing about a long transcript is not
 * its DOM but what assistant-ui builds per message in the thread. Holding messages back here while
 * handing the library all of them - which is what this used to do - removed the cheap half of the
 * cost and left the linear one. What is left here is the half only the scroll box can do: notice
 * where the reader is, and ask for more.
 *
 * The window's start moves in two ways, and the difference between them is the whole design.
 *
 * **Down, after the tail** - so that a session streamed into for an hour holds a window rather than
 * an hour. Only ever while the viewport is pinned to the bottom, which is exactly when the messages
 * leaving the top are ones nobody is looking at; after the move the content above shrinks and the
 * browser keeps the view at the end, so there is nothing to compensate for. A reader who has
 * scrolled up anywhere fails that test, and their window simply grows downwards instead.
 *
 * **"The browser keeps the view at the end" is only true because the viewport disables scroll
 * anchoring.** It was not, and the sentence above was false: Chromium's default `overflow-anchor`
 * preserves the reader's visual position when content is removed above them, which pulls the view
 * *off* the end rather than leaving it there. See the `[overflow-anchor:none]` on the viewport for
 * the measurements. The assumption is recorded here because it is the kind that reads as obviously
 * correct and is silently load-bearing.
 *
 * **Up, on demand** - when the reader reaches the top of what is held. That does move everything
 * down, which is why the scroll offset is re-anchored in a layout effect against the height the
 * content gained: without it, mounting a step would throw away the reader's place, which is the
 * thing they were scrolling to find.
 *
 * This is windowing, not virtualization: there are no spacers, no measured heights and no estimate
 * to be wrong about, and a reader who scrolls to the beginning of a 5,000-message transcript ends
 * up with what the whole transcript used to cost on arrival. That is deliberate - "the reader asked
 * for all of it" is a different case from "the agent emitted a token", and only the second one is
 * per-token.
 */
function WindowedMessages({
  rounds,
  runningKey,
  unsettledKey,
  onLaterLoadingChange,
}: {
  rounds: readonly Round[];
  runningKey: string | undefined;
  /** The one round whose `running === false` is an absence rather than a fact. See `TranscriptThread`. */
  unsettledKey: string | undefined;
  onLaterLoadingChange: (loading: boolean) => void;
}) {
  const ids = unstable_useThreadMessageIds();
  const identityContext = useContext(ResponseIdentityContext);
  const { start, sessionId, atBottom, extend, reachedStart, revealInFlight } = useContext(WindowContext);
  const marker = useRef<HTMLDivElement>(null);
  /** Scroll metrics captured just before a step is asked for; consumed by the layout effect. */
  const anchor = useRef<Anchor | undefined>(undefined);
  /** The id at the top of what is mounted, so the scroll listener can read it without a rebind. */
  const head = useRef(ids[0]);
  /*
    **The library's idea of where the reader is, which is not ours and has to be told.**

    A window extension or a rail reveal grows the scroll box by tens of thousands of pixels in one
    commit. The library's `ResizeObserver` sees that growth, reads `isAtBottom` out of its own store
    — the store has not been told anything, and its last answer was "yes" — and pins the reader to
    the new end with `scrollToBottom("instant")`. Measured on `session-rounds-windowed`: a press on
    the first dot mounted 90 rounds, the reveal's own `scrollTo({ top: 24 })` ran, and the library
    then scrolled to `scrollHeight` 27646 — a 27622px override, leaving the pane at the very bottom
    and the round it was asked for 26975px above it. That is the whole of
    `round-jump.spec.ts`'s "mounts a round the window is holding back" and of the last-dot blank
    band before it, and it is deterministic rather than load-dependent: the ordering above holds on
    every machine, which is why the offset is byte-identical across three CI retries.

    **Our own `atBottom` is not enough, and both halves of that matter.** The ref is the one the
    window's arithmetic reads, and it *was* cleared — `reveal` clears it, which is why the window
    grew at all. The library keeps a second copy in its zustand store, written from its own scroll
    handler, and nothing in this file had ever written that one. Clearing the ref while leaving the
    store set is what made the jump look like it worked: the window was right and the scroll was
    immediately undone.

    **Cleared while the end is the wrong place, and the one thing about this that is not measured.**
    The clear has to land before the library's observer callback is *delivered* — that delivery, and
    not any React effect, is what pins. A layout effect runs inside the commit, before control
    returns to the browser, so it is the stricter of the two choices; a *passive* effect was tried as
    well and the spec passed that way too, so this file does not claim the distinction is
    load-bearing.

    **It cannot fight the tail, and the guard is what makes that true rather than a claim about
    `atBottom`.** While the reader is following the newest output their own scroll sets
    `atBottom.current` true and no reveal is in flight, so the effect returns at its first line and
    the store is left exactly as the library wrote it. The two copies only disagree in the window
    between a reveal and the scroll it asked for, which is the window this exists to close — and
    that window, not "our ref says we are away from the end", is what the first line now names.
  */
  const viewportStore = useThreadViewportStore();
  /*
    **A send takes the reader to the end.** Through the library's own `scrollToBottom`, not a write
    to `scrollTop`: it plants a bottom-scroll *intent* that keeps chasing the end while the sent
    message and the reply arrive (each grows the content after this runs), and that a scroll-up
    gesture cancels - so a reader who sends and then scrolls up is left alone again. `atBottom` is
    set too, so the resize observer below follows the growth with it. See `SentContext`.
  */
  const sent = useContext(SentContext);
  const indexedHistory = useContext(RoundHistoryContext);
  const indexedHistoryRef = useRef(indexedHistory);
  indexedHistoryRef.current = indexedHistory;
  const laterLoading = useRef(false);
  const laterTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const laterPageKey = indexedHistory?.events[0]?.seq;
  const hideLaterStatus = useCallback(() => {
    if (laterTimer.current !== undefined) {
      clearTimeout(laterTimer.current);
      laterTimer.current = undefined;
    }
    onLaterLoadingChange(false);
  }, [onLaterLoadingChange]);
  const releaseLaterLoad = useCallback(() => {
    laterLoading.current = false;
    hideLaterStatus();
  }, [hideLaterStatus]);
  const beginLaterLoad = useCallback(() => {
    const history = indexedHistoryRef.current;
    if (!history?.hasLater || laterLoading.current) return;
    laterLoading.current = true;
    onLaterLoadingChange(true);
    history.advance();
    // `advance` is synchronous today, but keep a failed or no-op page from stranding the gate.
    laterTimer.current = setTimeout(releaseLaterLoad, 2_000);
  }, [onLaterLoadingChange, releaseLaterLoad]);
  useEffect(() => {
    // The page is mounted synchronously; hide the status once its first event changes, but keep the
    // gate armed until the reader leaves and reaches the new edge again.
    hideLaterStatus();
  }, [hideLaterStatus, laterPageKey]);
  useEffect(() => () => {
    if (laterTimer.current !== undefined) clearTimeout(laterTimer.current);
  }, []);
  const cachedViewport = useRef<HTMLElement | null>(null);
  const getViewport = useCallback((): HTMLElement | null => {
    const cached = cachedViewport.current;
    if (cached !== null && cached.isConnected && marker.current !== null && cached.contains(marker.current)) {
      return cached;
    }
    const found = marker.current?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`) ?? null;
    cachedViewport.current = found;
    return found;
  }, []);
  useLayoutEffect(() => {
    const viewport = getViewport();
    if (!viewport || !atBottom.current || !indexedHistory?.hasLater || laterLoading.current) return;
    // A page shorter than the viewport has no scroll event at its end; treat its visible end as the
    // same boundary the old button represented.
    if (viewport.scrollHeight - viewport.clientHeight <= AT_BOTTOM_PX) beginLaterLoad();
  }, [beginLaterLoad, getViewport, indexedHistory?.hasLater, laterPageKey, atBottom]);
  // Correct the new DOM before paint; observers run too late to hide a handoff's wrong offset.
  useLayoutEffect(() => {
    if (!atBottom.current || anchor.current || revealInFlight.current) return;
    const viewport = getViewport();
    if (viewport && !isThreadViewportScrollHeld(viewport) && !readerIsScrolling(viewport)
      && viewport.scrollTop < viewport.scrollHeight - viewport.clientHeight) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  });
  useEffect(() => {
    if (sent === 0 || viewportStore === null) return;
    // Reading an older page of indexed history: the end of *that* page is not where the message
    // lands, so the page goes back to following the newest rounds first (`followLatest`, not
    // `reveal`, which would pin it short of the round this send is about to add) and the intent
    // below chases its end.
    if (indexedHistory?.hasLater) indexedHistory.followLatest();
    atBottom.current = true;
    viewportStore.getState().scrollToBottom({ behavior: "instant" });
    // `indexedHistory` deliberately not a dependency: it changes with every page and stream event,
    // and this answers a send, not a page.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above
  }, [sent, viewportStore, atBottom]);
  useLayoutEffect(() => {
    /*
      **Gated on a reveal in flight, and not on `atBottom` — a stale ref clears a correct flag.**

      This guard shipped reading `if (atBottom.current) return`. That ref is written in exactly three
      places: a windowed session changing (`true`), `reveal` (`false`), and the viewport's own
      `scroll` listener (measured). **A change in the viewport's own height fires no `scroll` event**
      — `scrollTop` does not move — so a reader parked above the end whose pane grows until the end
      lands under them keeps `false` there while the library's `ResizeObserver` recomputes its own
      flag from geometry and sets it `true`. The library is the one that is right: they are at the
      end. An append then runs the effect below with a stale `false`, sees `true` in the store, and
      **clears a correct flag** — after which nothing pins, and the transcript stops following new
      output until the reader scrolls.

      Measured in a browser on `session-rounds-windowed-live` (#1176): parked 500px above the end
      (`ref=false, store=false`), the viewport grown 500px with no scroll event, the append — and the
      store goes `true` (the growth, correct) to `false` (this writer, wrong) while the pane comes to
      rest 30px behind the newest line and stays there.

      So the condition is the one #1173 was written for and no wider: **a reveal has been asked for
      and has not yet had a commit to land in**. `reveal` clears `atBottom` before its round is
      mounted, so for that window the two copies disagree while the library is still right about the
      end — and the library's `ResizeObserver` pinning to the new end over the reveal's own
      `scrollTo({ top: 24 })` is the 27622px override that file was opened to fix. Outside that
      window `atBottom` is either `true` (the reader is following the tail, and the store is left
      exactly as the library wrote it) or a real observation by a reader who is away from the end —
      where the library's flag is `false` too, so the effect returns at the next line anyway.
    */
    if (!revealInFlight.current) return;
    /*
      **Spent here, on the first commit after the press, whether or not it fires below.**

      Without this the flag's only end is a `scroll` event on the viewport, and a reveal can be
      superseded before it ever scrolls: press a dot for a round the window is holding back, then
      press one that is already mounted and already where the pane stands — `RoundNav` cancels the
      pending mount, `scrollToRound` asks for the offset the box already has, no scroll is
      delivered, and the flag stays set for the life of the pane. Every later commit would then take
      the first line, which is the tail-following bug this narrowing exists to remove.

      One write per reveal is also the whole of what the write is for: the commit that grows the
      scroll box is the one the library's `ResizeObserver` reacts to, and it is this commit or the
      next (`useExternalStoreRuntime` republishes from a passive effect), so the flag has no work
      left to do afterwards. Consuming it here is strictly narrower than leaving it set.
    */
    revealInFlight.current = false;
    if (viewportStore === null) return;
    const state = viewportStore.getState();
    if (!state.isAtBottom) return;
    /*
      **A cast, because there is no supported writer — and this one is as narrow as the types allow.**

      The context hands out `ReadonlyStore<ThreadViewportState>`, which is
      `Omit<StoreApi<ThreadViewportState>, "setState" | "destroy">`, so `isAtBottom` is readable and
      not writable. That narrowing is deliberate on the library's part: the flag is meant to be owned
      by its scroll handler, and this file reaches past that on purpose, because the handler's answer
      is stale in exactly the window above.

      **No supported way to express this was found, and here is what was looked at** (against the
      installed `0.15.8`):
        - `writableStore`, the identity cast the library itself uses for this field, is not exported
          from the package root (`node -e "require('@assistant-ui/react')"` → not a member; its
          module `context/ReadonlyStore` is not in `index.d.ts` at all).
        - `ThreadViewportState` declares no setter for `isAtBottom`; its only mutators are the
          `register*` handles and `setTopAnchorTurn`.
        - `ThreadPrimitive.Viewport`'s exported `autoScroll` prop is the nearest thing, and it is the
          wrong instrument: it is an all-or-nothing switch for tail-following, whereas what is needed
          is one flag cleared for the duration of a reveal. The pin this exists to stop is gated on
          `autoScroll && … && store.getState().isAtBottom`
          (`useThreadViewportAutoScroll.js:72`), so turning `autoScroll` off would also stop the
          reader being followed while they *are* at the end — the behaviour this must not break.

      So the store behind the type is a real zustand store and the cast restores one method the type
      hides. Naming `StoreApi` from `zustand` (a direct dependency of this package) rather than going
      through `unknown` is the point: the plain cast states "the same store, with `setState` back",
      and the compiler rejects it if the two ever stop being assignable that way.
    */
    (viewportStore as StoreApi<ThreadViewportState>).setState({ isAtBottom: false });
  });

  /**
   * Re-anchor once more transcript has actually arrived, and no sooner.
   *
   * Deliberately no dependency array, and deliberately keyed on the head *id* rather than on the
   * window's start. The start now lives above the runtime, and `useExternalStoreRuntime` republishes
   * its adapter from a passive effect - so the commit that changes `start` is not the commit that
   * renders the new messages, and an effect keyed on `start` would restore the scroll offset against
   * a viewport whose content had not grown yet. The first mounted id changes when, and only when,
   * the growth is really there - an append below never touches it - and {@link windowHead} is what
   * guarantees the converse, by putting the head of every window on a message with an id of its own.
   *
   * **That is also what makes this the one restore for both kinds of growth.** A window extension
   * and a `session.history` prepend both change the first mounted id and nothing else does, so an
   * anchor captured for either is consumed here by the same test. It is why {@link Anchor.awaited}
   * changes only the *capture* rules and not a line of this effect: at `start === 0` the whole
   * conversation is live, so a page prepended to it mounts in full and the head id it brings is the
   * arrival signal, exactly as a step's is.
   *
   * **How far to move is a box's offset, not a difference of heights.** {@link Anchor.content} is
   * the topmost message the reader could see and where its top edge sat in the viewport; this puts
   * that same element back at that same offset, measured after the commit rather than against a
   * height remembered from before it. The difference shows whenever anything *else* changes size
   * between capture and restore - a webfont settling re-wraps the whole transcript at once - because
   * a height difference charges the reader for growth below them as well as above. See
   * `scroll-anchor.ts`. The height arithmetic is kept as the fallback for a viewport with nothing to
   * anchor to, and there it preserves distance from the *bottom*, which is what makes a late anchor
   * harmless: applied to a viewport whose height has not changed, it restores the offset to itself.
   *
   * Either way the seam bar rides along for free -- it appears in the commit the page lands in, one
   * commit *before* the runtime republishes the messages, so it is above the anchored box by the
   * time the box is measured again (and inside the `scrollHeight` the fallback reads).
   *
   * An anchor is thrown away rather than applied when the thing it was measured against is gone -
   * the window moved the other way (a tail slide), or the pane was pointed at another conversation
   * entirely. Applying it then would drop the reader at an offset computed from somebody else's
   * transcript.
   */
  useLayoutEffect(() => {
    const saved = anchor.current;
    if (saved) {
      if (saved.sessionId !== sessionId || start > saved.atStart) {
        anchor.current = undefined;
      } else if (saved.head !== ids[0]) {
        anchor.current = undefined;
        const viewport = marker.current?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`);
        if (viewport) {
          const drift = contentAnchorDrift(viewport, saved.content);
          viewport.scrollTop = drift === undefined
            ? saved.scrollTop + (viewport.scrollHeight - saved.scrollHeight)
            : viewport.scrollTop + drift;
        }
      }
    }
    head.current = ids[0];
  });

  /**
   * One listener, two jobs, and they have to be one listener.
   *
   * It records whether the reader is at the end, and it is also what asks for the next step when
   * they reach the top of what is held. An IntersectionObserver on the marker was the obvious way
   * to do the second, and it is wrong: a window of 120 short messages can be shorter than the
   * viewport plus the lookahead, so the marker is *already* visible while the reader sits at the
   * bottom. It would fire, the window would grow, the tail-follow would immediately pull it back,
   * and the two would trade the same 120 messages back and forth forever. Reading the scroll
   * offset instead lets the two questions share the one answer that separates them - a reader at
   * the end is not reading history, whatever is on their screen.
   *
   * **Both jobs anchor, and the asymmetry between how they do it is {@link Anchor.awaited}.** Read
   * that field before changing anything below: the ordering here is the whole of it.
   */
  useEffect(() => {
    const viewport = marker.current?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport) return undefined;
    const measure = (awaited: boolean): Anchor => ({
      scrollHeight: viewport.scrollHeight,
      scrollTop: viewport.scrollTop,
      content: captureContentAnchor(viewport, marker.current),
      head: head.current,
      atStart: start,
      sessionId,
      awaited,
    });
    listenForReaderInput();
    const onScroll = () => {
      const fromEnd = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      const held = isThreadViewportScrollHeld(viewport);
      /*
        Following the end, off it, and the reader did not do it: a clamp (see `readerIsScrolling`).
        Back to the end, still following. Off the *exact* end rather than past `AT_BOTTOM_PX`, so the
        `scroll` event this write delivers lands assistant-ui's own `isAtBottom` (a 1px rule) back on
        true as well - it read the clamp as a scroll-up too, and gates its own pinning on that flag.

        The scrolls this file and `RoundNav` make away from the end are not caught here: `reveal`
        clears `atBottom` before its scroll, an anchor is only restored for a reader already away
        from the end, and a rail dot's press is the reader's input on this viewport.
      */
      if (atBottom.current && fromEnd > 1 && !held && !readerIsScrolling(viewport)) {
        viewport.scrollTop = viewport.scrollHeight;
        return;
      }
      atBottom.current = fromEnd <= (held ? 1 : AT_BOTTOM_PX);
      if (!atBottom.current && laterLoading.current) {
        // A new page may cause assistant-ui to scroll to its end. Keep that programmatic move from
        // consuming every remaining page; the reader must leave the edge and reach it again.
        releaseLaterLoad();
      }
      /*
        The reveal's scroll has been observed, so the window the store guard exists to cover is over.

        Set before any of the exits below, and unconditionally: the flag is about whether a scroll
        has been *delivered*, not about where that scroll came to rest. Cleared here rather than in
        `scrollToRound`, which is a plain DOM function in `RoundNav.tsx` with no ref to write and no
        business knowing about one — and this is also what covers the reveal that mounts nothing,
        where no scroll of either kind ever follows the press.
      */
      revealInFlight.current = false;
      /*
        An awaited anchor is re-measured here, before any of the exits below, and it has to be: a
        page can be in flight for as long as the round trip takes, and every scroll during it makes
        the measurement it was captured from a little less true. Since the restore preserves
        distance from the *bottom*, the newest measurement is always the one that keeps the reader
        where they actually are -- and re-measuring is free, because this handler already read every
        metric it needs.

        Dropped outright rather than refreshed once the reader is back at the end. Not for the
        restore's sake - a refresh taken *at* the end restores to the end - but so that a page in
        flight does not leave `anchor.current` set, which is what the ResizeObserver below stands
        down for. See `Anchor.awaited`.
      */
      if (anchor.current?.awaited === true) {
        anchor.current = atBottom.current ? undefined : measure(true);
      }
      if (atBottom.current) {
        // The visible page used to end in a "Later conversations" button. Reaching its bottom is
        // the only action that button represented, so advance the indexed page directly and keep
        // the reader at the same edge while the next page mounts.
        beginLaterLoad();
        return;
      }
      // A pending *synchronous* step means an extension has been asked for and has not rendered.
      // Asking for a second one would measure the viewport it is already about to change, and the
      // two would land one after the other with only the first compensated - the reader would be
      // thrown by exactly the height of the second. One step in flight at a time; the next scroll
      // after it lands asks again. An awaited page deliberately does not gate anything here: see
      // `Anchor.awaited` for why a lock on a request that may never settle is the worse bug.
      if (anchor.current?.awaited === false) return;
      if (viewport.scrollTop > WINDOW_LOOKAHEAD_PX) return;
      /*
        The top of what is held is where the scroll-up used to end. It is not the top of the
        conversation for a live session -- the ring evicts from the front -- so this is a *fetch*
        trigger rather than a stop: ask for a page of older transcript, and let the events that
        arrive grow `conversation` so the window has somewhere to extend to on the next scroll.

        Anchored, and it used to return before it was: the page prepends to a conversation that is
        live in full at `start === 0`, so every message of it mounts and pushes the reader's content
        down by the page's whole height - the reader scrolled *up* to find older transcript and was
        pushed away from it for their trouble. `extend()`'s path below has always compensated; this
        one skipped the capture entirely, and a comment further down this file claimed the restore
        covered it, which it did not.

        Before `extend()` and returning, because there is nothing to extend into: `windowStart`
        clamps the request to the number of messages held, so calling `extend` at zero is a state
        write that changes nothing and re-renders anyway.
      */
      if (start === 0) {
        anchor.current = measure(true);
        reachedStart.current?.();
        return;
      }
      anchor.current = measure(false);
      extend();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [start, sessionId, atBottom, extend, reachedStart, revealInFlight, beginLaterLoad, releaseLaterLoad]);

  /**
   * Follow the end when anything **resizes**, whether that is the scroll box or the content in it.
   *
   * assistant-ui's auto-scroll is driven by a `MutationObserver` over the viewport's subtree, plus a
   * `ResizeObserver` on the viewport *element*: it re-pins when the transcript gains a node or a
   * character, and when the box itself changes size. Both miss the same thing, which is a **size
   * change with no mutation behind it** - and there are two of those, on opposite sides of the
   * scroll box.
   *
   * **The box getting shorter**, which is why this observer was written. A box that loses height
   * moves the end away from a reader who was already standing on it, and the last row - the activity
   * row, the one carrying the interrupt - slides under the fold and stays there, because no mutation
   * follows to wake the content observer up. Not hypothetical: the pane's own chrome reflows once on
   * load, and the note above the transcript wrapping onto a second line took 16px off the viewport,
   * after which the row sat exactly 16px low with half of it clipped, in four runs out of five.
   *
   * **The content getting taller**, which is why the *children* are observed too and not only the
   * viewport. This is the same wound from the other end and it cost a red `main`: on the Linux CI
   * runners `Hanken Grotesk` renders about 3.6% wider than it does on Windows (a 36-character probe
   * at 14px measures 234px against 225.95), which is enough to take one assistant paragraph from N
   * to N+1 wrapped lines at the transcript's 588px measure. When the face lands *after* the first
   * auto-scroll - three runs in four there, never on Windows - `scrollHeight` goes 464 -> 486 with
   * the viewport still parked at 184, and the activity row ends up 14.25px below the bottom edge.
   * A font swap mutates nothing and leaves the scroll box's own border box alone, so neither
   * observer fires; the *bubble that regained a line* is the only box that changed, and observing it
   * is the only way to hear about it. `e2e/transcript-follows-reflow.spec.ts` poses the shape.
   *
   * **And it never recovered on its own**, which is worth recording because a streaming transcript
   * looks like it should. assistant-ui's callback early-returns while `scrollHeight` matches what it
   * last observed, and in the failing interleaving it had already observed the *post*-reflow height -
   * so the elapsed counter's once-a-second mutation, which is what re-pins an appended row, was
   * filtered out for the rest of the session. That is also why the regression test uses an idle
   * scenario: on a running one that counter masks the defect about a second after it happens.
   *
   * A *window* resize was already survived before any of this - the relayout it causes mutates
   * enough inside the transcript to wake the content observer by itself.
   *
   * Conditional on `atBottom` rather than a pin, and that is the point: it is the same observation
   * the listener above records, so a reader who has scrolled up into history keeps their place when
   * the pane resizes instead of being yanked to the end by a font.
   */
  useEffect(() => {
    const viewport = marker.current?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport || typeof ResizeObserver === "undefined") return undefined;
    const sizes = new ResizeObserver(() => {
      if (isThreadViewportScrollHeld(viewport)) {
        // Child animations can change the scroll range without waking assistant-ui's observers.
        const atEnd = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1;
        atBottom.current = atEnd;
        if (viewportStore && viewportStore.getState().isAtBottom !== atEnd) {
          (viewportStore as StoreApi<ThreadViewportState>).setState({ isAtBottom: atEnd });
        }
        return;
      }
      // A pending anchor means more transcript has arrived or is arriving and its offset is about to
      // be restored; pinning to the end here would throw away the place that restore exists to keep.
      // One guard for both kinds of anchor rather than two rules to keep in step, and it is *this*
      // guard that the drop-at-the-end clause in the scroll listener exists to serve: an awaited page
      // is only ever asked for away from the end, so without the drop a request in flight - up to
      // `fsTimeoutMs` for one that never answers - would stand this observer down for a reader who
      // had since returned to the bottom.
      if (!atBottom.current || anchor.current) return;
      viewport.scrollTop = viewport.scrollHeight;
    });
    sizes.observe(viewport);
    /*
      The scroll content, one observation per direct child.

      Direct children are enough and the arithmetic is why: these are block-level boxes in a column,
      so a paragraph deeper in the tree that regains a line grows the child it sits under. Watching
      the whole subtree instead would multiply the observations by the size of a transcript to learn
      nothing extra.

      There is no single wrapper to observe instead. The viewport's children are the seam bar, the
      window marker, one node per message and the activity row, all siblings by design - `activity`
      is outside `WindowedMessages` so windowing never unmounts it - and introducing a wrapper purely
      to have something to measure would put a new block box between the messages and the scroll box
      they are laid out in.

      Writing `scrollTop` cannot resize anything, so this is not a feedback loop: no observed box
      changes as a result, and the callback is not re-entered.
    */
    const watched = new Set<Element>();
    const retarget = () => {
      for (const child of Array.from(viewport.children)) {
        if (watched.has(child)) continue;
        watched.add(child);
        sizes.observe(child);
      }
      // Pruned by *parentage*, not by `isConnected`. A node that has left the viewport is usually
      // detached and reports nothing either way, so this is mostly about not holding a growing set
      // of dead references for the life of a long session - but a node moved somewhere else in the
      // document is still connected, and one of those left observed would go on pinning this
      // viewport to its end from outside it. Codex caught that; the condition is the cheaper and
      // stricter of the two regardless.
      for (const child of Array.from(watched)) {
        if (child.parentNode === viewport) continue;
        sizes.unobserve(child);
        watched.delete(child);
      }
    };
    retarget();
    // `childList` only, and not `subtree`: this is here to keep the observation set in step with the
    // children, which is the one thing a `ResizeObserver` cannot notice for itself. Everything
    // deeper is already covered by the child it grows.
    const rows = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(retarget);
    rows?.observe(viewport, { childList: true });
    return () => {
      rows?.disconnect();
      sizes.disconnect();
    };
  }, [atBottom, viewportStore]);

  return (
    <>
      {/*
        An empty, zero-height marker, always present. It is the scroll box's handle: the effects
        reach the viewport by climbing from it, and they have to be able to do that *before*
        anything is held back.
      */}
      <div
        ref={marker}
        aria-hidden
        data-transcript-window
        {...(ids[0] !== undefined ? { [HEAD_ATTR]: ids[0] } : {})}
        {...(start > 0 ? { "data-holding-back": String(start) } : {})}
      />
      {/*
        Grouped into rounds, and the wrappers stay **direct children of the viewport** — which is
        load-bearing rather than incidental. `scroll-anchor.ts` picks its anchor by walking
        `marker.nextElementSibling` among the viewport's children, and the `ResizeObserver` above
        prunes by `child.parentNode === viewport`; a single column `<div>` around the lot would
        silently disable both. A round is a coarser anchor than a message and still a correct one: it
        is a box below the insertion point, so its own height cannot move its own top edge.
      */}
      {rounds.map((round) => (
        <RoundBlock
          key={round.key}
          round={round}
          sessionId={sessionId}
          running={round.key === runningKey}
          settled={round.key !== unsettledKey}
          identity={round.promptEventIndex === undefined ? identityContext.fallback : identityContext.identities.get(round.promptEventIndex) ?? identityContext.fallback}
          prompt={
            round.promptId === undefined ? null : (
              <ThreadPrimitive.Unstable_MessageById
                messageId={round.promptId}
                components={MESSAGE_COMPONENTS}
              />
            )
          }
          reply={round.agentMessageIds.map((messageId) => (
            <ThreadPrimitive.Unstable_MessageById
              key={messageId}
              messageId={messageId}
              components={MESSAGE_COMPONENTS}
            />
          ))}
        />
      ))}
    </>
  );
}

/**
 * That the conversation on screen begins mid-conversation, as the transcript's own caller knows it.
 *
 * **Presence is the flag.** `undefined` means "no seam": either no `session.history` page has come
 * back yet, or the last one reported the real start of the transcript. See
 * `SessionHistorySlice.hasMore` in `store/context.ts` for who sets it and `SessionPanel`'s
 * `historySeam` for why that one field answers both "is there more to fetch" and "does this open
 * mid-conversation" — there is no "history is missing but there is nothing left to fetch" state and
 * no UI here for one.
 */
export interface TranscriptSeamState {
  /**
   * The session's vendor, where the client knows it.
   *
   * Only Claude carries the rewind caveat, and `undefined` withholds it rather than guessing: a
   * caveat about a DAG on a vendor whose lines are independent would be a false warning.
   *
   * A seam with an **unknown** vendor is close to unreachable rather than ordinary, which is why the
   * caveat appearing late is not compensated for: `Controller.loadOlderHistory` rejects without a
   * `machineId`, and that comes off the same `SessionSummary` as the vendor, so no page - and
   * therefore no seam - can land before the vendor is known. The one path that reverses it is a
   * machine leaving the pool, and `SessionPanel` answers that with its "no longer available" panel
   * rather than a transcript whenever the client is connected.
   */
  vendor?: Vendor | undefined;
}

/**
 * The live transcript's seam: **earlier history exists and is not on screen**, said out loud.
 *
 * The argument for saying it rather than refusing to render a suffix at all is `ArchiveSeam`'s
 * (`components/ArchivedSessionView.tsx`) and is deliberately not re-derived here: a *marked* suffix is
 * a different artifact from the silent truncation issue #224 refused, because the reader is told where
 * the record starts. The two bars are not one component because almost nothing but the container is
 * shared — the archive's says how many bytes of how many it holds and carries the control that fetches
 * the next step, and neither exists here: a live page is bounded by the daemon's defaults, and the
 * fetch is the scroll itself (`WindowedMessages`' `start === 0` branch), so there is no button and no
 * total to name.
 *
 * The Claude caveat is named rather than buried because it is the one residual the marker cannot
 * remove: a rewind whose surviving version lies above the window can no longer be told from the draft
 * it replaced, so an edited prompt can appear more than once up here. Exact for every branch point
 * *inside* the window; honest about the one class that is not. See
 * `crates/cadre-adapter/src/claude_tail/mod.rs`.
 *
 * `role="status"` for the reason it carries on the archive bar, with one honest difference: the
 * archive bar's *numbers* move as steps land, and here it is the bar's **presence** that is the
 * change - it appears the moment the scrollback stops being the whole conversation. That is a live
 * region being inserted rather than one whose text changed, which not every screen reader announces,
 * so the load-bearing half is that the words are ordinary text inside the `role="log"` viewport and
 * are therefore read in sequence, at the place in the record they describe. The role is what makes
 * the *appearance* audible where the AT supports it.
 */
function TranscriptSeam({ vendor }: TranscriptSeamState) {
  const tr = useT();
  return (
    <div
      data-transcript-seam
      role="status"
      className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground"
    >
      <span>{tr("session.transcript.seamNote")}</span>
      {/*
        `w-full`, so the caveat takes a line of its own inside the wrapping row rather than running on
        from the sentence above it. Two claims separated by a `gap-x-2` read as one sentence with an
        odd space in it, and the second is a warning - it has to be legible as a separate statement.
      */}
      {providerCan(vendor, "rewindCaveat") ? (
        <span data-seam-rewind-caveat className="w-full">{tr("session.transcript.seamRewindCaveat")}</span>
      ) : null}
    </div>
  );
}

/**
 * Gated on `start === 0` as well as on the flag, and both halves are load-bearing.
 *
 * The bar sits at the top of the *viewport's content*, so it claims to be the boundary of what is
 * loaded. While the window is holding messages back that claim is false — the content above the fold
 * is the top of the window, not the top of history — and a marker in the wrong place is worse than no
 * marker, because a reader who scrolls past it reads the messages above the seam as being below it.
 * At `start === 0` the two coincide, and that is also the moment the scroll listener starts asking for
 * the next page, so the bar appears exactly where the reader will find it.
 *
 * **The bar's appearance is scroll-compensated, and not by anything here.** It used not to be: the
 * scroll listener's `start === 0` branch returned before capturing an anchor, so neither the page nor
 * the line of chrome above it was measured, and this docblock said so and left it. Both are anchored
 * now by the one mechanism, which is the point - the bar renders in the commit the page lands in, one
 * commit before the runtime republishes the messages, so the `scrollHeight` the restore in
 * {@link WindowedMessages} measures already contains it. Compensating a bar separately from the
 * insertion it sits inside would have been two answers to one question. See {@link Anchor.awaited}.
 */
function TranscriptSeamAtStart({ seam }: { seam: TranscriptSeamState | undefined }) {
  const { start } = useContext(WindowContext);
  if (seam === undefined || start !== 0) return null;
  return <TranscriptSeam vendor={seam.vendor} />;
}

/**
 * The scrolling conversation. `Viewport` owns auto-scroll.
 *
 * The viewport itself carries no type styling any more: a bubble is prose in the UI font, a tool
 * block is monospace, and an aside is smaller than both, so each part picks its own. What is left
 * here is the scroll box and the gutter the alignment needs.
 *
 * `activity` renders *inside* the scroll box, after the last message, and the placement is the
 * point. What the agent is doing right now belongs directly under the message that asked for it, in
 * the same column and moving with it - not on a separate strip below the conversation, where the eye
 * has to leave the thread to find out whether anything is happening. It sits outside
 * {@link WindowedMessages} so windowing never unmounts it, and outside `Root`'s message list so it
 * needs no message id of its own.
 *
 * One consequence to know about: the viewport's auto-scroll is driven by a `MutationObserver` with
 * `subtree: true`, so anything that changes in here wakes it - including the activity line's elapsed
 * counter, once a second. That is what makes a row appended after the last message follow the
 * bottom, and it is cheap while the reader is *at* the bottom (a scroll to where it already is) and
 * skipped entirely when they are not, because the same handler checks `isAtBottom` first. It is not
 * a per-second re-layout of the transcript.
 *
 * That observer watches the content and nothing else, so the other half of "stay at the end" - a
 * scroll box that changes size while its content sits still - is a `ResizeObserver` in
 * {@link WindowedMessages}. Without it this row is the one that pays: it is last, so a viewport
 * that loses height clips it first.
 */
export function TranscriptThread({
  activity,
  evidence,
  seam,
  pending = false,
  running = false,
  settled = true,
}: {
  activity?: ReactNode;
  /** Host-owned local evidence, separate from vendor messages and agent input. */
  evidence?: ReactNode;
  /**
   * The agent is working on the newest round right now.
   *
   * A prop rather than something derived here, because the transcript cannot know: liveness comes
   * off the session's `state_update` stream, which `SessionPanel` already reads for the activity
   * line (`sessionActivity`). Passing it in is also what keeps this component usable for an
   * **archive** — `ReadOnlyTranscript` passes nothing, so every round there is finished, which is
   * true.
   *
   * It applies to at most the last round: see `runningKey` below.
   */
  running?: boolean;
  /**
   * Whether `running === false` is a fact about the newest round rather than an absence of news.
   *
   * The same stream `running` is read off can also be **empty**: a mirror of a human-driven
   * conversation publishes no `state_update` at all (a re-read transcript is not a running session,
   * see `cadre_protocol::lifecycle`), and so does a daemon older than the event. Such a transcript
   * reads `running = false` whatever the agent is doing, and the round header infers `cancelled`
   * for a finished round with no answer — an inference that is only sound when "finished" is known.
   * `SessionPanel` passes `false` for a conversation with no edge whose process is not known dead;
   * an archive omits it, because an archive is over by definition.
   *
   * Like `running`, it applies to at most the last round: every earlier one was closed by the
   * prompt that followed it, whatever the stream says.
   */
  settled?: boolean;
  /**
   * Present when the oldest event held opens mid-conversation. See {@link TranscriptSeamState}; the
   * bar itself only renders once the window has nothing left to hold back.
   */
  seam?: TranscriptSeamState | undefined;
  /**
   * The daemon says this conversation has a transcript and none of it has arrived here yet.
   *
   * Decided by the caller, which is the only side that can: it holds both the summary's `lastSeq`
   * and the events. See `SessionPanel`.
   */
  pending?: boolean;
} = {}) {
  const tr = useT();
  const messages = useAuiState(selectThreadMessages);
  const rounds = useMemo(() => splitRounds(messages as readonly RoundMessageLike[]), [messages]);
  // The index of the *whole* conversation, for the rail. Computed above the runtime, because that is
  // the only place the whole conversation exists — see `TranscriptWindow.rounds`.
  const { rounds: allRounds, reveal, sessionId, describe } = useContext(WindowContext);
  const indexedHistory = useContext(RoundHistoryContext);
  const [loadingLater, setLoadingLater] = useState(false);
  /*
    **At most the last round**, and only while the session says it is working.

    A round earlier in the transcript cannot be running by construction - it is closed by the prompt
    that follows it - so this is not a heuristic.

    A **headless** round is included, deliberately. It cannot be folded by a header (it has none), but
    it can certainly be *running*: that is exactly a mirror opening mid-reply while the agent is still
    working, and excluding it would leave the one case where the reader most wants the work on screen
    with its tool runs closed.
  */
  const last = rounds.at(-1);
  const lastIdentity = last === undefined ? undefined : indexedHistory?.summaries.get(last.key)?.id ?? last.key;
  const newestMounted = indexedHistory === undefined || lastIdentity === allRounds.at(-1)?.key;
  const runningKey = running && newestMounted ? last?.key : undefined;
  // The other thing only the last round can be: not known to be over. See the `settled` prop.
  const unsettledKey = settled || !newestMounted ? undefined : last?.key;
  /*
    The rail resolves the scroll box out of this, rather than taking a ref on the viewport itself:
    `ThreadPrimitive.Viewport` is the library's element and whether it forwards a ref is not our
    contract to rely on. `VIEWPORT_ATTR` already exists for exactly this kind of lookup and is what
    the window's own effects climb to.
  */
  const frame = useRef<HTMLDivElement>(null);
  return (
    /*
      **`bg-inherit` down to the scroll box, and it is load-bearing rather than tidy.**

      The round header is a sticky band and has to be opaque, or the transcript scrolls through its
      text. It cannot name a colour, though: this pane paints `--background` in the workbench layout
      and `--card` in the buddy one, so `bg-background` there was a white slab on a grey pane. So the
      band inherits, and `background-color: inherit` only carries a colour as far as the first
      transparent element — which was every one of these. See `RoundHeader`.
    */
    <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col bg-inherit">
      <div ref={frame} className="relative flex min-h-0 flex-1 bg-inherit">
      {/*
        `allRounds`, the whole conversation, and not `rounds`, the window: an index of the
        conversation has to index all of it. See `indexRounds`.
      */}
      <RoundNav
        rounds={allRounds}
        runningKey={runningKey === undefined ? undefined : indexedHistory?.summaries.get(runningKey)?.id ?? runningKey}
        sessionId={sessionId}
        frameRef={frame}
        onReveal={reveal}
        describe={describe}
      />
      {/*
        `role="log"`, because that is what this is: an append-only record whose newest entry is at
        the end. assistant-ui's `Viewport` renders a bare `div` with no role at all, so the region
        had no name and no semantics beyond "scrollable box".

        **`aria-live="off"` on purpose.** `log` implies `aria-live="polite"`, and a polite live
        region around streaming agent output is a per-token flood - the reader is read one partial
        sentence at a time, over and over, and cannot get a word in. Announcements come from
        `TranscriptAnnouncer` below, which speaks once a chunk has stopped arriving. Turning the
        implicit liveness off is what stops the two from fighting.
      */}
      <ThreadPrimitive.Viewport
        role="log"
        aria-live="off"
        aria-label={tr("session.transcript.viewportAria")}
        {...{ [VIEWPORT_ATTR]: "" }}
        /**
         * `[overflow-anchor:none]` is load-bearing, and its absence was a measured defect.
         *
         * Chromium anchors scrolling to a visible element by default. When the window below drops a
         * step off the top, that anchoring preserves the reader's *visual* position instead of
         * letting the content shrink under a viewport pinned to the end — so the view lands tens of
         * thousands of pixels above the bottom. Measured: a 400-event burst, twice, put the viewport
         * 273,000px from the end with 640 messages mounted and 20,481 DOM nodes.
         *
         * It never recovers on its own. `atBottom` is written only from the scroll listener, and a
         * torn viewport stops auto-scrolling, so no scroll events fire at all and the ref latches
         * false forever: the conversation goes on streaming off-screen, windowing stays defeated,
         * and there is no scroll-to-bottom control to get back with.
         *
         * With anchoring off, the same run holds at 120 mounted, 3,841 nodes, and 0px from the end.
         */
        /*
          **`relative` is load-bearing, and its absence is the blank band at the bottom of a chat.**

          This box scrolls its content, so it pays for nothing outside itself — except absolutely
          positioned descendants, whose containing block is the nearest *positioned* ancestor. There
          was none between here and `AppShell`, so every `sr-only` span inside the transcript
          (Tailwind's helper is `position: absolute` — a turn's speaker name, a tool call's status, a
          round's fold label) laid itself out at its static position in the *shell's* coordinate
          space, hundreds or thousands of pixels below the pane that supposedly clipped it.

          The shell is `h-screen overflow-hidden`, and `overflow: hidden` does not mean "cannot
          scroll": it means "no scrollbar, and no user scrolling" — a scripted scroll still works,
          and `scrollHeight` still reports the escapee. So those spans made the whole app shell
          scrollable by their own offset, and then the nav rail's
          `scrollIntoView({ block: "start" })` — which walks up and scrolls **every** scrollable
          ancestor — had somewhere to go. Clicking the last dot aligned a round that has nothing
          below it, could not satisfy that request inside this box, and handed the remainder to the
          shell, which slid the entire pane up by the last span's offset and left that much empty
          space at the bottom. Measured on a seven-round transcript: shell `scrollHeight` 2739
          against an 800px client, `scrollTop` 0 -> 384 after one last-dot click, and the pane's own
          box moved from y=36 to y=-348. `position: relative` here collapses the shell's overflow to
          0 and the click no longer moves it at all.

          Not `overflow: clip`, which would also contain them: that makes this box a scroll
          container in its own right and defeats `scroll-anchor.ts`'s content anchor, which measures
          against the viewport. One property, on one element, and the containing block is the element
          that actually clips.
        */
        /*
          **`px-[max(1rem,5%)]` is the margin of requirement 1, and it is padding on the scroll box
          rather than a wrapper for a reason `scroll-anchor.ts` records**: the marker has to stay a
          direct child of this element, so a column `<div>` here would disable both scroll restore and
          stay-at-the-end. Padding costs nothing and cannot.

          Percentage padding resolves against the element's own containing block — the *pane*, not the
          window — so the margin scales with the pane at every width with no container query (the
          project has none) and no `ResizeObserver`. `max()` keeps the 1rem this had when the pane is
          too narrow to spare 5%. Together with `MEASURE` dropping its own inset, that makes every
          message exactly `panel − 2 × margin`, which is requirement 2.
        */
        /*
          **A fixed text column (#1063).** The column is `--chat-measure` wide (a design token,
          `styles.css`) and the reader's text never runs past it. The geometry - both paddings and
          the `> *` cap - is `chat-column` in `styles.css` now, because the composer's dock takes the
          same class and the two must not be able to disagree about where the column is (#1085). What
          was here was the same expression written out as two arbitrary values.

          **The column is centred on the pane and the Summary card floats over the margin beside
          it** (owner, 2026-10-01: "the chat should be in the middle and do not consider the width of
          the panel. the panel should be like a floating panel"). The scroll box used to read a
          `--summary-card-reserve` property to hold a gutter open for the card, which is what put the
          text off-centre; it reads nothing about the card now, so opening or closing the card cannot
          move a line of text - by construction, rather than by a rule that has to keep being right.
        */
        className="relative chat-column scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden bg-inherit pb-2 text-sm [overflow-anchor:none]"
      >
        {/*
          Inside the scroll box, above the messages, rather than a fixed strip over the transcript.
          It is a *seam* - a place in the record - so it has to be where that place is, and a reader
          who has scrolled up to find the top of history is the reader it is addressed to. A bar
          pinned above the viewport would also be on screen for the whole session, including while
          the reader sits at the newest message, which is the one moment they are not reading history.
        */}
        <TranscriptSeamAtStart seam={seam} />
        <WindowedMessages rounds={rounds} runningKey={runningKey} unsettledKey={unsettledKey} onLaterLoadingChange={setLoadingLater} />
        {indexedHistory?.hasLater && loadingLater ? (
          <div role="status" className="flex items-center justify-center gap-2 py-3 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />
            {tr("session.round.loadingLaterRounds")}
          </div>
        ) : null}
        {evidence}
        {pending ? <TranscriptPending /> : null}
        {activity}
      </ThreadPrimitive.Viewport>
      </div>
      <TranscriptAnnouncer />
    </ThreadPrimitive.Root>
  );
}

/**
 * What a conversation whose transcript has not arrived shows instead of nothing.
 *
 * **The blank pane was the bug.** A session the daemon lists with a transcript, opened, drew an
 * empty scroll box: no rows, no chrome, no message. From the outside that is indistinguishable from
 * a hung window — it was reported as "opening a session shows a white screen" — and it is *also*
 * what a conversation whose events genuinely never arrive looks like, so the one state a reader most
 * needs explained was the one with no words on it at all.
 *
 * `role="status"` and a polite live region, unlike the transcript above it: this is a short, stable
 * sentence that changes at most twice (appear, disappear), which is exactly what a live region is
 * for and the opposite of the per-token flood `Viewport` turns liveness off to avoid.
 *
 * The animation is the same `animate-pulse` the activity line uses rather than a spinner, and it
 * carries `motion-reduce:animate-none` for the same reason.
 */
function TranscriptPending() {
  const tr = useT();
  return (
    <div
      role="status"
      className="flex items-center gap-2 px-1 py-3 text-xs text-muted-foreground"
    >
      <span aria-hidden className="animate-pulse motion-reduce:animate-none">
        {"✻"}
      </span>
      {tr("session.transcript.loading")}
    </div>
  );
}

/**
 * How long the tail of the transcript must stop changing before it is announced.
 *
 * The unit that matters to a listener is a *chunk* - a thing the agent finished saying - and the
 * wire gives us no chunk boundary: `assistant_text` events arrive token by token and are joined into
 * one message. A quiet period is the boundary. Long enough that mid-sentence pauses in a stream do
 * not split an utterance in two, short enough that a finished reply is spoken while the reader is
 * still waiting for it.
 */
const ANNOUNCE_QUIET_MS = 900;

/** The thread-level slice the announcer reads. Structural, like the selectors in `parts.tsx`. */
type ThreadTailState = { thread: { messages: readonly unknown[] } };

interface TailMessage {
  id?: string;
  role?: string;
  content?: readonly unknown[];
  metadata?: { custom?: Record<string, unknown> };
}

/** The tail of the transcript: which turn it is, whose, and what has arrived of it so far. */
export interface Tail {
  /** Identity, so two turns that happen to say the same thing are still two turns. */
  key: string;
  speaker: string;
  text: string;
}

export const EMPTY_TAIL: Tail = { key: "", speaker: "", text: "" };

/**
 * The last turn, as one comparable string.
 *
 * A primitive, because `useAuiState` memoizes with `Object.is` - returning the object would re-render
 * this component on every store tick regardless of whether the tail changed. The pieces are joined
 * with NUL and taken apart with `indexOf` rather than `split`, so a NUL occurring *inside* the text -
 * agent output is not sanitized - cannot truncate the announcement.
 *
 * The identity prefix is load-bearing: without it two consecutive turns with the same speaker and the
 * same words produce the same value, the selector never changes, and the second is never announced.
 */
const selectTail = (state: ThreadTailState): string => {
  const messages = state.thread.messages;
  const index = messages.length - 1;
  const last = messages[index] as TailMessage | undefined;
  if (!last) return "";
  const text = (last.content ?? [])
    .filter((part): part is { type: "text"; text: string } =>
      typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
  if (text.length === 0) return "";
  const author = last.role === "user"
    ? (last.metadata?.custom?.["author"] as { name?: string; userId?: string } | undefined)
    : undefined;
  /*
    **Who spoke, not yet what to call them.** The heading's rule needs the viewer (local mode, the
    reader's id, the machine's owner), which a module-level selector cannot read, so the raw author
    travels here and `TranscriptAnnouncer` resolves it with `resolveUserTurn` - the one rule both
    readers share. SOH separates its two fields; an agent turn is the bare marker.
  */
  const speaker = last.role === "user"
    ? `${USER_SPEAKER}${author?.userId ?? ""}\u0001${author?.name ?? ""}`
    : AGENT_SPEAKER_MARK;
  return `${last.id ?? index}\u0000${speaker}\u0000${text}`;
};

/**
 * What to say next, given the tail as encoded and what has already been said.
 *
 * A pure function, and exported, because it is where the two decisions that matter live and neither
 * can be driven through the component in jsdom: assistant-ui's external store does not pick up a
 * re-rendered `events` prop under Testing Library (see the windowing tests for the same limitation).
 */
export function nextAnnouncement(encoded: string, spoken: Tail): { words: string; tail: Tail } {
  const tail = parseTail(encoded);
  /**
   * A continuation announces only its own new words.
   *
   * A quiet period is the only chunk boundary the wire offers, and a stream that pauses for longer
   * than one and then resumes is a real case - but re-publishing the whole reply would make an
   * `aria-atomic` region read every word again, which is the flood this exists to prevent.
   *
   * Keyed on turn *identity*, not on the words: two consecutive turns that say the same thing are two
   * turns, and the second has to be announced rather than mistaken for a repeat of the first.
   */
  const continues = tail.key.length > 0 && tail.key === spoken.key && tail.text.startsWith(spoken.text);
  return { words: continues ? tail.text.slice(spoken.text.length).trim() : tail.text, tail };
}

/** `selectTail`'s speaker markers. See there. */
const USER_SPEAKER = "u\u0001";
const AGENT_SPEAKER_MARK = "a";

/** The heading a tail's speaker field resolves to, by the same rule as the turn's own heading. */
export function announcedSpeaker(spec: string, viewer: ViewerIdentity, t: TFunction): string {
  if (!spec.startsWith(USER_SPEAKER)) return t(AGENT_SPEAKER_KEY);
  const rest = spec.slice(USER_SPEAKER.length);
  const cut = rest.indexOf("\u0001");
  const authorId = cut < 0 ? rest : rest.slice(0, cut);
  const authorName = cut < 0 ? "" : rest.slice(cut + 1);
  const turn = resolveUserTurn(authorId, authorName, viewer);
  return humanSpeaker(t, turn.name, turn.mine);
}

/** The inverse of `selectTail`'s encoding. */
function parseTail(encoded: string): Tail {
  const first = encoded.indexOf("\u0000");
  const second = encoded.indexOf("\u0000", first + 1);
  if (first < 0 || second < 0) return EMPTY_TAIL;
  return { key: encoded.slice(0, first), speaker: encoded.slice(first + 1, second), text: encoded.slice(second + 1) };
}

/**
 * The transcript's announcements, as a live region of their own.
 *
 * Separate from the log for the reason documented on the viewport: the log is where the content
 * *is*, and this is the only place that decides *when* to say it. It publishes one completed turn at
 * a time, `aria-atomic` so a listener hears a whole utterance rather than the diff between two
 * partial ones.
 *
 * The cost is one selector run and one timer reset per token, on a component that renders nothing -
 * not per message, and nothing that touches the windowing above.
 */
function TranscriptAnnouncer() {
  const tr = useT();
  const viewer = useViewer();
  const encoded = useAuiState(selectTail);
  const [announcement, setAnnouncement] = useState("");
  /** What has already been spoken, so a stream that resumes is continued rather than repeated. */
  const spoken = useRef<Tail>(EMPTY_TAIL);

  useEffect(() => {
    if (encoded.length === 0) return undefined;
    const timer = setTimeout(() => {
      const { words, tail } = nextAnnouncement(encoded, spoken.current);
      spoken.current = tail;
      if (words.length > 0) {
        setAnnouncement(tr("session.transcript.announcement", { speaker: announcedSpeaker(tail.speaker, viewer, tr), words }));
      }
    }, ANNOUNCE_QUIET_MS);
    // Every token that arrives cancels the pending announcement and starts the wait again, which is
    // what turns "the stream is still going" into "the turn is over".
    return () => clearTimeout(timer);
  }, [encoded, tr, viewer]);

  return (
    <div data-transcript-announcer className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {announcement}
    </div>
  );
}

/**
 * The attribute a session pane focuses when its tab is activated.
 *
 * A pane cannot reach into React for a ref, and it must not guess: a CSS selector list matches in
 * **document order**, so `"textarea, input"` inside a `SessionPanel` returns `SessionHeader`'s
 * rename box (the panel's first child) rather than the composer (its last). Typing then renamed the
 * session and the message was committed as its name. See `workbench/panes.tsx`.
 */
export const COMPOSER_FOCUS_ATTR = "data-cadre-composer";

/**
 * Append text to whichever composer is on screen, the way a keystroke would.
 *
 * ## Why this is not `textarea.value += text`
 *
 * The composer is **controlled by assistant-ui**. Writing `.value` directly changes what is painted
 * and nothing else: the library's state still holds the old string, so the next render puts it back
 * and the send path never sees the addition. React also caches the last value it wrote on the DOM
 * node, so a plain assignment can leave the two permanently disagreeing.
 *
 * The route that works is the one the browser itself uses — set the value through the **prototype's**
 * setter (bypassing React's instrumented one, which is what makes the node's cached value stale) and
 * then dispatch a bubbling `input` event, which React's synthetic system delivers to the library's
 * own `onChange`. From there it is indistinguishable from typing.
 *
 * Returns whether it found a composer, so a caller can tell "there was nowhere to put this" from
 * "done" rather than silently dropping the text.
 */
export function appendToComposer(text: string): boolean {
  const node = document.querySelector<HTMLTextAreaElement>(`textarea[${COMPOSER_FOCUS_ATTR}]`);
  if (node === null) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter === undefined) return false;
  const current = node.value;
  // The gap rule lives in `mentionDraft.appendMention`; this only joins the two strings, so the
  // caller decides what a token looks like and there is one answer to that question.
  setter.call(node, current + text);
  node.dispatchEvent(new Event("input", { bubbles: true }));
  node.focus();
  // Caret to the end, so the writer keeps typing after the name rather than before it.
  node.setSelectionRange(node.value.length, node.value.length);
  return true;
}

/**
 * Put a drafted message into the composer **inside `root`**, for the writer to edit and send.
 *
 * Scoped, unlike {@link appendToComposer}: the draft is addressed to one conversation (#999, a
 * subagent's "ask the parent"), and with a split editor the first composer in the document is
 * whichever pane happens to come first. Same keystroke route, for the same reason. Text already in
 * the field is kept **exactly** - whitespace included - and the draft goes after it on a new
 * paragraph, so nothing the writer typed is lost or reformatted.
 *
 * Refuses (returns false) when there is no composer there yet or it is disabled - a disabled field
 * would show the text and the send path would never take it. Never sends.
 */
export function seedComposerIn(root: ParentNode, text: string): boolean {
  const node = root.querySelector<HTMLTextAreaElement>(`textarea[${COMPOSER_FOCUS_ATTR}]`);
  if (node === null || node.disabled) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter === undefined) return false;
  const current = node.value;
  const gap = current === "" || current.endsWith("\n\n") ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  setter.call(node, `${current}${gap}${text}`);
  node.dispatchEvent(new Event("input", { bubbles: true }));
  node.focus();
  node.setSelectionRange(node.value.length, node.value.length);
  return true;
}

/**
 * `ComposerPrimitive.Input` is a `<textarea>`, not an `<input>`. The placeholder text is load
 * bearing - `e2e/interactions.spec.ts` and `e2e/workbench.spec.ts` both find the composer by it.
 *
 * Three accessibility fixes live here.
 *
 * - **A name that survives the first keystroke.** The placeholder *was* the accessible name, and a
 *   placeholder is gone the moment there is text in the field - so a user who tabbed back to a
 *   half-written message was told nothing about where they were. `aria-label` names it permanently;
 *   the placeholder stays exactly as it was, for the tests and for the empty state.
 * - **A Send control.** Submission was Enter-only, which locks out switch access, some dictation
 *   setups, and anyone for whom "press Enter to send" is not discoverable. The button is
 *   `ComposerPrimitive.Send`, so it is disabled on an empty or unsendable composer by the same rule
 *   Enter follows - one code path, not two.
 * - **The reason it is disabled.** A disabled composer used to be `disabled:opacity-50` and nothing
 *   else: no text, and the explanatory prop was never passed in production. `reason` is rendered and
 *   is the field's description, so "why can I not type" is answerable without guessing.
 */
function TranscriptComposerBase({
  readOnly = false,
  reason,
  problem,
  leading,
  footer,
  overlay,
  fieldOverlay,
  onRequestSend,
  planCard,
  planAction,
  planLocked = false,
}: {
  readOnly?: boolean;
  reason?: string;
  /** Icon controls kept at the left edge of the toolbar, immediately after Attach. */
  leading?: ReactNode;
  /**
   * Controls that belong to the composer but not to the message - the model picker and its 1M switch.
   *
   * A slot rather than the control itself, because this component is also the archive reader's
   * composer and `ReadOnlyTranscript`'s: it has no controller, no session summary and no machine
   * roster behind it, so anything reading those has to be built by a caller that does. Left empty, the
   * toolbar row is Send alone - the row itself is not conditional any more, because Send lives in it.
   *
   * Whatever goes here must be pill-shaped chrome rather than a form control, or it will not belong to
   * the row: `COMPOSER_PILL` in `composer-chrome.ts` is the shape, and both existing fillings use it.
   */
  footer?: ReactNode;
  /**
   * Why the last attachment did not happen, if it did not.
   *
   * Owned by the caller because the caller owns the adapter that produces it. See
   * `AttachmentStagingDeps.onProblem` for why anything has to say this out loud at all.
   */
  problem?: string;
  /**
   * Rendered inside the composer's own box, for something that must position against the *field*.
   *
   * The `@`-menu is the only user: it is absolutely positioned above the composer, so it needs an
   * ancestor with a position and one the composer's padding does not clip. `footer` cannot serve —
   * it sits below the input, which is where there is no room for a menu.
   */
  overlay?: ReactNode;
  /** A notice sharing the input's grid cell, allowing wrapped text to reserve enough space. */
  fieldOverlay?: ReactNode;
  onRequestSend?: () => boolean;
  planCard?: ReactNode;
  planAction?: ReactNode;
  planLocked?: boolean;
}) {
  const tr = useT();
  // The fallback names a *state*, never an origin. "Read-only mirror - started outside CADRE" was
  // both: it used the deleted `mirror` concept, and it justified read-only by where the session came
  // from, which is exactly the conflation `SessionState` replaced. Read-only is a consequence now,
  // so the honest fallback says only that writing is unavailable; every caller that knows *why*
  // passes `reason`, which wins.
  const evidenceGate = useContext(EvidenceComposerGate);
  const note = evidenceGate.problem ?? reason ?? (readOnly ? tr("session.transcript.composerReadOnly") : undefined);
  // `useId`, not a constant: a split editor mounts two session panes at once, and two elements
  // sharing an id makes `aria-describedby` resolve to whichever one the document happens to hold
  // first.
  const noteId = useId();
  const problemId = useId();
  /*
   * Attaching is gated *here*, and this is not the duplication of `isDisabled` it looks like.
   *
   * `ComposerPrimitive.Input` disables itself from `thread.isDisabled`, so a stopped session or an
   * observer cannot type - but neither of the other two ways in consults it. The dropzone reads
   * `capabilities.attachments` and its own `disabled` prop and nothing else, and the paperclip's
   * hook reports disabled only for `!composer.isEditing`, which the thread composer never is. So
   * without this an observer could drop a file onto a composer they cannot type in, and the write
   * would travel to the daemon to be refused there - a round trip to discover what the UI already
   * knew.
   *
   * Two selectors rather than one returning a pair: `useAuiState` compares what the selector
   * returns, so an object literal would be a new value on every store notification.
   */
  const canAttach = useAuiState((s) => s.thread.capabilities.attachments);
  const threadDisabled = useAuiState((s) => s.thread.isDisabled);
  const attachable = canAttach && !threadDisabled && !planLocked;
  const describedBy = [note !== undefined ? noteId : "", problem !== undefined ? problemId : ""]
    .filter((id) => id !== "")
    .join(" ");
  return (
    <ComposerPrimitive.Root data-cadre-composer-root className="relative py-2"
      onKeyDownCapture={event => { if (evidenceGate.blocked && event.key === "Enter" && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); } }}
      onSubmitCapture={event => { if (evidenceGate.blocked) { event.preventDefault(); event.stopPropagation(); } }}
      onSubmit={event => { if (onRequestSend?.() === false) event.preventDefault(); }}>
      {overlay}
      {planCard}
      {/*
        The dropzone *is* the card. Making the bordered block and the drop target one element is what
        lets the drag ring land on the thing a file is actually being dropped onto; while they were
        separate the ring was drawn around a transparent wrapper with no visible edge of its own.
      */}
      <ComposerPrimitive.AttachmentDropzone
        disabled={!attachable}
        className={cn(
          COMPOSER_CARD,
          // Drag-over keeps the accent that focus gave up: this one is not a cursor position, it is
          // "let go and this card takes the file", and it lasts only as long as the pointer is held
          // there. It is drawn *inset* for the reason focus is drawn on the border - a ring offset
          // outwards is a second rounded rectangle with a wider corner radius than the card, so it
          // does not follow the shape it is marking. Inset also means it cannot reflow the composer
          // when it appears, and a field that shifts under a file the user is still holding is a
          // field they miss.
          "data-[dragging=true]:ring-2 data-[dragging=true]:ring-inset data-[dragging=true]:ring-primary-ink",
        )}
      >
        {/*
          Chips above the field and inside the card, which is where the new-chat card puts them:
          attaching to a chat that exists and to one that does not is the same act from where the
          reader is sitting, so it looks the same in both places.
        */}
        <div className="flex flex-wrap gap-1 px-3 pt-2 empty:hidden">
          <ComposerPrimitive.Attachments>
            {({ attachment }) => (
              <AttachmentPrimitive.Root className={cn("flex flex-wrap items-center gap-1 rounded-md bg-accent py-0.5 pl-1.5 pr-0.5 text-xs", attachment.file && isVideoReference(attachment.file) ? "max-w-[18rem]" : "max-w-[14rem]")}>
                {attachment.type === "image" ? (
                  <ImageIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                ) : (
                  <FileText className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                )}
                {/* `AttachmentPrimitive.Name` renders a bare fragment and takes no props, so the
                    truncation has to live on something wrapped around it. */}
                <span className="min-w-0 flex-1 truncate">
                  <AttachmentPrimitive.Name />
                </span>
                <AttachmentPrimitive.Remove
                  disabled={planLocked}
                  aria-label={`Remove ${attachment.name}`}
                  className={cn(
                    "shrink-0 rounded-sm p-0.5 text-muted-foreground hover:text-foreground",
                    HIT_TARGET_24,
                    FOCUS_RING,
                  )}
                >
                  <X className="size-3" aria-hidden />
                </AttachmentPrimitive.Remove>
                {attachment.file && isVideoReference(attachment.file) ? <VideoReferencePreview file={attachment.file} /> : null}
              </AttachmentPrimitive.Root>
            )}
          </ComposerPrimitive.Attachments>
        </div>
        <div className={cn("relative", fieldOverlay !== undefined && "grid")}>
          <ComposerPrimitive.Input
            readOnly={planLocked}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing &&
                (planLocked || ((event.ctrlKey || event.metaKey) && onRequestSend?.() === false))) event.preventDefault();
            }}
            /*
              `minRows`/`maxRows` rather than `rows` plus a height class, because this is
              `react-textarea-autosize`: it writes the height inline on every measure, so anything the
              two of those say is overwritten on first paint. Two rows at rest give the card something
              to be; twelve is where a long paste stops growing and starts scrolling, which keeps the
              transcript above it readable.
            */
            minRows={2}
            maxRows={12}
            aria-label={tr("session.transcript.messageAria")}
            {...(describedBy !== "" ? { "aria-describedby": describedBy } : {})}
            placeholder={tr("session.transcript.placeholder")}
            submitMode="enter"
            // The paste handler is the library's own and does not consult `thread.isDisabled`. A
            // disabled `<textarea>` fires no paste in a browser, so this changes nothing there; it
            // is the gate in jsdom, where events reach disabled elements, and the honest statement
            // of the rule either way.
            addAttachmentOnPaste={attachable}
            {...(attachable ? { "data-cadre-attach-images": "" } : {})}
            {...{ [COMPOSER_FOCUS_ATTR]: "" }}
            className={cn(COMPOSER_FIELD, fieldOverlay !== undefined && "col-start-1 row-start-1")}
          />
          {fieldOverlay}
        </div>
        {/*
          One toolbar row, inside the card, under the field: left-edge icon controls, then a flexible
          gap, then whatever the caller put in `footer` (the model picker and its 1M switch), then
          Send at the far end.

          **Under the field rather than beside it**, which is not only aesthetics: a control beside a
          textarea that grows is a control that moves while somebody is typing into it. Keeping the
          two composers' rows in the same place is the other half - the muscle memory transfers.
        */}
        <div className={COMPOSER_TOOLBAR}>
          {/* Hidden rather than disabled when no adapter is configured: a permanently dead
              paperclip on the archive reader would advertise a feature that pane does not have,
              and the library's own hook would leave it enabled - it reports disabled only for
              `!composer.isEditing`, which a thread composer never is. */}
          {canAttach ? (
            <Tooltip label={tr("session.transcript.attachAria")}>
              <ComposerPrimitive.AddAttachment
                disabled={!attachable}
                aria-label={tr("session.transcript.attachAria")}
                className={COMPOSER_ICON_BUTTON}
              >
                <Paperclip className="h-3.5 w-3.5" aria-hidden />
              </ComposerPrimitive.AddAttachment>
            </Tooltip>
          ) : null}
          {leading}
          {/*
            Fill the remaining row so access mode can sit at its left edge while the model and
            Send controls stay together at the right.
          */}
          <div className="flex min-w-0 max-w-full flex-1 flex-wrap items-center justify-end gap-1">
            {footer}
            {planAction}
            <Tooltip label={tr("session.transcript.sendAria")}>
            <ComposerPrimitive.Send aria-label={tr("session.transcript.sendAria")} className={COMPOSER_SEND} disabled={planLocked || evidenceGate.blocked} onClick={(event) => {
              if (onRequestSend?.() === false) event.preventDefault();
            }}>
              {/*
                An icon, not the word. The new-chat card has always sent with this glyph in this
                position, and a rectangular `Send` here was the last thing making the two composers read
                as different screens. The button keeps its accessible name from `aria-label`, so nothing
                that finds it by name - the a11y suite included - has anything to re-learn.
              */}
              <SendHorizontal className="h-3.5 w-3.5" aria-hidden />
            </ComposerPrimitive.Send>
            </Tooltip>
          </div>
        </div>
      </ComposerPrimitive.AttachmentDropzone>
      {problem !== undefined ? (
        <p id={problemId} role="alert" className="px-1 pt-1 text-xs text-destructive">
          {problem}
        </p>
      ) : null}
      {note !== undefined ? (
        <p id={noteId} className="px-1 pt-1 text-xs text-muted-foreground">
          {note}
        </p>
      ) : null}
    </ComposerPrimitive.Root>
  );
}

type TranscriptComposerProps = Parameters<typeof TranscriptComposerBase>[0] & {
  planReview?: { machineId: string; identity: string; context: string; disabled: boolean };
};

/** An archive/read-only composer needs no controller. Only live callers opt in to planning. */
export function TranscriptComposer(props: TranscriptComposerProps) {
  return props.planReview === undefined ? <TranscriptComposerBase {...props} /> : <SessionPlanningComposer {...props} planReview={props.planReview} />;
}

function SessionPlanningComposer({ planReview, ...props }: TranscriptComposerProps & { planReview: NonNullable<TranscriptComposerProps["planReview"]> }) {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const attachments = useAuiState((s) => s.composer.attachments.map((attachment) => attachment.id).join(","));
  const review = usePlanReview({ ...planReview, request: text, identity: `${planReview.identity}\n${attachments}`,
    dispatch: (approved) => { aui.composer.setText(approved); aui.composer.send(); },
  });
  return <TranscriptComposerBase {...props} onRequestSend={review.requestSend} planCard={review.card} planAction={review.action} planLocked={review.locked} />;
}

/** Transcript with no controller behind it: the archive reader, and anything else read-only. */
export function ReadOnlyTranscript({
  events,
  sessionId,
  viewerUserId,
  logLevel,
  responseIdentity,
}: {
  events: readonly SessionEventMsg[];
  sessionId: string;
  viewerUserId?: string | undefined;
  /** See `TranscriptRuntimeProvider`. Passed through so an archive obeys the reader's setting. */
  logLevel?: LogLevel | undefined;
  responseIdentity?: ResponseIdentity | undefined;
}) {
  return (
    <TranscriptRuntimeProvider
      events={events}
      sessionId={sessionId}
      viewerUserId={viewerUserId}
      logLevel={logLevel}
      responseIdentity={responseIdentity}
    >
      <TranscriptThread />
    </TranscriptRuntimeProvider>
  );
}
