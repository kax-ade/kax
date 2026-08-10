import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  unstable_useThreadMessageIds,
  useExternalMessageConverter,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import type { AppendMessage } from "@assistant-ui/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { cn } from "../../lib/utils.js";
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
   * Whether turns that name no author are the reader's. True for a `human-started` session on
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
      <MessagePrimitive.Parts components={ASSISTANT_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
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
      {mine || grouped || name.length === 0 ? null : (
        <span className="px-1 text-xs font-medium text-primary">{name}</span>
      )}
      <MessagePrimitive.Parts components={USER_PART_COMPONENTS} unstable_showEmptyOnNonTextEnd={false} />
    </MessagePrimitive.Root>
  );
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
      <ThreadPrimitive.Viewport
        aria-label="transcript"
        {...{ [VIEWPORT_ATTR]: "" }}
        className="scrollbar-monaco flex-1 overflow-y-auto overflow-x-hidden px-4 py-2 text-sm"
      >
        <WindowedMessages />
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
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
 */
export function TranscriptComposer({ readOnly = false }: { readOnly?: boolean }) {
  return (
    <ComposerPrimitive.Root className="p-2">
      <ComposerPrimitive.Input
        rows={1}
        placeholder="Type a message..."
        submitMode="enter"
        {...{ [COMPOSER_FOCUS_ATTR]: "" }}
        className="h-control w-full resize-none rounded-md border border-border bg-background px-3 py-1.5 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
      />
      {readOnly ? (
        <p className="px-1 pt-1 text-xs text-muted-foreground">
          Read-only mirror - this session was started outside CADRE.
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
