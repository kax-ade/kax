import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  useAuiState,
  MessagePrimitive,
  ThreadPrimitive,
  unstable_useThreadMessageIds,
  useExternalMessageConverter,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import type { AppendMessage } from "@assistant-ui/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING, FOCUS_RING_ALWAYS } from "../ui/focus.js";
import { createMessageMemo, type ConverterMessage } from "./convert.js";
import { ASSISTANT_PART_COMPONENTS, USER_PART_COMPONENTS, useUserTurn } from "./parts.js";
import { ViewerProvider } from "./viewer.js";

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
 * 3. **`isRunning` is deliberately not passed.** Our sessions are *sendable* precisely while they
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

function firstText(message: AppendMessage): string {
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

/**
 * `onNew` is a *required* adapter field, so a transcript with no controller behind it (the archive
 * reader) still has to supply one. It rejects rather than silently swallowing: with no composer
 * rendered it is unreachable, and if a later change does render one, the failure is visible.
 */
const READ_ONLY_ON_NEW = async (): Promise<never> => {
  throw new Error("This transcript is read-only.");
};

export function TranscriptRuntimeProvider({
  events,
  sessionId,
  onSend,
  disabled = false,
  viewerUserId,
  ownsUnattributed = false,
  children,
}: {
  events: readonly SessionEventMsg[];
  sessionId: string;
  /** Omitted for a read-only transcript (archives, and any view with no controller). */
  onSend?: ((text: string) => void) | undefined;
  disabled?: boolean;
  /**
   * The reader, so their own turns can be told from the other humans' in a shared session. See
   * `viewer.tsx` for how an absent id is treated; `selectViewerUserId` is where callers get it.
   */
  viewerUserId?: string | undefined;
  /**
   * Whether turns that name no author are the reader's. True for a session CADRE is not executing, on
   * this machine, where the unnamed human at the keyboard is the reader; see `viewer.tsx`.
   */
  ownsUnattributed?: boolean;
  children: ReactNode;
}) {
  // Per transcript, and never a module constant: the memo holds the previous conversion, so two
  // transcripts sharing one would each throw away the other's identities on every event.
  const convert = useMemo(() => createMessageMemo(), []);
  const converted = useMemo(() => convert(events, sessionId), [convert, events, sessionId]);
  const messages = useExternalMessageConverter<ConverterMessage>({
    callback: IDENTITY,
    messages: converted,
    isRunning: false,
  });

  const onNew = useCallback(
    async (message: AppendMessage) => {
      if (!onSend) return READ_ONLY_ON_NEW();
      const text = firstText(message);
      if (text.length > 0) onSend(text);
    },
    [onSend],
  );

  const adapter = useMemo(
    () => ({ messages, onNew, isDisabled: disabled || onSend === undefined }),
    [messages, onNew, disabled, onSend],
  );
  const runtime = useExternalStoreRuntime(adapter);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ViewerProvider userId={viewerUserId} ownsUnattributed={ownsUnattributed}>
        {children}
      </ViewerProvider>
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
  return (
    <MessagePrimitive.Root className="mt-4 flex w-full flex-col items-start gap-1.5">
      <SpeakerName name={AGENT_SPEAKER} />
      <MessagePrimitive.Parts components={ASSISTANT_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
}

/** What the agent's turns are called when the transcript has to name a speaker. */
const AGENT_SPEAKER = "Agent";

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
function SpeakerName({ name, visible = false }: { name: string; visible?: boolean }) {
  return (
    <span data-turn-speaker className={visible ? "px-1 text-xs font-medium text-primary" : "sr-only"}>
      {name}
    </span>
  );
}

/**
 * A human turn - the reader's own on the right, anybody else's on the left under their name.
 *
 * The name is deliberately *not* shown for the reader's own turns (the side already says so) nor
 * on a continuation of the same person's previous turn, which is what keeps a back-and-forth from
 * turning into a column of repeated labels.
 */
function UserMessage() {
  const { name, mine, grouped } = useUserTurn();
  return (
    <MessagePrimitive.Root
      className={cn(
        "flex w-full flex-col gap-1",
        mine ? "items-end" : "items-start",
        grouped ? "mt-1" : "mt-4",
      )}
    >
      {/*
        The *visible* rule is unchanged - no label on the reader's own turns, none on a continuation
        of the same person's - and `visible` is what expresses it. The name itself is now always
        present for a reader who cannot see the sides; see `SpeakerName`.
      */}
      <SpeakerName name={humanSpeaker(name, mine)} visible={!mine && !grouped && name.length > 0} />
      <MessagePrimitive.Parts components={USER_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
}

/**
 * What to call the human whose turn this is.
 *
 * A mirrored transcript records no identity for whoever typed, so `name` is legitimately empty. The
 * *visible* label stays absent in that case - inventing a heading would look like a participant -
 * but a linear reading still has to distinguish this turn from the agent's, so it falls back to a
 * description of what is known rather than to a fabricated name.
 */
function humanSpeaker(name: string, mine: boolean): string {
  if (mine) return "You";
  return name.length > 0 ? name : "Another person";
}

const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage } as const;

/** Marks the scroll box, so the window below can find it without knowing the tree between. */
const VIEWPORT_ATTR = "data-transcript-viewport";

/**
 * How many messages are mounted at once, and how many more a scroll to the top adds.
 *
 * `ThreadPrimitive.Messages` mounts every message, always - it resolves to
 * `Array.from({length: messagesLength})` - and the cost is not the message DOM: most of it
 * survives rendering nothing at all, because it is the library's per-message resource graph, and
 * it shows up as React fibers rather than as store data (measured at ~21 KiB of heap per event
 * against 0.80 MiB for the same events in the store). That is a *linear* term on every keystroke
 * of agent output, and windowing is the only thing that removes it.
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
 * Where the mounted window starts, given where the reader has asked it to start and how many
 * messages there are now.
 *
 * Two properties, and both are load-bearing:
 *
 * - **Output extends the window, it does not slide it.** The answer does not depend on `count`
 *   once the request is satisfiable, so a message appended below a reader who has scrolled up
 *   leaves every message they are looking at exactly where it was. Sliding after the tail is a
 *   separate, deliberate act - see `WindowedMessages` - taken only when nobody is looking at the
 *   messages that would be dropped.
 * - **It never slices past the end.** A pane retargeted at a shorter transcript keeps the request
 *   it accumulated on the previous one; without the clamp that renders an empty conversation.
 */
export function windowStart(requestedStart: number, count: number): number {
  return Math.max(0, Math.min(requestedStart, count - Math.min(WINDOW_STEP, count)));
}

/**
 * The mounted window of the transcript: the newest {@link WINDOW_STEP} messages, extended upwards
 * as the reader scrolls into the top of it.
 *
 * The start moves in two ways, and the difference between them is the whole design.
 *
 * **Down, after the tail** - so that a session streamed into for an hour mounts a window rather
 * than an hour. Only ever while the viewport is pinned to the bottom, which is exactly when the
 * messages leaving the top are ones nobody is looking at; after the move the content above shrinks
 * and the browser keeps the view at the end, so there is nothing to compensate for. A reader who
 * has scrolled up anywhere fails that test, and their window simply grows downwards instead.
 *
 * **"The browser keeps the view at the end" is only true because the viewport disables scroll
 * anchoring.** It was not, and the sentence above was false: Chromium's default `overflow-anchor`
 * preserves the reader's visual position when content is removed above them, which pulls the view
 * *off* the end rather than leaving it there. See the `[overflow-anchor:none]` on the viewport for
 * the measurements. The assumption is recorded here because it is the kind that reads as obviously
 * correct and is silently load-bearing.
 *
 * **Up, on demand** - when the reader reaches the top of what is mounted. That does move
 * everything down, which is why the scroll offset is re-anchored in a layout effect against the
 * height the content gained: without it, mounting a step would throw away the reader's place,
 * which is the thing they were scrolling to find.
 *
 * This is windowing, not virtualization: there are no spacers, no measured heights and no estimate
 * to be wrong about, and a reader who scrolls to the beginning of a 5,000-message transcript ends
 * up with what today's code mounts on arrival. That is deliberate - "the reader asked for all of
 * it" is a different case from "the agent emitted a token", and only the second one is per-token.
 */
function WindowedMessages() {
  const ids = unstable_useThreadMessageIds();
  const [requestedStart, setRequestedStart] = useState(() => Math.max(0, ids.length - WINDOW_STEP));
  const marker = useRef<HTMLDivElement>(null);
  /** Scroll metrics captured just before a step is mounted; consumed by the layout effect. */
  const anchor = useRef<{ scrollHeight: number; scrollTop: number } | undefined>(undefined);
  /**
   * Whether the reader is at the end, as of the last time the viewport actually scrolled.
   *
   * Read from the scroll listener rather than measured when the window wants to move, and that is
   * not a detail: by the time a commit's effects run, the new message is already in the layout but
   * the viewport's own stick-to-bottom has not run yet, so a live measurement reports the height of
   * the new content as distance from the bottom and concludes the reader has scrolled away - every
   * single time. Measured that way the window never moved at all.
   */
  const atBottom = useRef(true);
  /** The first id of the thread this window's state belongs to; see the reset below. */
  const threadHead = useRef(ids[0]);

  const start = windowStart(requestedStart, ids.length);
  const visible = start === 0 ? ids : ids.slice(start);

  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) return;
    anchor.current = undefined;
    const viewport = marker.current?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport) return;
    viewport.scrollTop = saved.scrollTop + (viewport.scrollHeight - saved.scrollHeight);
  }, [start]);

  /**
   * One listener, two jobs, and they have to be one listener.
   *
   * It records whether the reader is at the end, and it is also what mounts the next step when
   * they reach the top of what is held. An IntersectionObserver on the marker was the obvious way
   * to do the second, and it is wrong: a window of 120 short messages can be shorter than the
   * viewport plus the lookahead, so the marker is *already* visible while the reader sits at the
   * bottom. It would fire, the window would grow, the tail-follow below would immediately pull it
   * back, and the two would trade the same 120 messages back and forth forever. Reading the scroll
   * offset instead lets the two questions share the one answer that separates them - a reader at
   * the end is not reading history, whatever is on their screen.
   */
  useEffect(() => {
    const viewport = marker.current?.closest<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport) return undefined;
    const onScroll = () => {
      atBottom.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= AT_BOTTOM_PX;
      if (atBottom.current || start === 0 || viewport.scrollTop > WINDOW_LOOKAHEAD_PX) return;
      anchor.current = { scrollHeight: viewport.scrollHeight, scrollTop: viewport.scrollTop };
      setRequestedStart(Math.max(0, start - WINDOW_STEP));
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [start]);

  // Follow the tail, but only from the bottom - which is exactly when the messages leaving the top
  // are ones nobody is looking at.
  useLayoutEffect(() => {
    // A different conversation in a reused pane brings its predecessor's window with it, and a
    // window the previous reader had expanded would mount the new transcript whole. The first id
    // is what tells them apart: an append never changes it.
    if (threadHead.current !== ids[0]) {
      threadHead.current = ids[0];
      atBottom.current = true;
      setRequestedStart(Math.max(0, ids.length - WINDOW_STEP));
      return;
    }
    const tail = Math.max(0, ids.length - WINDOW_STEP);
    if (tail < requestedStart + WINDOW_SLACK || !atBottom.current) return;
    setRequestedStart(tail);
  }, [ids, requestedStart]);

  return (
    <>
      {/*
        An empty, zero-height marker, always present. It is the scroll box's handle: the effects
        reach the viewport by climbing from it, and the one that follows the tail has to be able to
        do that *before* anything is held back.
      */}
      <div
        ref={marker}
        aria-hidden
        data-transcript-window
        {...(start > 0 ? { "data-holding-back": String(start) } : {})}
      />
      {visible.map((messageId) => (
        <ThreadPrimitive.Unstable_MessageById key={messageId} messageId={messageId} components={MESSAGE_COMPONENTS} />
      ))}
    </>
  );
}

/**
 * The scrolling conversation. `Viewport` owns auto-scroll.
 *
 * The viewport itself carries no type styling any more: a bubble is prose in the UI font, a tool
 * block is monospace, and an aside is smaller than both, so each part picks its own. What is left
 * here is the scroll box and the gutter the alignment needs.
 */
export function TranscriptThread() {
  return (
    <ThreadPrimitive.Root className="flex min-h-0 flex-1 flex-col">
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
        aria-label="transcript"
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
        className="scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden px-4 py-2 text-sm [overflow-anchor:none]"
      >
        <WindowedMessages />
      </ThreadPrimitive.Viewport>
      <TranscriptAnnouncer />
    </ThreadPrimitive.Root>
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
  const speaker = last.role === "user" ? (author?.name ?? author?.userId ?? "A person") : AGENT_SPEAKER;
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
  const encoded = useAuiState(selectTail);
  const [announcement, setAnnouncement] = useState("");
  /** What has already been spoken, so a stream that resumes is continued rather than repeated. */
  const spoken = useRef<Tail>(EMPTY_TAIL);

  useEffect(() => {
    if (encoded.length === 0) return undefined;
    const timer = setTimeout(() => {
      const { words, tail } = nextAnnouncement(encoded, spoken.current);
      spoken.current = tail;
      if (words.length > 0) setAnnouncement(`${tail.speaker}: ${words}`);
    }, ANNOUNCE_QUIET_MS);
    // Every token that arrives cancels the pending announcement and starts the wait again, which is
    // what turns "the stream is still going" into "the turn is over".
    return () => clearTimeout(timer);
  }, [encoded]);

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
export function TranscriptComposer({ readOnly = false, reason }: { readOnly?: boolean; reason?: string }) {
  // The fallback names a *state*, never an origin. "Read-only mirror - started outside CADRE" was
  // both: it used the deleted `mirror` concept, and it justified read-only by where the session came
  // from, which is exactly the conflation `SessionState` replaced. Read-only is a consequence now,
  // so the honest fallback says only that writing is unavailable; every caller that knows *why*
  // passes `reason`, which wins.
  const note = reason ?? (readOnly ? "This session cannot be written to from here." : undefined);
  // `useId`, not a constant: a split editor mounts two session panes at once, and two elements
  // sharing an id makes `aria-describedby` resolve to whichever one the document happens to hold
  // first.
  const noteId = useId();
  return (
    <ComposerPrimitive.Root className="p-2">
      <div className="flex items-end gap-2">
        <ComposerPrimitive.Input
          rows={1}
          aria-label="Message"
          {...(note !== undefined ? { "aria-describedby": noteId } : {})}
          placeholder="Type a message..."
          submitMode="enter"
          {...{ [COMPOSER_FOCUS_ATTR]: "" }}
          className={cn(
            "h-control min-w-0 flex-1 resize-none rounded-md border border-border bg-background px-3 py-1.5 text-sm disabled:opacity-50",
            FOCUS_RING_ALWAYS,
          )}
        />
        <ComposerPrimitive.Send
          aria-label="Send message"
          className={cn(
            "h-control shrink-0 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50",
            FOCUS_RING,
          )}
        >
          Send
        </ComposerPrimitive.Send>
      </div>
      {note !== undefined ? (
        <p id={noteId} className="px-1 pt-1 text-xs text-muted-foreground">
          {note}
        </p>
      ) : null}
    </ComposerPrimitive.Root>
  );
}


/** Transcript with no controller behind it: the archive reader, and anything else read-only. */
export function ReadOnlyTranscript({
  events,
  sessionId,
  viewerUserId,
}: {
  events: readonly SessionEventMsg[];
  sessionId: string;
  viewerUserId?: string | undefined;
}) {
  return (
    <TranscriptRuntimeProvider events={events} sessionId={sessionId} viewerUserId={viewerUserId}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>
  );
}
